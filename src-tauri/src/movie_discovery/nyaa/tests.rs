use super::*;

const HASH: &str = "a238bc718906df981f4d48072d1484e145f511dc";
const PAGE: &str = "https://nyaa.si/view/1462310";
const TORRENT: &str = "https://nyaa.si/download/1462310.torrent";

fn feed(title: &str) -> String {
    format!(
        r#"<rss xmlns:n="{NS}"><channel><item>
        <title>{title}</title><link>{TORRENT}</link><guid>{PAGE}</guid>
        <n:seeders>0</n:seeders><n:infoHash>{HASH}</n:infoHash><n:categoryId>1_2</n:categoryId>
        <n:size>34.5 GiB</n:size></item></channel></rss>"#
    )
}

#[test]
fn recognizes_movie_and_preserves_reported_zero_and_exact_torrent_source() {
    let xml = feed("[group] Spirited.Away.2001.BluRay.1080p.DTS-HD.MA.6.1.AVC.REMUX");
    let rows = parse_feed(xml.as_bytes(), &["Spirited Away", "千与千寻"], 2001).unwrap();
    let row = rows.first().unwrap();
    assert_eq!(row.source, PAGE);
    assert!(row.license_url.is_empty());
    assert_eq!(row.quality.resolution, Some(1080));
    assert_eq!(row.quality.seeders, Some(0));
    assert_eq!(row.quality.size_bytes, Some((34 << 30) + (1 << 29)));
    let magnet = Url::parse(&row.uri).unwrap();
    assert!(magnet.query_pairs().any(|(k, v)| k == "xs" && v == TORRENT));
    assert!(magnet
        .query_pairs()
        .any(|(k, v)| k == "xt" && v.ends_with(HASH)));
    let unknown = parse_feed(
        xml.replace("<n:seeders>0</n:seeders>", "").as_bytes(),
        &["Spirited Away"],
        2001,
    )
    .unwrap();
    assert!(unknown[0].quality.seeders.is_none());
}

#[test]
fn excludes_promos_episodes_wrong_year_and_misattributed_links() {
    for title in [
        "Spirited Away 2002 1080p",
        "Spirited Away II 2001 1080p",
        "Spirited Away 2001 S01E03-Group 1080p",
        "Spirited Away 2001 01-12 1080p",
        "Spirited Away 2001 Theatrical Trailer",
        "Spirited Away 2001 Live on Stage 1080p",
    ] {
        assert!(
            parse_feed(feed(title).as_bytes(), &["Spirited Away"], 2001)
                .unwrap()
                .is_empty(),
            "{title}"
        );
    }
    let good = feed("Spirited Away (2001) 1080p");
    for bad in [
        good.replace("1_2", "4_2"),
        good.replace("1_2", "2_1"),
        good.replace(TORRENT, "https://nyaa.si/download/2.torrent"),
        good.replace(TORRENT, "https://example.org/download/1462310.torrent"),
        good.replace(PAGE, "https://nyaa.si/view/1462310?redirect=other"),
        good.replace(NS, "https://nyaa.example/xmlns/nyaa"),
        good.replace(HASH, "invalid"),
    ] {
        assert!(parse_feed(bad.as_bytes(), &["Spirited Away"], 2001)
            .unwrap()
            .is_empty());
    }
    assert!(parse_feed(b"<html/>", &["Spirited Away"], 2001).is_err());
}

#[test]
fn keeps_reviewable_yearless_matches_and_compiles_for_desktop_background() {
    let yearless = feed("Spirited Away [1080p BluRay]");
    assert!(
        parse_feed(yearless.as_bytes(), &["Spirited Away"], 2001).unwrap()[0]
            .reason
            .contains("缺少上映年份")
    );
    fn send_static<T: Send + 'static>(_: T) {}
    let title = String::from("Spirited Away");
    send_static(search(&[&title], 2001));
}
