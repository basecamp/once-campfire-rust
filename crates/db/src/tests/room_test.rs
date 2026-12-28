//! `test/models/room_test.rb`, `rooms/direct_test.rb`, `rooms/open_test.rb`

use super::*;
use crate::{Involvement, Membership, Message, NewUser, Room, RoomType, User};

fn member_ids(t: &TestDb, room_id: i64) -> Vec<i64> {
    t.read(|c| Room::find(c, room_id)?.user_ids(c))
}

fn room(t: &TestDb, label: &str) -> Room {
    let room_id = id(label);
    t.read(|c| Room::find(c, room_id))
}

#[test]
fn grant_membership_to_user() {
    let t = TestDb::new();
    let watercooler = room(&t, "watercooler");
    t.write(move |tx| watercooler.grant_to(tx, &[id("kevin")]));
    assert!(member_ids(&t, id("watercooler")).contains(&id("kevin")));
}

#[test]
fn revoke_membership_from_user() {
    let t = TestDb::new();
    let watercooler = room(&t, "watercooler");
    t.write(move |tx| watercooler.revoke_from(tx, &[id("david")]));
    assert!(!member_ids(&t, id("watercooler")).contains(&id("david")));
    assert_eq!(t.events(), vec![Event::DisconnectUser { user_id: id("david"), reconnect: true }]);
}

#[test]
fn revise_memberships() {
    let t = TestDb::new();
    let watercooler = room(&t, "watercooler");
    t.write(move |tx| watercooler.revise(tx, &[id("kevin")], &[id("david")]));
    let members = member_ids(&t, id("watercooler"));
    assert!(members.contains(&id("kevin")));
    assert!(!members.contains(&id("david")));
}

#[test]
fn create_for_users_by_giving_them_immediate_membership() {
    let t = TestDb::new();
    let room = t.write(|tx| Room::create_for(tx, RoomType::Closed, Some("Hello!"), id("david"), &[id("kevin"), id("david")]));
    let members = member_ids(&t, room.id);
    assert!(members.contains(&id("kevin")) && members.contains(&id("david")));
}

#[test]
fn type_predicates() {
    let t = TestDb::new();
    assert!(room(&t, "pets").open());
    assert!(!room(&t, "pets").direct());
    assert!(room(&t, "david_and_jason").direct());
    assert!(room(&t, "designers").closed());
}

#[test]
fn default_involvement_for_new_users() {
    let t = TestDb::new();
    let room = t.write(|tx| Room::create_for(tx, RoomType::Closed, Some("Hello!"), id("david"), &[id("kevin"), id("david")]));
    let memberships = t.read(|c| room.memberships(c));
    assert_eq!(memberships.len(), 2);
    assert!(memberships.iter().all(|m| m.involved_in(Involvement::Mentions)));
}

#[test]
fn granted_memberships_are_stamped_by_sqlite() {
    // insert_all lets SQLite fill the timestamps: STRFTIME('%Y-%m-%d %H:%M:%f', 'NOW').
    let t = TestDb::new();
    let room = t.write(|tx| Room::create_for(tx, RoomType::Closed, Some("Hello!"), id("david"), &[id("kevin")]));
    let created_at: String = t.read(|c| Ok(c.query_row("SELECT created_at FROM memberships WHERE room_id = ?", [room.id], |r| r.get(0))?));
    assert_eq!(created_at.len(), "2026-09-26 12:25:26.826".len(), "{created_at}");
}

#[test]
fn direct_rooms_keep_their_type() {
    let t = TestDb::new();
    let mut direct = room(&t, "david_and_jason");
    let result = t.try_write(move |tx| direct.update(tx, None, Some(RoomType::Open)));
    match result {
        Err(crate::Error::RecordInvalid(errors)) => {
            assert_eq!(errors.on("type"), ["can't be changed for a direct room"])
        }
        other => panic!("expected invalid, got {other:?}"),
    }
}

#[test]
fn destroying_a_room_destroys_its_messages_and_memberships() {
    let t = TestDb::new();
    let watercooler = room(&t, "watercooler");
    t.write(move |tx| watercooler.destroy(tx));
    assert!(t.read(|c| Message::for_room(c, id("watercooler"))).is_empty());
    assert!(t.read(|c| Membership::for_room(c, id("watercooler"))).is_empty());
    assert!(t.read(|c| Room::find_by_id(c, id("watercooler"))).is_none());
    assert_eq!(
        t.read(|c| crate::sql::count(c, "SELECT COUNT(*) FROM boosts WHERE message_id IN (?, ?)", [id("thirteenth"), id("fourth")])),
        0
    );
}

