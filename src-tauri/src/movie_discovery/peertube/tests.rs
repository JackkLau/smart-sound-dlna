use super::*;
use serde_json::json;

const NAME: &str = "The Internet's Own Boy: The Story of Aaron Swartz";
const ID: &str = "41d34f4b-b763-42e7-be1c-064cc3be8c5e";
const HASH: &str = "c6b9d9d8777c72c75dbe6cbe99454fc2c93d6786";

fn video() -> Value {
    // Subset of video.omniatv.com's published /api/v1/videos/{ID} response.
    json!({
        "uuid":ID, "name":NAME, "url":format!("https://video.omniatv.com/videos/watch/{ID}"),
        "originallyPublishedAt":"2014-06-27T16:20:31.000Z", "isLive":false,
        "licence":{"id":5,"label":"CC BY-NC-SA 4.0"}, "privacy":{"id":1},
        "downloadEnabled":true, "files":[], "streamingPlaylists":[{"files":[{
            "hasAudio":true, "hasVideo":true, "resolution":{"id":720}, "size":1_000_000,
            "fileUrl":format!("https://video.omniatv.com/static/streaming-playlists/hls/{ID}/b967f172-e5f1-437e-a49d-136e60d2be44-720-fragmented.mp4"),
            "magnetUri":format!("magnet:?xt=urn:btih:{HASH}&tr=https%3A%2F%2Fvideo.omniatv.com%2Ftracker%2Fannounce&tr=wss%3A%2F%2Fvideo.omniatv.com%2Ftracker%2Fsocket")
        }]}]
    })
}

#[test]
fn uses_licensed_publisher_files_including_hls_and_preserves_btih() {
    let mut doc = video();
    let page = watch_page(&doc, &[NAME], 2014).unwrap();
    let found = versions(&doc, &page, &[NAME], 2014);
    assert_eq!(found.len(), 1);
    let release = &found[0];
    assert_eq!(parse_magnet(&release.uri).unwrap().0, HASH);
    assert_eq!(release.quality.resolution, Some(720));
    assert!(!release.uri.contains("wss"));
    assert_eq!(release.source, page.as_str());
    assert!(is_evidence_page(&Url::parse(&release.license_url).unwrap()));
    assert!(release.reason.contains("CC BY-NC-SA"));
    doc["files"] = doc["streamingPlaylists"][0]["files"].clone();
    assert_eq!(versions(&doc, &page, &[NAME], 2014).len(), 1);
    doc["streamingPlaylists"] = json!([]);
    assert_eq!(versions(&doc, &page, &[NAME], 2014).len(), 1);
    doc["files"][0]["hasAudio"] = false.into();
    assert!(versions(&doc, &page, &[NAME], 2014).is_empty());
}

#[test]
fn supplies_only_exact_same_file_and_instance_delivery_hints() {
    let mut doc = video();
    let page = watch_page(&doc, &[NAME], 2014).unwrap();
    let file = &mut doc["streamingPlaylists"][0]["files"][0];
    let torrent = "https://video.omniatv.com/lazy-static/torrents/f655ccb3-1e53-4779-8b52-dbb911d0e59d-720-hls.torrent";
    let source = file["fileUrl"].as_str().unwrap().to_owned();
    let mut uri = Url::parse(file["magnetUri"].as_str().unwrap()).unwrap();
    uri.query_pairs_mut()
        .append_pair("xs", torrent)
        .append_pair("ws", &source);
    file["torrentUrl"] = torrent.into();
    file["magnetUri"] = uri.to_string().into();
    let hints = |file: &Value| {
        let uri = video_magnet(file, &page).unwrap();
        Url::parse(&uri)
            .unwrap()
            .query_pairs()
            .filter(|(k, _)| k == "xs" || k == "ws")
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        hints(file),
        vec![("xs".into(), torrent.into()), ("ws".into(), source)]
    );
    file["fileUrl"] = "https://other.test/film.mp4".into();
    assert_eq!(hints(file), vec![("xs".into(), torrent.into())]);
    file["torrentUrl"] = torrent.replace("video.omniatv.com", "fedi.video").into();
    assert!(hints(file).is_empty());
}

#[test]
fn rechecks_identity_licence_year_download_setting_and_media_at_publisher() {
    let original = video();
    let page = watch_page(&original, &[NAME], 2014).unwrap();
    for (path, value) in [
        ("/name", json!("The Internet's Own Boy trailer")),
        ("/originallyPublishedAt", json!("2015-01-01")),
        ("/licence/id", json!(9)),
        ("/privacy/id", json!(3)),
        ("/downloadEnabled", json!(false)),
        ("/isLive", json!(true)),
        ("/uuid", json!("b967f172-e5f1-437e-a49d-136e60d2be44")),
        (
            "/streamingPlaylists/0/files/0/fileUrl",
            json!("https://example.org/thumbnail.jpg"),
        ),
        (
            "/streamingPlaylists/0/files/0/magnetUri",
            json!("https://example.org/video.torrent"),
        ),
    ] {
        let mut doc = original.clone();
        *doc.pointer_mut(path).unwrap() = value;
        assert!(versions(&doc, &page, &[NAME], 2014).is_empty(), "{path}");
    }
    let mut unknown = original;
    unknown["originallyPublishedAt"] = Value::Null;
    assert!(versions(&unknown, &page, &[NAME], 2014)[0]
        .reason
        .contains("需核对"));
}

#[test]
fn evidence_is_a_canonical_video_page_and_instance_dns_must_be_public() {
    for bad in [
        format!("http://example.org/videos/watch/{ID}"),
        format!("https://app.local/videos/watch/{ID}"),
        format!("https://127.0.0.1/videos/watch/{ID}"),
        format!("https://example.org/videos/watch/{ID}?extra=1"),
        format!("https://example.org:8080/api/v1/videos/{ID}"),
        format!("https://example.org/api/v1/videos/{ID}/ratings"),
    ] {
        assert!(!is_evidence_page(&Url::parse(&bad).unwrap()));
    }
    for ip in [
        "10.0.0.1",
        "169.254.169.254",
        "127.0.0.1",
        "::1",
        "fc00::1",
        "::ffff:192.168.1.1",
        "2001:db8::1",
    ] {
        assert!(!public_address(ip.parse().unwrap()));
    }
    for ip in ["8.8.8.8", "2606:4700:4700::1111"] {
        assert!(public_address(ip.parse().unwrap()));
    }
}

#[test]
fn search_future_can_run_in_a_desktop_background_task() {
    fn assert_task<T: Send + 'static>(_: T) {}
    let original = String::from(NAME);
    assert_task(async move {
        let names = [original.as_str()];
        search(&names, 2014).await
    });
}
