//! `WebPush::Pool` (reference/lib/web_push/pool.rb) with the invalid-subscription handler from
//! reference/config/initializers/web_push.rb: up to 50 deliveries at once and 10,000 waiting
//! (more are dropped, like `Concurrent::RejectedExecutionError`, and logged), and one worker that
//! destroys expired or unusable subscriptions in order.
//!
//! Unlike the Ruby pool, a delivery the push service turned away for now (429, 5xx) or that
//! couldn't reach it is retried a few times, a few minutes at most, so a brief outage or rate
//! limit doesn't lose the notification. A retry waits without holding a worker or a place in the
//! queue, so fresh notifications keep flowing while one push service is down; at most
//! `MAX_WAITING_RETRIES` wait at once, and past that a failed delivery is dropped as Rails does.
//! A `Retry-After` holds back every delivery to that push resource, not just the one retried
//! (RFC 8030, section 8.4).

use std::fmt::Display;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use campfire_db::{Connection, Message, PushPayload, PushSubscription};
use tokio::sync::Semaphore;

use super::{Notification, VapidConfig};
use crate::integrations::net::Network;

/// `Concurrent::ThreadPoolExecutor.new(max_threads: 50, max_queue: 10000)`
const MAX_THREADS: usize = 50;
const MAX_QUEUE: usize = 10_000;
/// Deliveries running or waiting.
const QUEUE_SLOTS: usize = MAX_THREADS + MAX_QUEUE;
/// The waits before each retry of a transient failure. A `Retry-After` longer than the
/// scheduled wait is honoured up to `MAX_RETRY_AFTER`; past that the notification is dropped,
/// since a chat notification that late is no longer worth the push service's patience.
const RETRY_DELAYS: [Duration; 3] = [Duration::from_secs(5), Duration::from_secs(30), Duration::from_secs(120)];
const MAX_RETRY_AFTER: Duration = Duration::from_secs(300);
const MAX_WAITING_RETRIES: usize = 1_000;
/// Push resources remembered as asking to be left alone for a while.
const MAX_COOLDOWNS: usize = 10_000;
/// Past this since it was queued, a notification is dropped rather than wait any longer.
const MAX_LATENESS: Duration = Duration::from_secs(600);

type Handler = Box<dyn Fn(&PushSubscription) -> Result<(), String> + Send>;
/// The unread count now, or `None` when the device or message is no longer eligible.
type StillSaved = Arc<dyn Fn(&Notification) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<i64>> + Send>> + Send + Sync>;

#[derive(Clone)]
pub struct Pool {
    inner: Arc<Inner>,
}

struct Inner {
    net: Network,
    vapid: VapidConfig,
    runtime: tokio::runtime::Handle,
    running: Semaphore,
    /// A delivery holds one of these until it finishes, or unwinds.
    slots: Arc<Semaphore>,
    /// Deliveries dropped since the queue was last accepting them.
    dropped: AtomicUsize,
    shut_down: AtomicBool,
    /// Endpoints whose push service sent a `Retry-After`, and until when.
    cooldowns: Mutex<std::collections::HashMap<String, std::time::Instant>>,
    /// Held by each delivery waiting to retry.
    waiting_retries: Arc<Semaphore>,
    max_waiting_retries: usize,
    /// Wakes deliveries waiting to retry when the pool shuts down.
    shutting_down: tokio::sync::watch::Sender<bool>,
    retry_delays: Vec<Duration>,
    invalidations: Mutex<Option<mpsc::Sender<PushSubscription>>>,
    /// Asked right before each retry is sent: a device removed (or rotated) meanwhile gets nothing.
    still_saved: Option<StillSaved>,
    invalidator: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Pool {
    /// Call from inside the Tokio runtime deliveries should run on. `invalid_subscription_handler`
    /// is `Push::Subscription.find_by(id:)&.destroy`, given the subscription as it was when it
    /// failed, since a rotation may have given that row a new endpoint or keys meanwhile. It runs
    /// on the pool's own thread, so it may block (e.g. `Database::write_blocking`).
    pub fn new<F, E>(net: Network, vapid: VapidConfig, invalid_subscription_handler: F) -> Self
    where
        F: Fn(&PushSubscription) -> Result<(), E> + Send + 'static,
        E: Display,
    {
        let handler: Handler = Box::new(move |failed| invalid_subscription_handler(failed).map_err(|e| e.to_string()));
        let (sender, receiver) = mpsc::channel::<PushSubscription>();
        let invalidator = std::thread::Builder::new()
            .name("web_push-invalidation".into())
            .spawn(move || {
                for failed in receiver {
                    tracing::info!("Destroying push subscription: {}", failed.id);
                    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(&failed))) {
                        Ok(Ok(())) => {}
                        Ok(Err(message)) => {
                            tracing::error!("Error in WebPush::Pool.invalid_subscription_handler: {message}")
                        }
                        Err(_) => tracing::error!("Error in WebPush::Pool.invalid_subscription_handler: panic"),
                    }
                }
            })
            .expect("spawn the web push invalidation thread");

