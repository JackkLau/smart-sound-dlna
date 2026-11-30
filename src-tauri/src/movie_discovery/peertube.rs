//! Search Sepia's public index and confirm each release at its publishing PeerTube instance.
use super::{release_year, title_matches, Candidate};
use crate::magnet::parse_magnet;
use futures_util::{stream, StreamExt};
use reqwest::{redirect::Policy, Client, ClientBuilder, StatusCode};
use serde_json::Value;
use std::{collections::HashSet, net::IpAddr, time::Duration};
use url::{Host, Url};
use uuid::Uuid;

const INDEX: &str = "https://sepiasearch.org/api/v1/search/videos";
const MAX_DETAILS: usize = 8;

fn public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && !(a == 0
                    || a >= 224
                    || (a == 100 && (64..=127).contains(&b))
                    || (a == 192 && ((b == 0 && c == 0) || (b == 88 && c == 99)))
                    || (a == 198 && (b == 18 || b == 19)))
        }
        IpAddr::V6(ip) => {
            let s = ip.segments();
            s[0] & 0xe000 == 0x2000
                && s[0] != 0x2002
                && !(s[0] == 0x2001 && (s[1] < 0x200 || s[1] == 0xdb8))
                && !(s[0] == 0x3fff && s[1] < 0x1000)
        }
    }
}

fn page_id(url: &Url) -> Option<Uuid> {
    let Host::Domain(domain) = url.host()? else {
        return None;
    };
    if url.scheme() != "https"
        || !domain.contains('.')
        || domain.ends_with('.')
        || domain.ends_with(".local")
        || domain.ends_with(".localhost")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let id = url
        .path()
        .strip_prefix("/videos/watch/")
        .or_else(|| url.path().strip_prefix("/api/v1/videos/"))?;
    let uuid = Uuid::parse_str(id).ok()?;
    (uuid.to_string() == id).then_some(uuid)
}

pub(crate) fn is_evidence_page(url: &Url) -> bool {
    page_id(url).is_some()
}

fn client_builder() -> ClientBuilder {
    super::http_client_builder()
        .user_agent("SmartSoundDLNA movie catalog")
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(8))
}

async fn publisher_client(url: &Url, known: &Client) -> Result<Client, String> {
    let host = url.domain().ok_or("PeerTube 发布站地址无效。")?;
    // The application knows these public instances independently of search results.
    // As with the fixed index, system proxies may resolve them.
    if matches!(
        host,
        "fedi.video"
            | "video.omniatv.com"
            | "video.blender.org"
            | "framatube.org"
            | "peertube2.cpy.re"
    ) {
        return Ok(known.clone());
    }
    let lookup = tokio::time::timeout(Duration::from_secs(3), tokio::net::lookup_host((host, 443)))
        .await
        .map_err(|_| "PeerTube 发布站域名解析超时。")?
        .map_err(|_| "无法解析 PeerTube 发布站域名。")?;
    let addresses: Vec<_> = lookup.collect();
    if addresses.is_empty() || addresses.iter().any(|addr| !public_address(addr.ip())) {
        return Err("PeerTube 发布站未解析为公网地址。".into());
    }
    // Pin the checked addresses for this request, including its TLS hostname.
    client_builder()
        .no_proxy()
        .resolve_to_addrs(host, &addresses)
        .build()
        .map_err(|_| "无法连接 PeerTube 发布站。".into())
}

