//! Search aliases linked by Douban film ID, from Wikidata labels and archived Douban entries.
//! Every row identifies its source. Aliases only expand search terms.
use std::{collections::HashMap, sync::OnceLock};

const TITLES: &str = include_str!("../../data/movie-title-aliases.tsv");

pub(super) fn english(douban_id: &str) -> Option<&'static str> {
    static INDEX: OnceLock<HashMap<&str, &str>> = OnceLock::new();
    let index = INDEX.get_or_init(|| {
        TITLES
            .lines()
            .filter(|line| !line.starts_with('#'))
            .filter_map(|line| {
                let (id, source_and_title) = line.split_once('\t')?;
                let (_, title) = source_and_title.split_once('\t')?;
                Some((id, title))
            })
            .collect()
    });
    index.get(douban_id).copied()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn titles_are_keyed_by_exact_douban_id() {
        assert_eq!(english("1291546"), Some("Farewell My Concubine"));
        assert_eq!(english("1291561"), Some("Spirited Away"));
        assert_eq!(english("26236632"), Some("Thirty Two"));
        assert_eq!(english("Farewell My Concubine"), None);
        assert_eq!(english("12915460"), None);
    }

    #[test]
    fn every_bundled_title_is_traceable_and_unique() {
        let mut seen = HashSet::new();
        for line in TITLES.lines().filter(|l| !l.starts_with('#')) {
            let fields: Vec<_> = line.split('\t').collect();
            assert_eq!(fields.len(), 3);
            assert!(fields[0].parse::<u64>().is_ok() && seen.insert(fields[0]));
            let evidence = fields[1];
            let entity = evidence
                .strip_prefix('Q')
                .is_some_and(|id| id.parse::<u64>().is_ok());
            let archived = evidence.split_once('/').is_some_and(|(genre, file)| {
                genre.bytes().all(|c| c.is_ascii_lowercase())
                    && file.starts_with(&format!("{}_", fields[0]))
                    && file.ends_with(".html")
            });
            assert!(entity || archived, "Missing evidence for {}", fields[0]);
            assert!(!fields[2].is_empty() && fields[2].len() <= 512);
            assert!(!fields[2].chars().any(char::is_control));
            assert_eq!(english(fields[0]), Some(fields[2]));
        }
    }
}
