use super::{endpoint_url, Index};
use crate::session_cache::{credential_store, CredentialStore};
use serde::{Deserialize, Serialize};
use std::{
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

#[derive(Default, Deserialize, Serialize)]
struct Saved {
    endpoint: String,
    credential: Option<uuid::Uuid>,
}

#[derive(Default, Serialize)]
pub(crate) struct SettingsView {
    pub endpoint: String,
    pub has_api_key: bool,
}

impl Saved {
    fn view(&self) -> SettingsView {
        SettingsView {
            endpoint: self.endpoint.clone(),
            has_api_key: self.credential.is_some(),
        }
    }
}

pub(crate) struct SettingsStore {
    path: PathBuf,
    credentials: Arc<dyn CredentialStore>,
    access: Mutex<()>,
}

impl SettingsStore {
    pub(crate) fn new(directory: &Path) -> Self {
        Self {
            path: directory.join("movie-search-index.json"),
            credentials: credential_store("com.localmusic.xiaomi-dlna.movie-index.v1"),
            access: Mutex::new(()),
        }
    }

    fn saved(&self) -> Result<Saved, String> {
        match std::fs::read(&self.path) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| "自定义索引配置格式无效。".into())
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Saved::default()),
            Err(_) => Err("无法读取自定义索引配置。".into()),
        }
    }

    fn persist(&self, settings: &Saved) -> Result<(), String> {
        let dir = self.path.parent().ok_or("索引配置缺少目录。")?;
        let data = serde_json::to_vec(settings).map_err(|_| "无法序列化自定义索引配置。")?;
        std::fs::create_dir_all(dir).map_err(|_| "无法创建索引配置目录。")?;
        let mut temp =
            tempfile::NamedTempFile::new_in(dir).map_err(|_| "无法创建索引配置文件。")?;
        temp.write_all(&data)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| "无法写入索引配置文件。")?;
        temp.persist(&self.path)
            .map_err(|_| "无法保存自定义索引配置。")?;
        Ok(())
    }

    pub(crate) fn view(&self) -> Result<SettingsView, String> {
        let _guard = self.access.lock().map_err(|_| "索引配置暂不可用。")?;
        Ok(self.saved()?.view())
    }

    pub(crate) fn load(&self) -> Result<Option<Index>, String> {
        let _guard = self.access.lock().map_err(|_| "索引配置暂不可用。")?;
        let saved = self.saved()?;
        if saved.endpoint.is_empty() {
            return Ok(None);
        }
        let endpoint = endpoint_url(&saved.endpoint)?;
        let key = match saved.credential {
            Some(id) => Some(
                self.credentials
                    .read(&id.to_string())?
                    .ok_or("自定义索引 API Key 已丢失，请重新设置。")?,
            ),
            None => None,
        };
        Ok(Some(Index::custom(endpoint, key)))
    }

    pub(crate) fn save(
        &self,
        endpoint: &str,
        api_key: Option<&str>,
    ) -> Result<SettingsView, String> {
        let _guard = self.access.lock().map_err(|_| "索引配置暂不可用。")?;
        let previous = self.saved()?;
        let endpoint: String = if endpoint.trim().is_empty() {
            String::new()
        } else {
            endpoint_url(endpoint)?.into()
        };
        let key = api_key.map(str::trim).filter(|_| !endpoint.is_empty());
        if key.is_some_and(|s| s.len() > 512 || s.chars().any(char::is_control)) {
            return Err("API Key 过长或包含控制字符。".into());
        }
        let new_key = key
            .filter(|s| !s.is_empty())
            .map(|secret| (uuid::Uuid::new_v4(), secret));
        let credential = match new_key {
            Some((id, secret)) => {
                self.credentials.write(&id.to_string(), secret)?;
                Some(id)
            }
            None if key.is_none() && previous.endpoint == endpoint && !endpoint.is_empty() => {
                previous.credential
            }
            None => None,
        };
        let saved = Saved {
            endpoint,
            credential,
        };
        if let Err(error) = self.persist(&saved) {
            if let Some((id, _)) = new_key {
                let _ = self.credentials.delete(&id.to_string());
            }
            return Err(error);
        }
        if let Some(id) = previous.credential.filter(|id| Some(*id) != credential) {
            self.credentials.delete(&id.to_string())?;
        }
        Ok(saved.view())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct MemoryCredentials(Mutex<HashMap<String, String>>);

    impl CredentialStore for MemoryCredentials {
        fn read(&self, id: &str) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().get(id).cloned())
        }
        fn write(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.into(), secret.into());
            Ok(())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    #[test]
    fn credential_is_private_and_never_carried_to_another_endpoint() {
        let dir = tempfile::tempdir().unwrap();
        let credentials = Arc::new(MemoryCredentials::default());
        let store = SettingsStore {
            path: dir.path().join("config.json"),
            credentials: credentials.clone(),
            access: Mutex::new(()),
        };
        let first = "http://localhost:9696/1/api";
        let view = store.save(first, Some("my-secret")).unwrap();
        assert!(view.has_api_key);
        assert!(!serde_json::to_string(&view).unwrap().contains("my-secret"));
        assert!(!std::fs::read_to_string(&store.path)
            .unwrap()
            .contains("my-secret"));
        store.save(first, None).unwrap();
        assert_eq!(
            store.load().unwrap().unwrap().key.as_deref(),
            Some("my-secret")
        );
        store.save("http://localhost:9696/2/api", None).unwrap();
        assert!(store.load().unwrap().unwrap().key.is_none());
        assert!(credentials.0.lock().unwrap().is_empty());
    }
}
