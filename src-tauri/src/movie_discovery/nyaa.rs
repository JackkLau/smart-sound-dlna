//! Movie releases in Nyaa's anime and live-action RSS categories.
use super::{backoff, http_client_builder, torznab::release_match, Candidate, Quality};
use crate::magnet::parse_magnet;
use futures_util::StreamExt;
use reqwest::{header::RETRY_AFTER, redirect::Policy, Client};
use roxmltree::Node;
use std::{
    collections::HashSet,
    future::Future,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime},
};
use url::Url;

const ORIGIN: &str = "https://nyaa.si";
const NS: &str = "https://nyaa.si/xmlns/nyaa";
const MAX_BYTES: usize = 2 * 1024 * 1024;
static RETRY_AT: Mutex<Option<Instant>> = Mutex::new(None);

pub(crate) fn public_page(url: &Url) -> bool {
    url.as_str()
        .strip_prefix("https://nyaa.si/view/")
        .is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 16
                && !id.starts_with('0')
                && id.bytes().all(|b| b.is_ascii_digit())
        })
}

fn tag<'a>(node: Node<'a, 'a>, name: &str, ns: Option<&str>) -> Option<&'a str> {
    node.children()
        .find(|n| n.is_element() && n.tag_name().name() == name && n.tag_name().namespace() == ns)?
        .text()
        .map(str::trim)
}

// RSS expresses sizes as rounded IEC values (for example, "21.7 GiB").
fn size_bytes(text: &str) -> Option<u64> {
    let mut parts = text.split_whitespace();
    let number: f64 = parts.next()?.parse().ok()?;
    let factor: u64 = match parts.next()? {
        "B" | "Bytes" => 1,
        "KiB" => 1 << 10,
        "MiB" => 1 << 20,
        "GiB" => 1 << 30,
        "TiB" => 1 << 40,
        _ => return None,
    };
    let bytes = number * factor as f64;
    (parts.next().is_none() && (1.0..(1u64 << 53) as f64).contains(&bytes))
        .then_some(bytes.round() as u64)
}

fn episode_or_extra(release: &str) -> bool {
    let numbered = |s: &str| !s.is_empty() && s.len() <= 3 && s.bytes().all(|b| b.is_ascii_digit());
    let lower = release.to_lowercase();
    if ["live on stage", "舞台剧", "舞台劇", "预告", "予告", "花絮"]
        .iter()
        .any(|term| lower.contains(term))
    {
        return true;
    }
    if lower
        .split(|c: char| !c.is_alphanumeric() && c != '-' && c != '~')
        .any(|word| {
            word.split_once(['-', '~'])
                .is_some_and(|(a, b)| numbered(a) && numbered(b))
        })
    {
        return true;
    }
    lower.split(|c: char| !c.is_alphanumeric()).any(|word| {
        matches!(
            word,
            "season"
                | "episode"
                | "episodes"
                | "batch"
                | "collection"
                | "ncop"
                | "nced"
                | "trailer"
                | "teaser"
                | "sample"
                | "dvdiso"
                | "bdiso"
                | "iso"
                | "soundtrack"
        ) || ["episode", "ep", "s", "e"]
            .iter()
            .any(|key| word.strip_prefix(key).is_some_and(numbered))
            || word
                .strip_prefix('s')
                .and_then(|p| p.split_once('e'))
                .is_some_and(|(s, e)| numbered(s) && numbered(e))
    })
}

fn movie_match(release: &str, names: &[&str], year: i32) -> Option<bool> {
    if episode_or_extra(release) {
        return None;
    }
    // A leading [subgroup] is common on Nyaa. Compare the original as well
    // because some uploaders bracket the film title itself.
    release_match(release, names, year, None).or_else(|| {
        let (group, rest) = release.strip_prefix('[')?.split_once(']')?;
        if group.is_empty() || group.len() > 100 {
            return None;
        }
        release_match(rest.trim(), names, year, None)
    })
}

