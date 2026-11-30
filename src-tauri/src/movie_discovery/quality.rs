//! Display information from release metadata and dated index observations.
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct Quality {
    pub resolution: Option<u32>,
    pub size_bytes: Option<u64>,
    pub seeders: Option<u32>,
    pub seeders_checked_at: Option<i64>,
}

impl Quality {
    pub(crate) fn new(
        resolution: Option<u32>,
        size_bytes: Option<u64>,
        seeders: Option<u32>,
    ) -> Self {
        Self {
            resolution: resolution.filter(|v| (120..=8640).contains(v)),
            size_bytes: size_bytes.filter(|n| *n > 0 && i64::try_from(*n).is_ok()),
            seeders,
            seeders_checked_at: seeders.map(|_| Self::now()),
        }
    }

    pub(crate) fn now() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64
    }

    pub(super) fn resolution_in(title: &str) -> Option<u32> {
        let mut marketing_label = None;
        for token in title.split(|c: char| !c.is_alphanumeric()) {
            match token.to_ascii_lowercase().as_str() {
                "4k" => marketing_label = Some(2160),
                "8k" => marketing_label = Some(4320),
                "4320p" => return Some(4320),
                "2160p" => return Some(2160),
                "1440p" => return Some(1440),
                "1080p" => return Some(1080),
                "720p" => return Some(720),
                "576p" => return Some(576),
                "480p" => return Some(480),
                "360p" => return Some(360),
                "240p" => return Some(240),
                _ => (),
            }
        }
        marketing_label
    }

    // Multiple indexers often report the same swarm. Never add their peer counts.
    pub(crate) fn combine_observations(&mut self, other: &Self) {
        self.resolution = self.resolution.or(other.resolution);
        self.size_bytes = self.size_bytes.or(other.size_bytes);
        if (other.seeders, other.seeders_checked_at) > (self.seeders, self.seeders_checked_at) {
            self.seeders = other.seeders;
            self.seeders_checked_at = other.seeders_checked_at;
        }
    }

    pub(crate) fn apply_observation(&mut self, observed: &Self) {
        self.resolution = observed.resolution.or(self.resolution);
        self.size_bytes = observed.size_bytes.or(self.size_bytes);
        if observed.seeders.is_some() && observed.seeders_checked_at >= self.seeders_checked_at {
            self.seeders = observed.seeders;
            self.seeders_checked_at = observed.seeders_checked_at;
        }
    }

    pub(crate) fn rank(&self, now: i64) -> (u8, u32, u32) {
        let fresh = self
            .seeders_checked_at
            .is_some_and(|at| (now - 86_400..=now).contains(&at));
        let seeders = self.seeders.filter(|_| fresh);
        let tier = match seeders {
            Some(0) => 0,
            None => 1,
            Some(_) => 2,
        };
        (
            tier,
            seeders.unwrap_or_default(),
            self.resolution.unwrap_or_default(),
        )
    }
}
