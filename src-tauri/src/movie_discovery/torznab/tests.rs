use super::*;

const HASH: &str = "85894ae02b09585f6fc2db8d162dc6bd6192a2b1";
const MOVIE: &str = "Sita Sings the Blues";
const PAGE: &str =
    "https://www.torlock.com/torrent/66393533/sita-sings-the-blues-2008-720p-bluray-yts.html";

fn feed(items: &str) -> String {
    format!(
        r#"<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>{items}</channel></rss>"#
    )
}
fn release(title: &str, attrs: &str) -> String {
    format!("<item><title>{title}</title><comments>{PAGE}</comments>{attrs}</item>")
}

#[test]
fn authentic_feed_shapes_merge_by_hash_and_keep_release_year() {
    let old = release(
        "Sita Sings the Blues 2008 720p bluray YTS",
        &format!(
            r#"<torznab:attr name="infohash" value="{HASH}"/><link>magnet:?xt=urn:btih:{HASH}&amp;tr=https%3A%2F%2Flow.example%2Fannounce</link><torznab:attr name="seeders" value="4"/>"#
        ),
    );
    let current = release(
        "Sita Sings The Blues (2008) [720p] [BluRay] [YTS]",
        &format!(
            r#"<enclosure url="magnet:?xt=urn:btih:{HASH}&amp;dn=Sita"/><torznab:attr name="seeders" value="8"/>"#
        ),
    );
    let wrong = release(
        "Sita Sings the Blues (2010)",
        &format!("<link>magnet:?xt=urn:btih:{HASH}</link>"),
    );
    let found = parse_feed(
        feed(&(old + &current + &wrong)).as_bytes(),
        &Index::public_torlock(),
        &[MOVIE],
        2008,
    )
    .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].source, PAGE);
    assert_eq!(found[0].quality.seeders, Some(8));
    assert_eq!(found[0].quality.resolution, Some(720));
    assert!(found[0].uri.contains("low.example"));
    assert!(found[0].quality.seeders_checked_at.is_some());
    assert_eq!(
        super::super::Quality::resolution_in("4K restoration [1080p]"),
        Some(1080)
    );
    assert_eq!(super::super::Quality::resolution_in("reel1080p HD"), None);
    assert!(found[0].license_url.is_empty());
    assert_eq!(parse_magnet(&found[0].uri).unwrap().0, HASH);
}

#[test]
fn generic_name_rejects_sequels_and_trailers() {
    for bad in [
        "Sita Sings the Blues 2 2008",
        "Sita Sings the Blues (2008) Trailer",
        "Making of Sita Sings the Blues 2008",
    ] {
        assert!(release_match(bad, &[MOVIE], 2008, None).is_none());
    }
    assert_eq!(
        release_match("1917.2019.1080p", &["1917"], 2019, None),
        Some(true)
    );
    assert_eq!(
        release_match("The Matrix 1080p", &["The Matrix"], 1999, None),
        Some(false)
    );
}

#[test]
fn private_index_never_returns_its_api_download_link_as_a_magnet_or_source() {
    let secret = "test-key";
    let index = Index::custom(
        endpoint_url("http://localhost:9696/1/").unwrap(),
        Some(secret.into()),
    );
    let signed = release(
        MOVIE,
        "<link>http://localhost:9696/download?apikey=test-key</link>",
    );
    let xml = feed(&signed);
    assert!(parse_feed(xml.as_bytes(), &index, &[MOVIE], 2008)
        .unwrap()
        .is_empty());
    let with_hash = release(
        MOVIE,
        &format!("<torznab:attr name=\"infohash\" value=\"{HASH}\"/>"),
    );
    let found = parse_feed(feed(&with_hash).as_bytes(), &index, &[MOVIE], 2008).unwrap();
    assert!(found[0].source.starts_with("自定义 Torznab"));
    assert!(!serde_json::to_string(&found).unwrap().contains(secret));
    assert!(parse_feed(b"<error code='100'/>", &index, &[MOVIE], 2008).is_err());
    assert!(parse_feed(b"<html>login</html>", &index, &[MOVIE], 2008).is_err());
}

#[test]
fn supports_lan_and_key_free_canonical_endpoints() {
    assert_eq!(
        endpoint_url("http://localhost:9696/1/").unwrap().path(),
        "/1/api"
    );
    assert_eq!(
        endpoint_url("http://192.168.0.12:9117/api/v2.0/indexers/all/results/torznab/")
            .unwrap()
            .path(),
        "/api/v2.0/indexers/all/results/torznab/api"
    );
    assert!(endpoint_url("http://public.example/api").is_err());
    assert!(endpoint_url("https://example.org/api?apikey=hidden").is_err());
    assert!(endpoint_url("https://user:pw@example.org/api").is_err());
    assert!(public_page(&Url::parse(PAGE).unwrap()));
    assert!(!public_page(
        &Url::parse(&format!("{PAGE}?apikey=hidden")).unwrap()
    ));
}

#[test]
fn index_without_key_survives_restart_and_can_be_disabled() {
    let tmp = tempfile::tempdir().unwrap();
    let store = SettingsStore::new(tmp.path());
    assert!(store.load().unwrap().is_none());
    store.save("http://localhost:9696/2", None).unwrap();
    let reopened = SettingsStore::new(tmp.path());
    assert_eq!(
        reopened.view().unwrap().endpoint,
        "http://localhost:9696/2/api"
    );
    assert!(reopened.load().unwrap().is_some());
    reopened.save("", None).unwrap();
    assert!(store.load().unwrap().is_none());
}

#[tokio::test]
async fn custom_jackett_query_retries_with_alternative_name_and_keeps_keys_out_of_results() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = listener.local_addr().unwrap();
    let index = Index::custom(
        endpoint_url(&format!("http://{local}/1/")).unwrap(),
        Some("private-key".into()),
    );
    let server = tokio::spawn(async move {
        for name in ["译名", MOVIE] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0_u8; 8192];
            let n = socket.read(&mut buf).await.unwrap();
            let line = std::str::from_utf8(&buf[..n])
                .unwrap()
                .lines()
                .next()
                .unwrap();
            let url = Url::parse(&format!(
                "http://localhost{}",
                line.split_whitespace().nth(1).unwrap()
            ))
            .unwrap();
            let params = url
                .query_pairs()
                .collect::<std::collections::HashMap<_, _>>();
            assert_eq!(url.path(), "/1/api");
            assert_eq!(params["apikey"], "private-key");
            assert_eq!(params["cat"], "2000");
            assert_eq!(params["t"], "search");
            assert_eq!(params["q"], name);
            let xml = if name == MOVIE {
                feed(&release(
                    MOVIE,
                    &format!(r#"<torznab:attr name="infohash" value="{HASH}"/>"#),
                ))
            } else {
                feed("")
            };
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                xml.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let found = search(&index, &["译名", MOVIE], 2008).await.unwrap();
    server.await.unwrap();
    assert_eq!(found.len(), 1);
    assert!(!serde_json::to_string(&found)
        .unwrap()
        .contains("private-key"));
}

#[test]
fn desktop_search_future_is_send_with_locally_borrowed_aliases() {
    fn require_send<F: std::future::Future + Send + 'static>(_: F) {}
    let future = {
        let title = MOVIE.to_string();
        let index = Index::public_torlock();
        search(&index, &[title.as_str(), "蓝调之歌"], 2008)
    };
    require_send(future);
}
