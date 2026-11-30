//! Publisher-provided transfer hints retained during magnet normalization.
use url::Url;

fn publisher_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.as_str().len() <= 1536
}

fn uuid(text: &str) -> bool {
    uuid::Uuid::parse_str(text).is_ok_and(|id| id.to_string() == text)
}

fn peertube_asset(stem: &str) -> bool {
    stem.rsplit_once('-').is_some_and(|(id, resolution)| {
        uuid(id)
            && resolution.parse::<u16>().is_ok_and(|n| n > 0)
            && resolution.bytes().all(|c| c.is_ascii_digit())
    })
}

fn peer_host(url: &Url) -> bool {
    matches!(url.host_str(), Some("fedi.video" | "video.omniatv.com"))
}

pub(crate) fn trusted_torrent_source(url: &Url) -> bool {
    if !publisher_url(url) {
        return false;
    }
    let Some(path) = url.path_segments() else {
        return false;
    };
    let parts: Vec<_> = path.collect();
    match (url.host_str(), parts.as_slice()) {
        (Some("archive.org"), ["download", id, name]) => {
            !id.is_empty() && !id.starts_with('.') && id.len() <= 128
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                && name.ends_with(".torrent") && !name.starts_with('.')
                // Named releases may contain an encoded space, never a path separator.
                && name.replace("%20"," ").bytes().all(|b| b.is_ascii_alphanumeric() || b" ._()-".contains(&b))
        }
        (Some("nyaa.si"), ["download", file]) => file.strip_suffix(".torrent").is_some_and(|id| {
            !id.starts_with('0')
                && id.parse::<u64>().is_ok_and(|n| n > 0)
                && id.bytes().all(|b| b.is_ascii_digit())
        }),
        (_, ["lazy-static", "torrents", file]) if peer_host(url) => file
            .strip_suffix(".torrent")
            .is_some_and(|stem| peertube_asset(stem.strip_suffix("-hls").unwrap_or(stem))),
        _ => false,
    }
}

pub(crate) fn trusted_web_seed(url: &Url) -> bool {
    if !publisher_url(url) || !peer_host(url) {
        return false;
    }
    let Some(path) = url.path_segments() else {
        return false;
    };
    let parts: Vec<_> = path.collect();
    match parts.as_slice() {
        ["static", "web-videos", file] => file.strip_suffix(".mp4").is_some_and(peertube_asset),
        ["static", "streaming-playlists", "hls", id, file] => {
            uuid(id)
                && file
                    .strip_suffix("-fragmented.mp4")
                    .is_some_and(peertube_asset)
        }
        _ => false,
    }
}

#[derive(Default)]
pub(crate) struct Hints {
    pub metadata: Option<Url>,
    pub video: Option<Url>,
}

impl Hints {
    pub fn read(url: &Url) -> Self {
        let mut hints = Self::default();
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "xs" if hints.metadata.is_none() => {
                    hints.metadata = Url::parse(&value).ok().filter(trusted_torrent_source)
                }
                "ws" if hints.video.is_none() => {
                    hints.video = Url::parse(&value).ok().filter(trusted_web_seed)
                }
                _ => {}
            }
        }
        hints
    }

    pub fn pairs(&self) -> impl Iterator<Item = (&'static str, &str)> {
        self.metadata
            .iter()
            .map(|u| ("xs", u.as_str()))
            .chain(self.video.iter().map(|u| ("ws", u.as_str())))
    }
}
