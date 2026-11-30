//! Movie releases from two public Torznab feeds and an optional private endpoint.
mod settings;
pub(crate) use settings::{SettingsStore, SettingsView};

use super::{backoff, Candidate};
use crate::magnet::{merge_magnet_sources, parse_magnet};
use futures_util::StreamExt;
use reqwest::{redirect::Policy, Client};
use roxmltree::Node;
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant, SystemTime},
};
use url::{Host, Url};

const RARBG: &str = "https://therarbg.com/api/torznab";
const TORLOCK: &str = "https://www.torlock.com/torznab/api";
const LIMIT: usize = 2 * 1024 * 1024;
static RARBG_RETRY: Mutex<Option<Instant>> = Mutex::new(None);
static TORLOCK_RETRY: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(Clone)]
pub(crate) struct Index {
    endpoint: Url,
    key: Option<String>,
    label: String,
    cooldown: Option<&'static Mutex<Option<Instant>>>,
}

impl Index {
    pub(crate) fn public_rarbg() -> Self {
        Self {
            endpoint: Url::parse(RARBG).unwrap(),
            key: None,
            label: "TheRARBG".into(),
            cooldown: Some(&RARBG_RETRY),
        }
    }

    pub(crate) fn public_torlock() -> Self {
        Self {
            endpoint: Url::parse(TORLOCK).unwrap(),
            key: None,
            label: "TorLock".into(),
            cooldown: Some(&TORLOCK_RETRY),
        }
    }

    fn custom(endpoint: Url, key: Option<String>) -> Self {
        Self {
            label: format!(
                "自定义 Torznab · {}",
                endpoint.host_str().unwrap_or_default()
            ),
            endpoint,
            key,
            cooldown: None,
        }
    }
}

fn local_endpoint(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private(),
        Some(Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        Some(Host::Domain(name)) => {
            !name.contains('.')
                || name.ends_with(".local")
                || name.ends_with(".lan")
                || name.ends_with(".home.arpa")
        }
        None => false,
    }
}

fn endpoint_url(raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    let mut url = Url::parse(raw).map_err(|_| "请填写完整的 Torznab API 地址。")?;
    if raw.len() > 2048
        || raw.chars().any(char::is_control)
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请单独填写 API Key，索引地址不能包含查询参数、用户名或密码。".into());
    }
    if !(url.scheme() == "https" || url.scheme() == "http" && local_endpoint(&url)) {
        return Err("公网索引需要 HTTPS；本机或局域网索引也支持 HTTP。".into());
    }
    // Jackett copies the feed base and Prowlarr copies /<indexer-id>/.
    let base = url.path().trim_end_matches('/');
    let last = base.rsplit('/').next().unwrap_or_default();
    if last == "torznab" && base.contains("/results/")
        || !last.is_empty() && last.bytes().all(|b| b.is_ascii_digit())
    {
        url.set_path(&format!("{base}/api"));
    }
    Ok(url)
}

pub(crate) fn public_page(url: &Url) -> bool {
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let parts = url.path().trim_matches('/').split('/').collect::<Vec<_>>();
    fn slug(s: &str) -> bool {
        !s.is_empty()
            && s.len() <= 400
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }
    match (url.host_str(), parts.as_slice()) {
        (Some("therarbg.com"), ["post-detail", id, name]) => slug(id) && slug(name),
        (Some("www.torlock.com"), ["torrent", id, name]) => {
            !id.is_empty()
                && id.bytes().all(|b| b.is_ascii_digit())
                && name.strip_suffix(".html").is_some_and(slug)
        }
        _ => false,
    }
}

fn words(text: &str) -> Vec<String> {
    text.replace(['\'', '’'], "")
        .split(|c: char| !c.is_alphanumeric())
        .filter(|p| !p.is_empty())
        .map(str::to_lowercase)
        .collect()
}

fn year_word(text: &str) -> Option<i32> {
    (text.len() == 4)
        .then(|| text.parse::<i32>().ok())
        .flatten()
        .filter(|y| (1880..=2200).contains(y))
}

