use super::*;
use crate::magnet::trusted_torrent_source;
use futures_util::StreamExt;
use librqbit::{dht::Id20, ListOnlyResponse};
use url::Url;

const MAX_METADATA: usize = 4 * 1024 * 1024;

fn list_options() -> AddTorrentOptions {
    AddTorrentOptions {
        list_only: true,
        sub_folder: Some(String::new()),
        ..Default::default()
    }
}

fn listed(response: AddTorrentResponse, hash: Id20) -> Result<ListOnlyResponse, String> {
    match response {
        AddTorrentResponse::ListOnly(list) if list.info_hash == hash => Ok(list),
        _ => Err("种子信息与磁力链接的哈希不匹配。".into()),
    }
}

async fn checked_publisher(
    session: &std::sync::Arc<Session>,
    url: &Url,
    hash: Id20,
) -> Result<ListOnlyResponse, String> {
    if !trusted_torrent_source(url) {
        return Err("不支持该种子发布地址。".into());
    }
    let from_archive = url.host_str() == Some("archive.org");
    let client = crate::movie_discovery::http_client_builder()
        .connect_timeout(Duration::from_secs(7))
        .timeout(Duration::from_secs(14))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            let u = attempt.url();
            // Archive may redirect downloads to its static file servers.
            if from_archive
                && attempt.previous().len() < 4
                && u.scheme() == "https"
                && u.port().is_none()
                && u.username().is_empty()
                && u.password().is_none()
                && u.host_str()
                    .is_some_and(|h| h == "archive.org" || h.ends_with(".archive.org"))
                && u.path().ends_with(".torrent")
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|_| "无法初始化发行方连接。")?;
    let response = client
        .get(url.clone())
        .send()
        .await
        .map_err(|_| "无法获取发行方种子。")?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|n| n > MAX_METADATA as u64)
    {
        return Err("发行方未提供有效种子。".into());
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "读取发行方种子失败。")?;
        if chunk.len() > MAX_METADATA - bytes.len() {
            return Err("种子元数据超出限制。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    // List-only parses the same bencoded file that will be used to download.
    // It never starts a transfer for an unexpected hash.
    let response = session
        .add_torrent(AddTorrent::from_bytes(bytes), Some(list_options()))
        .await
        .map_err(|_| "发行方种子无效。")?;
    listed(response, hash)
}

pub(super) async fn resolve(
    session: &std::sync::Arc<Session>,
    magnet: &str,
    hash: Id20,
    source: Option<&Url>,
) -> Result<ListOnlyResponse, String> {
    let peers = async {
        let response = session
            .add_torrent(AddTorrent::from_url(magnet), Some(list_options()))
            .await
            .map_err(|_| "未能通过节点取得有效的种子信息。".to_owned())?;
        listed(response, hash)
    };
    let fetch = async {
        let Some(url) = source else {
            return peers.await;
        };
        let publisher = checked_publisher(session, url, hash);
        tokio::pin!(peers, publisher);
        tokio::select! {
            result = &mut publisher => match result { Ok(list) => Ok(list), Err(_) => peers.await },
            result = &mut peers => match result { Ok(list) => Ok(list), Err(_) => publisher.await },
        }
    };
    tokio::time::timeout(Duration::from_secs(180), fetch)
        .await
        .map_err(|_| "获取种子信息超时，资源可能暂时没有可连接的节点。".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn publisher_metainfo_must_match_the_requested_hash_before_a_job_is_started() {
        let bytes = b"d4:infod6:lengthi1e4:name8:film.mp412:piece lengthi16384e6:pieces20:abcdefghijklmnopqrstee";
        let hash = librqbit::torrent_from_bytes(bytes).unwrap().info_hash;
        let target = tempfile::tempdir().unwrap();
        let session = Session::new_with_opts(
            target.path().into(),
            SessionOptions {
                dht: None,
                disable_trackers: true,
                disable_local_service_discovery: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        for (expected, accepted) in [(hash, true), (Id20::new([0; 20]), false)] {
            let response = session
                .add_torrent(
                    AddTorrent::from_bytes(bytes.as_slice()),
                    Some(list_options()),
                )
                .await
                .unwrap();
            assert_eq!(listed(response, expected).is_ok(), accepted);
        }
        assert!(session.with_torrents(|torrents| torrents.next().is_none()));
        assert_eq!(std::fs::read_dir(target.path()).unwrap().count(), 0);
        session.stop().await;
    }
}