async fn get(client: &Client, url: Url) -> Result<Option<Value>, String> {
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "无法连接 PeerTube。")?;
    match response.status() {
        StatusCode::NOT_FOUND | StatusCode::GONE => return Ok(None),
        s if !s.is_success() => return Err(format!("PeerTube 返回 HTTP {}。", s.as_u16())),
        _ => {}
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "PeerTube 响应中断。")? {
        if chunk.len() > 1024 * 1024 - bytes.len() {
            return Err("PeerTube 响应超过大小限制。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "PeerTube 响应格式无效。".into())
}

fn licence(video: &Value) -> Option<&'static str> {
    match video["licence"]["id"].as_u64()? {
        1 => Some("CC BY"),
        2 => Some("CC BY-SA"),
        3 => Some("CC BY-ND"),
        4 => Some("CC BY-NC"),
        5 => Some("CC BY-NC-SA"),
        6 => Some("CC BY-NC-ND"),
        7 => Some("CC0"),
        8 => Some("Public Domain Mark"),
        _ => None,
    }
}

fn watch_page(video: &Value, names: &[&str], year: i32) -> Option<Url> {
    let title = video["name"].as_str()?;
    if title.len() > 512
        || !title_matches(title, names, year)
        || !matches!(video["privacy"]["id"].as_u64(), Some(1))
        || video["isLive"] == true
        || licence(video).is_none()
        || video["originallyPublishedAt"]
            .as_str()
            .and_then(release_year)
            .is_some_and(|y| y != year)
    {
        return None;
    }
    let url = Url::parse(video["url"].as_str()?).ok()?;
    let uuid = page_id(&url)?;
    (url.path().starts_with("/videos/watch/") && video["uuid"].as_str()? == uuid.to_string())
        .then_some(url)
}

fn video_magnet(file: &Value, page: &Url) -> Option<String> {
    if file["size"].as_u64()? == 0 || file["hasVideo"] == false || file["hasAudio"] == false {
        return None;
    }
    let video_url = Url::parse(file["fileUrl"].as_str()?).ok()?;
    if !["mp4", "mkv", "m2ts"].contains(
        &video_url
            .path()
            .rsplit('.')
            .next()?
            .to_ascii_lowercase()
            .as_str(),
    ) {
        return None;
    }
    let raw = file["magnetUri"].as_str()?;
    if raw.len() > 8192 {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    if parsed.scheme() != "magnet" || parsed.host().is_some() || !parsed.path().is_empty() {
        return None;
    }
    let mut compatible = Url::parse("magnet:?").ok()?;
    for (key, value) in parsed.query_pairs() {
        match key.as_ref() {
            "xt" | "dn" => {
                compatible.query_pairs_mut().append_pair(&key, &value);
            }
            "tr" if Url::parse(&value).is_ok_and(|u| {
                matches!(u.scheme(), "https" | "http" | "udp")
                    && u.host().is_some()
                    && u.username().is_empty()
                    && u.password().is_none()
            }) =>
            {
                compatible.query_pairs_mut().append_pair("tr", &value);
            }
            _ => {}
        }
    }
    // Only pass publisher-advertised accelerators that belong to this file and instance.
    if let Some(torrent) = file["torrentUrl"].as_str().and_then(|s| Url::parse(s).ok()) {
        if page.origin() == torrent.origin()
            && crate::magnet::trusted_torrent_source(&torrent)
            && parsed
                .query_pairs()
                .any(|(k, v)| k == "xs" && v == torrent.as_str())
        {
            compatible
                .query_pairs_mut()
                .append_pair("xs", torrent.as_str());
            if video_url.origin() == page.origin()
                && crate::magnet::trusted_web_seed(&video_url)
                && parsed
                    .query_pairs()
                    .any(|(k, v)| k == "ws" && v == video_url.as_str())
            {
                compatible
                    .query_pairs_mut()
                    .append_pair("ws", video_url.as_str());
            }
        }
    }
    parse_magnet(compatible.as_str())
        .ok()
        .map(|(_, _, uri)| uri)
}

fn versions(video: &Value, page: &Url, names: &[&str], year: i32) -> Vec<Candidate> {
    if watch_page(video, names, year).as_ref() != Some(page) || video["downloadEnabled"] != true {
        return vec![];
    }
    let mut details = page.clone();
    details.set_path(&format!(
        "/api/v1/videos/{}",
        video["uuid"].as_str().unwrap()
    ));
    let evidence = if video["originallyPublishedAt"]
        .as_str()
        .and_then(release_year)
        .is_some()
    {
        format!("片名与首映年份 {year} 一致")
    } else {
        "片名一致，发布方未注明首映年份，需核对".into()
    };
    let files = video["files"].as_array().into_iter().flatten().chain(
        video["streamingPlaylists"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|list| list["files"].as_array().into_iter().flatten()),
    );
    let mut seen = HashSet::new();
    files
        .filter_map(|file| {
            let uri = video_magnet(file, page)?;
            let resolution = file["resolution"]["id"].as_u64().filter(|r| *r > 0)?;
            let title = video["name"].as_str()?;
            // Prefer progressive files when both they and HLS provide the same resolution.
            seen.insert(resolution).then(|| Candidate {
                title: format!("{title} · {resolution}p"),
                quality: super::Quality::new(
                    u32::try_from(resolution).ok(),
                    file["size"].as_u64(),
                    None,
                ),
                uri,
                source: page.to_string(),
                reason: format!(
                    "PeerTube · {evidence}；发布方标注 {}；{resolution}p，节点状态未知。",
                    licence(video).unwrap()
                ),
                // PeerTube licence IDs generally do not state a version. Link to the publisher's evidence.
                license_url: details.to_string(),
            })
        })
        .take(8)
        .collect()
}

async fn index(client: &Client, name: &str) -> Result<Vec<Value>, String> {
    let mut url = Url::parse(INDEX).unwrap();
    url.query_pairs_mut()
        .append_pair("search", name)
        .append_pair("count", "32");
    let mut page = get(client, url).await?.ok_or("PeerTube 索引暂不可用。")?;
    serde_json::from_value(page["data"].take()).map_err(|_| "PeerTube 搜索结果无效。".into())
}

async fn load_versions(
    client: &Client,
    page: Url,
    names: &[&str],
    year: i32,
) -> Result<Vec<Candidate>, String> {
    let host_client = publisher_client(&page, client).await?;
    let mut url = page.clone();
    url.set_path(&format!("/api/v1/videos/{}", page_id(&page).unwrap()));
    Ok(match get(&host_client, url).await? {
        Some(video) => versions(&video, &page, names, year),
        None => vec![],
    })
}

pub(super) async fn search(names: &[&str], year: i32) -> Result<Vec<Candidate>, String> {
    let client = client_builder()
        .build()
        .map_err(|_| "无法初始化 PeerTube 搜索。")?;
    let mut terms = Vec::new();
    for &name in names {
        let name = name.trim();
        if !name.is_empty() && !terms.contains(&name) {
            terms.push(name);
        }
    }
    let mut pages = Vec::new();
    let mut seen = HashSet::new();
    let mut error = None;
    let mut queries = Vec::new();
    for name in terms.into_iter().take(3) {
        queries.push(index(&client, name));
    }
    let mut searches = stream::iter(queries).buffered(3);
    while let Some(result) = searches.next().await {
        match result {
            Ok(videos) => {
                for video in videos {
                    if let Some(page) = watch_page(&video, names, year) {
                        if seen.insert(page.clone()) {
                            let dated = video["originallyPublishedAt"]
                                .as_str()
                                .and_then(release_year)
                                .is_some();
                            pages.push((!dated, page));
                        }
                    }
                }
            }
            Err(e) => error = Some(e),
        }
    }
    pages.sort_by_key(|(undated, _)| *undated);
    let mut details = Vec::new();
    for (_, page) in pages.into_iter().take(MAX_DETAILS) {
        details.push(load_versions(&client, page, names, year));
    }
    let mut work = stream::iter(details).buffered(4);
    let mut found = Vec::new();
    while let Some(result) = work.next().await {
        match result {
            Ok(items) => found.extend(items),
            Err(e) => error = Some(e),
        }
    }
    if let Some(error) = error {
        if found.is_empty() {
            return Err(error);
        }
        for item in &mut found {
            item.reason.push_str("另有 PeerTube 发布站暂不可用。");
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests;