#[test]
fn destroying_a_room_later_takes_it_away_from_its_members_and_leaves_its_messages_to_a_job() {
    let t = TestDb::new();
    let designers = room(&t, "designers");
    let messages = t.read(|c| Message::for_room(c, id("designers"))).len();
    let members = member_ids(&t, designers.id);
    assert!(messages > 0 && members.len() > 1);
    t.sink.take();

    t.write(move |tx| designers.destroy_later(tx));
    assert!(member_ids(&t, id("designers")).is_empty());
    assert_eq!(t.read(|c| Message::for_room(c, id("designers"))).len(), messages);

    let mut events = t.events();
    assert_eq!(events.pop(), Some(Event::DestroyRoom { room_id: id("designers") }));
    let disconnected: Vec<_> = events
        .into_iter()
        .map(|event| match event {
            Event::DisconnectUser { user_id, reconnect: true } => user_id,
            event => panic!("{event:?}"),
        })
        .collect();
    assert_eq!(disconnected.into_iter().collect::<std::collections::BTreeSet<_>>(), members.into_iter().collect());
}

#[test]
fn an_open_room_destroyed_later_lets_no_one_in_who_joins_the_account_meanwhile() {
    let t = TestDb::new();
    let mut pets = room(&t, "pets");
    assert!(pets.open());
    // Found before it was opened
    pets.room_type = RoomType::Closed;
    t.write(move |tx| pets.destroy_later(tx));
    let newcomer = t.write(|tx| User::create(tx, NewUser { name: "Newcomer".into(), ..Default::default() }));
    assert!(t.read(move |c| Membership::find_by_room_and_user(c, id("pets"), newcomer.id)).is_none());
}

#[test]
fn a_room_destroyed_meanwhile_is_not_opened_and_lets_no_one_in() {
    let t = TestDb::new();
    let designers = room(&t, "designers");
    let mut found_before = designers.clone();
    t.write(move |tx| designers.destroy_later(tx));

    let refused = t.write(move |tx| {
        Ok([found_before.update(tx, None, Some(RoomType::Open)), found_before.grant_to(tx, &[id("kevin")])].map(|result| result.is_err()))
    });
    assert_eq!(refused, [true, true]);
    assert!(t.read(|c| Room::find(c, id("designers"))).closed());
    assert!(member_ids(&t, id("designers")).is_empty());
}

// Rooms::Direct

#[test]
fn create_direct_room_for_same_users() {
    let t = TestDb::new();
    let room = t.write(|tx| Room::find_or_create_direct_for(tx, &[id("jz"), id("kevin")], id("jz")));
    let members = member_ids(&t, room.id);
    assert!(members.contains(&id("jz")) && members.contains(&id("kevin")));
    assert!(!members.contains(&id("jason")));
}

#[test]
fn only_one_direct_room_will_exist_for_the_same_users() {
    let t = TestDb::new();
    let room1 = t.write(|tx| Room::find_or_create_direct_for(tx, &[id("jz"), id("kevin")], id("jz")));
    let room2 = t.write(|tx| Room::find_or_create_direct_for(tx, &[id("kevin"), id("jz")], id("kevin")));
    assert_eq!(room1.id, room2.id);

    let existing = t.write(|tx| Room::find_or_create_direct_for(tx, &[id("david"), id("kevin")], id("david")));
    assert_eq!(existing.id, id("david_and_kevin"));
}

#[test]
fn direct_default_involvement_for_new_users() {
    let t = TestDb::new();
    let room = t.write(|tx| Room::find_or_create_direct_for(tx, &[id("jz"), id("kevin")], id("jz")));
    assert!(t.read(|c| room.memberships(c)).iter().all(|m| m.involved_in(Involvement::Everything)));
}

// Rooms::Open

#[test]
fn open_room_grants_access_to_all_users_after_creation() {
    let t = TestDb::new();
    let room = t.write(|tx| Room::create(tx, RoomType::Open, Some("My open room with everyone!"), id("david")));
    assert_eq!(member_ids(&t, room.id).len() as i64, t.read(User::count));
}

#[test]
fn open_room_grants_access_to_all_users_after_becoming_open() {
    let t = TestDb::new();
    let mut watercooler = room(&t, "watercooler");
    t.write(move |tx| watercooler.update(tx, None, Some(RoomType::Open)));
    assert_eq!(member_ids(&t, id("watercooler")).len() as i64, t.read(User::count));
    assert_eq!(room(&t, "watercooler").room_type, RoomType::Open);
    let stored: String = t.read(|c| Ok(c.query_row("SELECT type FROM rooms WHERE id = ?", [id("watercooler")], |r| r.get(0))?));
    assert_eq!(stored, "Rooms::Open");
}

#[test]
fn user_room_scopes() {
    let t = TestDb::new();
    let david = id("david");
    assert_eq!(t.read(|c| Room::for_user_of_type(c, david, RoomType::Direct)).len(), 2);
    assert_eq!(t.read(|c| Room::for_user_without_directs(c, david)).len(), 4);
    assert!(t.read(|c| Room::find_for_user(c, id("kevin"), id("pets"))).is_none());
    let ordered = t.read(|c| Membership::visible_with_ordered_room(c, david));
    let names: Vec<_> = ordered.iter().map(|(_, r)| r.name.clone()).collect();
    assert_eq!(names[names.len() - 4..], [Some("All Pets".into()), Some("All Talk".into()), Some("Designers".into()), Some("HQ".into())]);
}