        Self {
            inner: Arc::new(Inner {
                net,
                vapid,
                runtime: tokio::runtime::Handle::current(),
                running: Semaphore::new(MAX_THREADS),
                slots: Arc::new(Semaphore::new(QUEUE_SLOTS)),
                dropped: AtomicUsize::new(0),
                shut_down: AtomicBool::new(false),
                cooldowns: Mutex::new(std::collections::HashMap::new()),
                waiting_retries: Arc::new(Semaphore::new(MAX_WAITING_RETRIES)),
                max_waiting_retries: MAX_WAITING_RETRIES,
                shutting_down: tokio::sync::watch::Sender::new(false),
                retry_delays: RETRY_DELAYS.to_vec(),
                invalidations: Mutex::new(Some(sender)),
                still_saved: None,
                invalidator: Mutex::new(Some(invalidator)),
            }),
        }
    }

    /// `queue(payload, subscriptions)`: in id order (`find_each`), each subscription's
    /// notification is built here (counting its badge) and delivered on the pool.
    pub(super) fn queue(
        &self,
        conn: &Connection,
        payload: &PushPayload,
        source: &Arc<Message>,
        mut subscriptions: Vec<PushSubscription>,
    ) -> campfire_db::Result<()> {
        subscriptions.sort_by_key(|s| s.id);
        for subscription in &subscriptions {
            self.deliver_later(Notification::build(conn, subscription, payload, source)?);
        }
        Ok(())
    }

    pub fn deliver_later(&self, notification: Notification) {
        let inner = &self.inner;
        if inner.shut_down.load(Ordering::SeqCst) {
            tracing::warn!("WebPush::Pool is shut down, dropping a notification");
            return;
        }
        let Ok(slot) = inner.slots.clone().try_acquire_owned() else {
            if inner.dropped.fetch_add(1, Ordering::SeqCst) == 0 {
                tracing::error!("WebPush::Pool is full, dropping notifications");
            }
            return;
        };
        let dropped = inner.dropped.swap(0, Ordering::SeqCst);
        if dropped > 0 {
            tracing::error!("WebPush::Pool dropped {dropped} notifications while it was full");
        }
        let pool = self.inner.clone();
        // The slot is released when the delivery finishes or starts waiting to retry, or when
        // Tokio drops the task after a panic.
        inner.runtime.spawn(async move { pool.deliver_with_retries(notification, slot).await });
    }

    /// Waits (up to a second, like `wait_for_termination(1)`) for queued deliveries, then stops
    /// the invalidation worker once it has drained.
    pub async fn shutdown(&self) {
        let inner = &self.inner;
        inner.shut_down.store(true, Ordering::SeqCst);
        inner.shutting_down.send_replace(true);
        // Every slot and retry permit free means nothing is queued, running or retrying. Waiting
        // retries were woken above and give theirs up at once.
        let idle = async {
            let _queued = inner.slots.acquire_many(QUEUE_SLOTS as u32).await;
            let _retrying = inner.waiting_retries.acquire_many(inner.max_waiting_retries as u32).await;
        };
        let _ = tokio::time::timeout(Duration::from_secs(1), idle).await;
        inner.invalidations.lock().unwrap().take();
        let worker = inner.invalidator.lock().unwrap().take();
        if let Some(worker) = worker {
            let _ = tokio::task::spawn_blocking(move || worker.join()).await;
        }
    }

    /// Asks `still_saved` before each retry, and drops the notification when the subscription
    /// was removed or changed while it waited; otherwise the retry carries the unread count it
    /// answers, since a later notification may have set the badge meanwhile. Call before the
    /// pool is shared.
    pub fn checking_before_retries<F, Fut>(mut self, still_saved: F) -> Self
    where
        F: Fn(&Notification) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Option<i64>> + Send + 'static,
    {
        Arc::get_mut(&mut self.inner).expect("a pool not yet shared").still_saved = Some(Arc::new(move |s| Box::pin(still_saved(s))));
        self
    }

    pub fn vapid(&self) -> &VapidConfig {
        &self.inner.vapid
    }

    /// The same pool, retrying after `delays` instead of minutes.
    #[cfg(test)]
    pub fn with_retry_delays<F>(net: Network, vapid: VapidConfig, delays: &[Duration], invalid_subscription_handler: F) -> Self
    where
        F: Fn(&PushSubscription) -> Result<(), String> + Send + 'static,
    {
        let mut pool = Self::new(net, vapid, invalid_subscription_handler);
        Arc::get_mut(&mut pool.inner).expect("a new pool").retry_delays = delays.to_vec();
        pool
    }

    /// At most `max` deliveries waiting to retry.
    #[cfg(test)]
    pub fn with_max_waiting_retries(mut self, max: usize) -> Self {
        let inner = Arc::get_mut(&mut self.inner).expect("a new pool");
        inner.waiting_retries = Arc::new(Semaphore::new(max));
        inner.max_waiting_retries = max;
        self
    }

    /// Waiting to retry, holding neither a worker nor a place in the queue.
    #[cfg(test)]
    pub fn waiting_retries(&self) -> usize {
        self.inner.max_waiting_retries - self.inner.waiting_retries.available_permits()
    }

    /// What's left of the endpoint's cooldown after asking for `asked`.
    #[cfg(test)]
    pub fn cool_down_for_test(&self, endpoint: &str, asked: Duration) -> Option<Duration> {
        self.inner.cool_down(endpoint, asked);
        self.inner.cooldown(endpoint)
    }

    /// Free places in the queue and free workers.
    #[cfg(test)]
    pub fn free_capacity(&self) -> (usize, usize) {
        (self.inner.slots.available_permits(), self.inner.running.available_permits())
    }

    /// Queued, running or waiting to retry.
    #[cfg(test)]
    pub fn pending(&self) -> usize {
        QUEUE_SLOTS - self.inner.slots.available_permits() + self.waiting_retries()
    }
}

