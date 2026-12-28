//! `ActiveStorage::Service::DiskService`: files at `<root>/<key[0..2]>/<key[2..4]>/<key>`, and the
//! signed disk URLs (`/rails/active_storage/disk/:encoded_key/*filename`) and upload tokens
//! (`PUT /rails/active_storage/disk/:encoded_token`).

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use rails_compat::MessageVerifier;

use crate::disposition::{content_disposition_with, escape_path, escape_segment};
use crate::filename::Filename;
use crate::json::Json;
use crate::key::{checksum_file, generate_key};
use crate::{Error, Result};

#[derive(Clone, Debug)]
pub struct DiskService {
    root: PathBuf,
    name: String,
}

/// The payload of a disk URL's `encoded_key` (purpose "blob_key").
#[derive(Clone, Debug, PartialEq)]
pub struct DiskKey {
    pub key: String,
    pub disposition: String,
    pub content_type: Option<String>,
    pub service_name: String,
}

/// The payload of a direct-upload `encoded_token` (purpose "blob_token").
#[derive(Clone, Debug, PartialEq)]
pub struct DiskToken {
    pub key: String,
    pub content_type: Option<String>,
    pub content_length: i64,
    pub checksum: String,
    pub service_name: String,
}

impl DiskService {
    /// Campfire's `local` service: `root: Rails.root.join("storage", "files")` (config/storage.yml).
    pub fn new(root: impl Into<PathBuf>, name: impl Into<String>) -> Self {
        Self { root: root.into(), name: name.into() }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn path_for(&self, key: &str) -> PathBuf {
        self.root.join(folder_for(key)).join(key)
    }

    /// `upload(key, io, checksum:)`, as in current Campfire: the file is written beside its place
    /// and its MD5 verified there, so nobody opens half of one. When it's uploaded again under the
    /// same key, whoever is reading the old one keeps it, and a new one that fails leaves it alone.
    pub fn upload(&self, key: &str, reader: impl Read, checksum: Option<&str>) -> Result<()> {
        let path = self.make_path_for(key)?;
        let incoming = self.path_for(&format!("{key}.{}", &generate_key()[..8]));
        let uploaded = write_verified(&incoming, reader, checksum).and_then(|()| Ok(fs::rename(&incoming, &path)?));
        if uploaded.is_err() {
            let _ = fs::remove_file(&incoming);
        }
        uploaded
    }

    pub fn download(&self, key: &str) -> Result<Vec<u8>> {
        fs::read(self.path_for(key)).map_err(not_found)
    }

    /// With the uploads of it that are still on their way.
    pub fn delete(&self, key: &str) -> Result<()> {
        self.delete_prefixed(&format!("{key}."))?;
        Ok(unless_gone(fs::remove_file(self.path_for(key)))?)
    }

    /// `delete_prefixed(prefix)`: `rm_rf` everything matching `path_for("#{prefix}*")`.
    pub fn delete_prefixed(&self, prefix: &str) -> Result<()> {
        let pattern = self.path_for(prefix);
        let pattern = pattern.to_string_lossy();
        let (dir, stem) = pattern.rsplit_once('/').unwrap_or((".", &pattern));
        let Ok(entries) = fs::read_dir(dir) else { return Ok(()) };
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with(stem) {
                let path = entry.path();
                // An upload may have been put in place since it was listed.
                unless_gone(if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) })?;
            }
        }
        Ok(())
    }

    pub fn exist(&self, key: &str) -> bool {
        self.path_for(key).exists()
    }

    /// The path of `service.url(key, expires_in:, filename:, content_type:, disposition:)`
    /// (the caller prefixes `ActiveStorage::Current.url_options`' protocol and host).
    pub fn url_path(
        &self,
        verifier: &MessageVerifier,
        key: &str,
        expires_at: Option<jiff::Timestamp>,
        filename: &Filename,
        content_type: Option<&str>,
        disposition: &str,
    ) -> String {
        let sanitized = filename.sanitized();
        let payload = Json::Object(vec![
            ("key".into(), key.into()),
            ("disposition".into(), content_disposition_with(disposition, &sanitized).into()),
            ("content_type".into(), content_type.map_or(Json::Null, Json::from)),
            ("service_name".into(), self.name.as_str().into()),
        ]);
        let encoded_key = verifier.generate_raw(&payload.encode(), Some("blob_key"), expires_at);
        format!("/rails/active_storage/disk/{}/{}", escape_segment(&encoded_key), escape_path(&sanitized))
    }

    /// The path of `url_for_direct_upload`.
    pub fn url_path_for_direct_upload(
        &self,
        verifier: &MessageVerifier,
        key: &str,
        expires_at: jiff::Timestamp,
        content_type: Option<&str>,
        content_length: i64,
        checksum: &str,
    ) -> String {
        let payload = Json::Object(vec![
            ("key".into(), key.into()),
            ("content_type".into(), content_type.map_or(Json::Null, Json::from)),
            ("content_length".into(), content_length.into()),
            ("checksum".into(), checksum.into()),
            ("service_name".into(), self.name.as_str().into()),
        ]);
        let token = verifier.generate_raw(&payload.encode(), Some("blob_token"), Some(expires_at));
        format!("/rails/active_storage/disk/{}", escape_segment(&token))
    }

    fn make_path_for(&self, key: &str) -> Result<PathBuf> {
        let path = self.path_for(key);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        Ok(path)
    }
}