pub(super) fn release_match(
    title: &str,
    names: &[&str],
    year: i32,
    listed_year: Option<i32>,
) -> Option<bool> {
    if listed_year.is_some_and(|value| value != year) {
        return None;
    }
    let tokens = words(title);
    if tokens.iter().any(|w| {
        matches!(
            w.as_str(),
            "trailer" | "teaser" | "sample" | "预告片" | "预告" | "花絮"
        )
    }) {
        return None;
    }
    // Some feeds wrap the actual release title in a leading codec/language tag
    // and a trailing group label, for example "[XviD - Eng Ac3] Film [TNTVillage]".
    let mut bare = title.trim();
    if let Some((tag, release)) = bare.strip_prefix('[').and_then(|s| s.split_once(']')) {
        if words(tag).iter().any(|token| {
            matches!(
                token.as_str(),
                "xvid"
                    | "h264"
                    | "x264"
                    | "h265"
                    | "x265"
                    | "1080p"
                    | "720p"
                    | "2160p"
                    | "bluray"
                    | "webrip"
            )
        }) {
            bare = release.trim();
        }
    }
    for group in ["[TNTVillage]", "[YTS]", "[YIFY]"] {
        if let Some(s) = bare.strip_suffix(group) {
            bare = s.trim();
        }
    }
    let tokens = words(bare);
    for name in names {
        let query = words(name);
        if query.is_empty() || !tokens.starts_with(&query) {
            continue;
        }
        let tail = &tokens[query.len()..];
        let release_year = tail.iter().find_map(|s| year_word(s));
        if release_year.is_some_and(|value| value != year) {
            continue;
        }
        // Prevent a sequel or a longer, unrelated title from matching a short title prefix.
        let Some(first) = tail.first() else {
            return Some(listed_year.is_some());
        };
        let quality = matches!(
            first.as_str(),
            "2160p"
                | "1080p"
                | "1080i"
                | "720p"
                | "480p"
                | "4k"
                | "bluray"
                | "blu"
                | "web"
                | "webdl"
                | "webrip"
                | "dvdrip"
                | "bdrip"
                | "remux"
                | "uhd"
        );
        if year_word(first) == Some(year) || quality {
            return Some(release_year.is_some() || listed_year.is_some());
        }
    }
    None
}

fn field<'a>(item: Node<'a, 'a>, tag: &str) -> Option<&'a str> {
    item.children()
        .find(|n| n.is_element() && n.tag_name().name() == tag)?
        .text()
        .map(str::trim)
}

fn attr<'a>(item: Node<'a, 'a>, name: &str) -> Option<&'a str> {
    item.children()
        .find(|n| {
            n.is_element() && n.tag_name().name() == "attr" && n.attribute("name") == Some(name)
        })?
        .attribute("value")
        .map(str::trim)
}

fn magnet(item: Node<'_, '_>, title: &str) -> Option<(String, String)> {
    let identifier = attr(item, "infohash").and_then(|hash| {
        let mut url = Url::parse("magnet:?").ok()?;
        url.query_pairs_mut()
            .append_pair("xt", &format!("urn:btih:{hash}"))
            .append_pair("dn", title);
        parse_magnet(url.as_str()).ok()
    });
    let enclosure = item
        .children()
        .find(|n| n.has_tag_name("enclosure"))
        .and_then(|n| n.attribute("url"));
    for input in [attr(item, "magneturl"), field(item, "link"), enclosure]
        .into_iter()
        .flatten()
    {
        if let Ok((hash, _, uri)) = parse_magnet(input) {
            if identifier
                .as_ref()
                .is_some_and(|(expected, _, _)| expected != &hash)
            {
                return None;
            }
            return Some((hash, uri));
        }
    }
    identifier.map(|(hash, _, uri)| (hash, uri))
}

