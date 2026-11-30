use super::{aliases, nyaa, peertube, search_archive, torznab, Candidate};
use crate::{magnet::parse_magnet, movie_library::Movie};
use serde::Serialize;
use std::{collections::HashSet, future::Future, time::Duration};

#[derive(Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    Found,
    Empty,
    Unavailable,
}

#[derive(Serialize)]
pub(crate) struct SourceResult {
    pub name: &'static str,
    pub status: Status,
    pub count: usize,
    pub message: String,
}

#[derive(Serialize, Default)]
pub(crate) struct SearchReport {
    pub candidates: Vec<Candidate>,
    pub sources: Vec<SourceResult>,
}

impl SearchReport {
    fn include(&mut self, name: &'static str, outcome: Result<Vec<Candidate>, String>) {
        let mut seen = HashSet::new();
        let (status, message) = match outcome {
            Ok(items) => {
                for mut item in items {
                    if let Ok((hash, _, uri)) = parse_magnet(&item.uri) {
                        if seen.insert(hash) {
                            item.uri = uri;
                            self.candidates.push(item);
                        }
                    }
                }
                (
                    if seen.is_empty() {
                        Status::Empty
                    } else {
                        Status::Found
                    },
                    String::new(),
                )
            }
            Err(message) => (Status::Unavailable, message),
        };
        self.sources.push(SourceResult {
            name,
            status,
            count: seen.len(),
            message,
        });
    }

    pub(crate) fn batch_result(self) -> Result<Vec<Candidate>, String> {
        if self.candidates.is_empty() {
            let failures: Vec<_> = self
                .sources
                .iter()
                .filter(|s| s.status == Status::Unavailable)
                .map(|s| format!("{}：{}", s.name, s.message))
                .collect();
            if !failures.is_empty() {
                return Err(failures.join("；"));
            }
        }
        Ok(self.candidates)
    }
}

async fn bounded(
    future: impl Future<Output = Result<Vec<Candidate>, String>>,
) -> Result<Vec<Candidate>, String> {
    tokio::time::timeout(Duration::from_secs(27), future)
        .await
        .map_err(|_| "请求超时，请稍后重试。".to_string())?
}

pub(crate) async fn search(
    movie: &Movie,
    custom: Result<Option<torznab::Index>, String>,
) -> Result<SearchReport, String> {
    let mut names = Vec::new();
    for name in [
        aliases::english(&movie.id).unwrap_or_default(),
        movie.original.trim(),
        movie.title.trim(),
    ] {
        if !name.is_empty()
            && name.len() <= 512
            && !name.chars().any(char::is_control)
            && !names.contains(&name)
        {
            names.push(name);
        }
    }
    if names.is_empty() {
        return Err("没有可检索的有效片名。".into());
    }
    let year = movie.year;
    let rarbg = torznab::Index::public_rarbg();
    let torlock = torznab::Index::public_torlock();
    let (archive, peer, rarbg, torlock, nyaa, custom) = tokio::join!(
        search_archive(&names, year),
        bounded(peertube::search(&names, year)),
        bounded(torznab::search(&rarbg, &names, year)),
        bounded(torznab::search(&torlock, &names, year)),
        bounded(nyaa::search(&names, year)),
        async {
            match custom {
                Ok(Some(index)) => Some(bounded(torznab::search(&index, &names, year)).await),
                Ok(None) => None,
                Err(err) => Some(Err(err)),
            }
        },
    );
    let mut report = SearchReport::default();
    report.include("Internet Archive", archive);
    report.include("PeerTube · Sepia Search", peer);
    report.include("TheRARBG", rarbg);
    report.include("TorLock", torlock);
    report.include("Nyaa", nyaa);
    if let Some(custom) = custom {
        report.include("自定义 Torznab", custom);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_search_future_is_send() {
        fn require_send<T: Send>(_: T) {}
        let movie = Movie {
            id: "1291546".into(),
            title: "霸王别姬".into(),
            original: String::new(),
            year: 1993,
            rating_tenths: 96,
            observed: "2026-11-30".into(),
            kind: "movie".into(),
            resource_count: 0,
            rating_evidence: None,
        };
        require_send(search(&movie, Ok(None)));
    }

    #[test]
    fn partial_failure_is_visible_and_cannot_turn_an_empty_batch_into_a_success() {
        let mut report = SearchReport::default();
        report.include("archive", Ok(vec![]));
        report.include("index", Err("限流".into()));
        assert!(report.sources[0].status == Status::Empty);
        assert!(report.sources[1].status == Status::Unavailable);
        assert!(report.batch_result().unwrap_err().contains("限流"));
    }
}