fn write_verified(path: &Path, mut reader: impl Read, checksum: Option<&str>) -> Result<()> {
    let mut file = fs::File::create(path)?;
    io::copy(&mut reader, &mut file)?;
    file.flush()?;
    drop(file);
    match checksum {
        Some(checksum) if checksum_file(path)? != checksum => Err(Error::Integrity),
        _ => Ok(()),
    }
}

/// `DiskController#decode_verified_key`.
pub fn decode_verified_key(verifier: &MessageVerifier, encoded_key: &str, now: jiff::Timestamp) -> Option<DiskKey> {
    let data = Json::parse(&verifier.verify_raw(encoded_key, Some("blob_key"), now).ok()?).ok()?;
    Some(DiskKey {
        key: data.get("key")?.as_str()?.to_string(),
        disposition: data.get("disposition")?.as_str()?.to_string(),
        content_type: data.get("content_type").and_then(Json::as_str).map(str::to_string),
        service_name: data.get("service_name")?.as_str()?.to_string(),
    })
}

/// `DiskController#decode_verified_token`.
pub fn decode_verified_token(verifier: &MessageVerifier, encoded_token: &str, now: jiff::Timestamp) -> Option<DiskToken> {
    let data = Json::parse(&verifier.verify_raw(encoded_token, Some("blob_token"), now).ok()?).ok()?;
    Some(DiskToken {
        key: data.get("key")?.as_str()?.to_string(),
        content_type: data.get("content_type").and_then(Json::as_str).map(str::to_string),
        content_length: data.get("content_length")?.as_i64()?,
        checksum: data.get("checksum")?.as_str()?.to_string(),
        service_name: data.get("service_name")?.as_str()?.to_string(),
    })
}

/// `[key[0..1], key[2..3]].join("/")`.
fn folder_for(key: &str) -> String {
    let a = key.get(0..2).unwrap_or(key);
    let b = key.get(2..4).or_else(|| key.get(2..)).unwrap_or("");
    format!("{a}/{b}")
}

fn not_found(e: io::Error) -> Error {
    if e.kind() == io::ErrorKind::NotFound { Error::FileNotFound } else { e.into() }
}

fn unless_gone(removed: io::Result<()>) -> io::Result<()> {
    match removed {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        removed => removed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::key::checksum;

    #[test]
    fn an_upload_with_a_checksum_is_verified() {
        let root = tempfile::tempdir().unwrap();
        let service = DiskService::new(root.path(), "local");
        service.upload("matching", &b"bytes"[..], Some(&checksum(b"bytes"))).unwrap();
        assert_eq!(service.download("matching").unwrap(), b"bytes");

        let mismatched = service.upload("mismatched", &b"bytes"[..], Some(&checksum(b"other bytes")));
        assert!(matches!(mismatched, Err(Error::Integrity)), "{mismatched:?}");
        assert!(!service.exist("mismatched"));

        service.upload("unchecked", &b"bytes"[..], None).unwrap();
        assert_eq!(service.download("unchecked").unwrap(), b"bytes");
    }

    fn files(service: &DiskService, key: &str) -> Vec<String> {
        let folder = service.path_for(key).parent().unwrap().to_path_buf();
        fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect()
    }

    #[test]
    fn an_upload_again_that_fails_its_check_leaves_the_stored_file_alone() {
        let root = tempfile::tempdir().unwrap();
        let service = DiskService::new(root.path(), "local");
        service.upload("stored", &b"bytes"[..], Some(&checksum(b"bytes"))).unwrap();
        let mut reading = fs::File::open(service.path_for("stored")).unwrap();

        let damaged = service.upload("stored", &b"damaged"[..], Some(&checksum(b"bytes")));
        assert!(matches!(damaged, Err(Error::Integrity)), "{damaged:?}");
        assert_eq!(service.download("stored").unwrap(), b"bytes");
        assert_eq!(files(&service, "stored"), ["stored"]);

        // Whoever is reading the old one keeps it
        service.upload("stored", &b"another"[..], None).unwrap();
        let mut old = Vec::new();
        reading.read_to_end(&mut old).unwrap();
        assert_eq!(old, b"bytes");
        assert_eq!(service.download("stored").unwrap(), b"another");
    }

    #[test]
    fn a_file_deleted_while_its_uploaded_stays_deleted() {
        /// Deletes the file once it's being written.
        struct Deleting<'a>(&'a DiskService, &'a [u8]);
        impl Read for Deleting<'_> {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                self.0.delete("late").unwrap();
                self.1.read(buffer)
            }
        }
        let root = tempfile::tempdir().unwrap();
        let service = DiskService::new(root.path(), "local");
        assert!(service.upload("late", Deleting(&service, b"bytes"), None).is_err());
        assert!(files(&service, "late").is_empty());
    }
}