fn parse_feed(
    xml: &[u8],
    index: &Index,
    names: &[&str],
    year: i32,
) -> Result<Vec<Candidate>, String> {
    let text = std::str::from_utf8(xml).map_err(|_| "索引响应不是 UTF-8。")?;
    let doc = roxmltree::Document::parse(text).map_err(|_| "索引没有返回有效的 Torznab RSS。")?;
    let root = doc.root_element();
    if root.has_tag_name("error") {
        return Err(match root.attribute("code") {
            Some("100" | "101" | "102") => "索引拒绝认证，请检查 API Key。",
            _ => "索引返回 API 错误，请检查地址和搜索权限。",
        }
        .into());
    }
    let channel = root
        .children()
        .find(|n| n.has_tag_name("channel"))
        .filter(|_| root.has_tag_name("rss"))
        .ok_or("返回内容不是 Torznab RSS。")?;
    let mut results = Vec::new();
    for item in channel
        .children()
        .filter(|n| n.has_tag_name("item"))
        .take(100)
    {
        let Some(title) = field(item, "title")
            .filter(|t| !t.is_empty() && t.len() <= 512 && !t.chars().any(char::is_control))
        else {
            continue;
        };
        let Some(exact_year) =
            release_match(title, names, year, attr(item, "year").and_then(year_word))
        else {
            continue;
        };
        let Some((hash, uri)) = magnet(item, title) else {
            continue;
        };
        let page = [field(item, "comments"), field(item, "guid")]
            .into_iter()
            .flatten()
            .filter_map(|s| Url::parse(s).ok())
            .find(|url| {
                index.cooldown.is_some()
                    && url.host_str() == index.endpoint.host_str()
                    && public_page(url)
            });
        let source = page
            .map(String::from)
            .unwrap_or_else(|| index.label.clone());
        let seeders = attr(item, "seeders").and_then(|s| s.parse::<u32>().ok());
        let year_reason = if exact_year {
            format!("片名和年份 {year} 匹配")
        } else {
            "片名匹配，索引未提供作品年份，需核对".into()
        };
        let size = field(item, "size")
            .or_else(|| attr(item, "size"))
            .and_then(|s| s.parse().ok())
            .or_else(|| {
                item.children()
                    .find(|n| n.has_tag_name("enclosure"))?
                    .attribute("length")?
                    .parse()
                    .ok()
            });
        let quality = super::Quality::new(super::Quality::resolution_in(title), size, seeders);
        let candidate = Candidate {
            title: title.to_owned(),
            uri,
            source,
            reason: format!("{}：{year_reason}；索引未提供发行许可。", index.label),
            license_url: String::new(),
            quality,
        };
        results.push((hash, candidate));
    }
    let now = super::Quality::now();
    results.sort_by_key(|(_, c)| std::cmp::Reverse(c.quality.rank(now)));
    let mut unique = Vec::<Candidate>::new();
    let mut positions = HashMap::<String, usize>::new();
    for (hash, candidate) in results {
        if let Some(index) = positions.get(&hash) {
            let first = &mut unique[*index];
            first.uri = merge_magnet_sources(&first.uri, &candidate.uri)?;
            first.quality.combine_observations(&candidate.quality);
        } else if unique.len() < 24 {
            positions.insert(hash, unique.len());
            unique.push(candidate);
        }
    }
    Ok(unique)
}

async fn request(client: &Client, index: &Index, term: &str) -> Result<Vec<u8>, String> {
    if let Some(gate) = index.cooldown {
        let retry = *gate.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(wait) = retry.and_then(|t| t.checked_duration_since(Instant::now())) {
            return Err(format!("索引限流，请在 {} 秒后重试。", wait.as_secs() + 1));
        }
    }
    let mut url = index.endpoint.clone();
    {
        let mut params = url.query_pairs_mut();
        params
            .append_pair(
                "t",
                if index.cooldown.is_some() {
                    "movie"
                } else {
                    "search"
                },
            )
            .append_pair("cat", "2000")
            .append_pair("limit", "50")
            .append_pair("q", term);
        if let Some(key) = &index.key {
            params.append_pair("apikey", key);
        }
    }
    let response = client.get(url).send().await.map_err(|e| {
        if e.is_timeout() {
            "连接索引超时，请稍后重试。"
        } else {
            "无法连接索引服务，请检查地址和网络。"
        }
    })?;
    let status = response.status();
    if let Some(delay) = backoff(
        status.as_u16(),
        response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|h| h.to_str().ok()),
        SystemTime::now(),
    ) {
        if let Some(gate) = index.cooldown {
            let mut retry = gate.lock().unwrap_or_else(|e| e.into_inner());
            let until = Instant::now() + delay;
            *retry = Some(retry.map_or(until, |current| current.max(until)));
        }
        return Err(format!("索引限流，请在 {} 秒后重试。", delay.as_secs()));
    }
    if !status.is_success() {
        return Err(format!("索引返回 HTTP {}。", status.as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|size| size > LIMIT as u64)
    {
        return Err("索引响应超过大小限制。".into());
    }
    let mut chunks = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|_| "读取索引响应时连接中断。")?;
        if chunk.len() > LIMIT - bytes.len() {
            return Err("索引响应超过大小限制。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(crate) fn search(
    index: &Index,
    names: &[&str],
    year: i32,
) -> impl std::future::Future<Output = Result<Vec<Candidate>, String>> + Send + 'static {
    // Tauri runs searches on its multithreaded executor after the invoking stack unwinds.
    let index = index.clone();
    let aliases: Vec<String> = names
        .iter()
        .copied()
        .filter(|name| !name.trim().is_empty())
        .map(str::to_owned)
        .collect();
    async move {
        let mut builder = super::http_client_builder()
            .redirect(Policy::none())
            .user_agent("SmartSoundDLNA movie catalog/1.0")
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(19));
        if local_endpoint(&index.endpoint) {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|_| "无法初始化 Torznab 检索。")?;
        let names: Vec<_> = aliases.iter().map(String::as_str).collect();
        for name in names.iter().take(3) {
            let xml = request(&client, &index, name).await?;
            let found = parse_feed(&xml, &index, &names, year)?;
            if !found.is_empty() {
                return Ok(found);
            }
        }
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests;