impl Inner {
    async fn deliver_with_retries(&self, mut notification: Notification, slot: tokio::sync::OwnedSemaphorePermit) {
        let id = notification.subscription.id;
        let mut retries = self.retry_delays.iter();
        let mut slot = Some(slot);
        // Taken at the first retry and kept until the delivery is done, so a delivery that's
        // retrying is always counted (by the queue's slot before, by this after).
        let mut waiting = None;
        let deadline = std::time::Instant::now() + MAX_LATENESS;
        let endpoint = notification.subscription.endpoint.clone().unwrap_or_default();
        loop {
            // The push service asked (for another notification, maybe) to be left alone.
            if let Some(remaining) = self.cooldown(&endpoint) {
                // Spread out, so the deliveries held back don't all come back at once.
                let wait = remaining.mul_f64(1.0 + rand::random::<f64>() / 5.0);
                if !self.wait_as_a_retry(&mut waiting, &mut slot) {
                    return tracing::error!(subscription_id = id, "Web Push dropped: too many retries waiting");
                }
                if !self.wait_before(deadline, wait, id).await {
                    return;
                }
                continue;
            }
            let running = match tokio::time::timeout_at(deadline.into(), self.running.acquire()).await {
                Ok(Ok(running)) => running,
                Ok(Err(_)) => return,
                Err(_) => return tracing::warn!(subscription_id = id, "Web Push dropped: too late"),
            };
            // Checked with a worker in hand, right before sending: a retry may have queued behind
            // many deliveries since it woke.
            if waiting.is_some()
                && let Some(still_saved) = &self.still_saved
            {
                let Some(badge) = still_saved(&notification).await else {
                    return tracing::debug!(subscription_id = id, "Web Push retry dropped: device or message no longer eligible");
                };
                notification.badge = badge;
            }
            if std::time::Instant::now() >= deadline {
                return tracing::warn!(subscription_id = id, "Web Push dropped: too late");
            }
            // Last, right before sending: another delivery may have been told to wait while this
            // one queued for a worker or read its subscription.
            if self.cooldown(&endpoint).is_some() {
                drop(running);
                continue;
            }
            let result = notification.deliver(&self.net, &self.vapid).await;
            // Before the worker goes to anyone else.
            if let Err(error) = &result
                && let Some(asked) = error.retry_after()
            {
                self.cool_down(&endpoint, asked);
            }
            drop(running);
            let error = match result {
                // A provider accepting a request is not a device receipt. Never log the
                // notification itself: it contains message text and subscription keys.
                Ok(Some(status)) => return tracing::debug!(subscription_id = id, status, "Web Push accepted by provider"),
                Ok(None) => {
                    return tracing::warn!(subscription_id = id, "Web Push skipped: not a permitted push service, or a private address");
                }
                Err(error) if error.invalidates_subscription() => return self.invalidate_subscription_later(&notification),
                Err(error) => error,
            };
            let Some(delay) = retries.next().filter(|_| error.is_transient()).and_then(|delay| retry_delay(*delay, error.retry_after()))
            else {
                return tracing::error!("Error in WebPush::Pool.deliver: {} {}", error.class_name(), error);
            };
            if !self.wait_as_a_retry(&mut waiting, &mut slot) {
                return tracing::error!("Error in WebPush::Pool.deliver (too many retries waiting): {} {}", error.class_name(), error);
            }
            tracing::warn!(
                subscription_id = id,
                delay_ms = delay.as_millis() as u64,
                "Web Push retrying: {} {}",
                error.class_name(),
                error
            );
            if !self.wait_before(deadline, delay, id).await {
                return;
            }
        }
    }