fn parse_item(item: Node<'_, '_>, names: &[&str], year: i32) -> Option<Candidate> {
    if !matches!(
        tag(item, "categoryId", Some(NS))?,
        "1_2" | "1_3" | "1_4" | "4_1" | "4_3" | "4_4"
    ) {
        return None;
    }
    let title = tag(item, "title", None)?;
    if title.len() > 512 || title.chars().any(char::is_control) {
        return None;
    }
    let year_matches = movie_match(title, names, year)?;
    let source = Url::parse(tag(item, "guid", None)?).ok()?;
    if !public_page(&source) {
        return None;
    }
    let id = source.path().strip_prefix("/view/")?;
    let torrent = tag(item, "link", None)?;
    if torrent != format!("{ORIGIN}/download/{id}.torrent") {
        return None;
    }
    let hash = tag(item, "infoHash", Some(NS))?;
    if hash.len() != 40 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut uri = Url::parse("magnet:?").ok()?;
    uri.query_pairs_mut()
        .append_pair("xt", &format!("urn:btih:{hash}"))
        .append_pair("dn", title)
        .append_pair("xs", torrent);
    let (_, _, uri) = parse_magnet(uri.as_str()).ok()?;
    let reason = if year_matches {
        format!("Nyaa 发行名与影片及年份 {year} 相符。")
    } else {
        "Nyaa 发行名与片名相符，缺少上映年份，请核对版本。".into()
    };
    Some(Candidate {
        title: title.into(),
        uri,
        source: source.into(),
        reason,
        license_url: String::new(),
        quality: Quality::new(
            Quality::resolution_in(title),
            tag(item, "size", Some(NS)).and_then(size_bytes),
            tag(item, "seeders", Some(NS)).and_then(|v| v.parse().ok()),
        ),
    })
}

fn parse_feed(bytes: &[u8], names: &[&str], year: i32) -> Result<Vec<Candidate>, String> {
    let xml = std::str::from_utf8(bytes).map_err(|_| "Nyaa 的 RSS 编码无效。")?;
    let doc = roxmltree::Document::parse(xml).map_err(|_| "Nyaa 未返回有效的 RSS。")?;
    let rss = doc.root_element();
    let channel = rss
        .children()
        .find(|n| n.has_tag_name("channel"))
        .filter(|_| rss.has_tag_name("rss"))
        .ok_or("Nyaa 返回的数据不是影片索引。")?;
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for item in channel
        .children()
        .filter(|n| n.has_tag_name("item"))
        .take(75)
    {
        if let Some(candidate) = parse_item(item, names, year) {
            let hash = tag(item, "infoHash", Some(NS))
                .unwrap_or_default()
                .to_ascii_lowercase();
            if seen.insert(hash) {
                found.push(candidate);
            }
        }
    }
    Ok(found)
}

async fn fetch(client: &Client, term: &str) -> Result<Vec<u8>, String> {
    let retry = *RETRY_AT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(wait) = retry.and_then(|t| t.checked_duration_since(Instant::now())) {
        return Err(format!("Nyaa 限流，约 {} 秒后可重试。", wait.as_secs() + 1));
    }
    let mut url = Url::parse(ORIGIN).expect("static Nyaa origin");
    url.query_pairs_mut()
        .append_pair("page", "rss")
        .append_pair("q", term);
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "无法连接 Nyaa。")?;
    if let Some(delay) = backoff(
        response.status().as_u16(),
        response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|s| s.to_str().ok()),
        SystemTime::now(),
    ) {
        let until = Instant::now() + delay;
        let mut gate = RETRY_AT.lock().unwrap_or_else(|e| e.into_inner());
        *gate = Some(gate.map_or(until, |old| old.max(until)));
        return Err(format!("Nyaa 限流，约 {} 秒后可重试。", delay.as_secs()));
    }
    if !response.status().is_success() {
        return Err(format!("Nyaa 返回 HTTP {}。", response.status().as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|n| n > MAX_BYTES as u64)
    {
        return Err("Nyaa 响应超过大小限制。".into());
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(part) = stream.next().await {
        let part = part.map_err(|_| "Nyaa 连接中断。")?;
        if part.len() > MAX_BYTES - bytes.len() {
            return Err("Nyaa 响应超过大小限制。".into());
        }
        bytes.extend_from_slice(&part);
    }
    Ok(bytes)
}

pub(super) fn search(
    names: &[&str],
    year: i32,
) -> impl Future<Output = Result<Vec<Candidate>, String>> + Send + 'static {
    let terms: Vec<String> = names.iter().copied().take(3).map(str::to_owned).collect();
    async move {
        static CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();
        let client = CLIENT
            .get_or_init(|| {
                http_client_builder()
                    .user_agent("SmartSoundDLNA movie catalog")
                    .connect_timeout(Duration::from_secs(12))
                    .timeout(Duration::from_secs(18))
                    .redirect(Policy::none())
                    .build()
                    .map_err(|_| "无法初始化 Nyaa 检索。".into())
            })
            .as_ref()
            .map_err(Clone::clone)?;
        let names: Vec<_> = terms.iter().map(String::as_str).collect();
        for term in &terms {
            let found = parse_feed(&fetch(client, term).await?, &names, year)?;
            if !found.is_empty() {
                return Ok(found);
            }
        }
        Ok(vec![])
    }
}

#[cfg(test)]
mod tests;