    /// Waits `delay`, unless that would end past `deadline` or the pool shuts down first.
    async fn wait_before(&self, deadline: std::time::Instant, delay: Duration, id: i64) -> bool {
        if std::time::Instant::now() + delay > deadline {
            tracing::warn!(subscription_id = id, "Web Push dropped: the push service asked to wait too long");
            return false;
        }
        if !self.wait_unless_shut_down(delay).await {
            tracing::warn!(subscription_id = id, "Web Push retry dropped: the pool shut down");
            return false;
        }
        true
    }

    /// Trades the delivery's place in the queue for one among the retries, once; false when
    /// those are all taken.
    fn wait_as_a_retry(
        &self,
        waiting: &mut Option<tokio::sync::OwnedSemaphorePermit>,
        slot: &mut Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> bool {
        if waiting.is_none() {
            let Ok(permit) = self.waiting_retries.clone().try_acquire_owned() else { return false };
            *waiting = Some(permit);
            slot.take();
        }
        true
    }

    fn cooldown(&self, endpoint: &str) -> Option<Duration> {
        let until = *self.cooldowns.lock().unwrap().get(endpoint)?;
        until.checked_duration_since(std::time::Instant::now()).filter(|remaining| !remaining.is_zero())
    }

    fn cool_down(&self, endpoint: &str, asked: Duration) {
        let now = std::time::Instant::now();
        let mut cooldowns = self.cooldowns.lock().unwrap();
        if cooldowns.len() >= MAX_COOLDOWNS {
            cooldowns.retain(|_, until| *until > now);
        }
        let until = now + asked.min(MAX_RETRY_AFTER);
        // A shorter answer doesn't cut short a longer wait already asked for.
        let room = cooldowns.len() < MAX_COOLDOWNS;
        match cooldowns.get_mut(endpoint) {
            Some(existing) => *existing = (*existing).max(until),
            None if room => {
                cooldowns.insert(endpoint.to_string(), until);
            }
            None => {}
        }
    }

    /// Whether `delay` passed before the pool shut down.
    async fn wait_unless_shut_down(&self, delay: Duration) -> bool {
        let mut shutting_down = self.shutting_down.subscribe();
        tokio::select! {
            _ = tokio::time::sleep(delay) => !*self.shutting_down.borrow(),
            _ = shutting_down.wait_for(|down| *down) => false,
        }
    }

    fn invalidate_subscription_later(&self, notification: &Notification) {
        let subscription = &notification.subscription;
        if let Some(sender) = self.invalidations.lock().unwrap().as_ref() {
            let _ = sender.send(subscription.clone());
        }
    }
}

/// The wait before a retry: the scheduled one, or the push service's `Retry-After` when that's
/// longer, plus up to a fifth more so deliveries turned away together don't come back together.
/// `None` when the push service asked for longer than a notification is worth.
fn retry_delay(scheduled: Duration, retry_after: Option<Duration>) -> Option<Duration> {
    let base = match retry_after {
        Some(asked) if asked > MAX_RETRY_AFTER => return None,
        Some(asked) => scheduled.max(asked),
        None => scheduled,
    };
    Some(base.mul_f64(1.0 + rand::random::<f64>() / 5.0))
}
