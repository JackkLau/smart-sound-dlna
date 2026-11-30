use super::*;
use librqbit::CloneToOwned;
use ring::digest::digest;
use std::sync::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const PIECE: usize = 16384;

fn metainfo(bytes: &[u8]) -> ValidatedTorrentMetaV1Info<ByteBufOwned> {
    let pieces: Vec<u8> = bytes
        .chunks(PIECE)
        .flat_map(|piece| digest(&SHA1_FOR_LEGACY_USE_ONLY, piece).as_ref().to_vec())
        .collect();
    let mut torrent = format!(
        "d4:infod6:lengthi{}e4:name8:film.mp412:piece lengthi{}e6:pieces{}:",
        bytes.len(),
        PIECE,
        pieces.len()
    )
    .into_bytes();
    torrent.extend(pieces);
    torrent.extend(b"ee");
    librqbit::torrent_from_bytes(&torrent)
        .unwrap()
        .info
        .data
        .clone_to_owned(None)
        .validate()
        .unwrap()
}

// A local origin lets tests exercise the complete response body, including chunk and piece boundaries.
async fn origin(bytes: Vec<u8>) -> Url {
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = Url::parse(&format!("http://{}/video", socket.local_addr().unwrap())).unwrap();
    tokio::spawn(async move {
        let (mut connection, _) = socket.accept().await.unwrap();
        let mut request = [0; 1024];
        let _ = connection.read(&mut request).await;
        let _ = connection
            .write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            )
            .await;
        for chunk in bytes.chunks(10007) {
            let header = format!("{:x}\r\n", chunk.len());
            if connection.write_all(header.as_bytes()).await.is_err()
                || connection.write_all(chunk).await.is_err()
                || connection.write_all(b"\r\n").await.is_err()
            {
                return;
            }
        }
        let _ = connection.write_all(b"0\r\n\r\n").await;
    });
    url
}

#[tokio::test]
async fn cold_single_file_downloads_without_peers_and_checks_the_last_partial_piece() {
    let bytes: Vec<u8> = (0..PIECE * 3 + 57).map(|n| (n % 191) as u8).collect();
    let info = metainfo(&bytes);
    let url = origin(bytes.clone()).await;
    let temp = tempfile::tempdir().unwrap();
    let output = temp.path().join("film.mp4");
    let progress = Mutex::new(Vec::new());
    let outcome = receive(
        &Client::builder().no_proxy().build().unwrap(),
        &url,
        &info,
        &output,
        |n| progress.lock().unwrap().push(n),
    )
    .await
    .unwrap();
    assert_eq!(outcome, Outcome::Complete);
    assert_eq!(std::fs::read(&output).unwrap(), bytes);
    assert_eq!(
        progress.into_inner().unwrap().last(),
        Some(&(bytes.len() as u64))
    );
    assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
}

#[tokio::test]
async fn a_chunked_origin_cannot_append_bytes_or_make_a_complete_file_need_resumption() {
    let bytes = vec![17; PIECE + 21];
    let info = metainfo(&bytes);
    let body = [bytes.as_slice(), b"trailing content"].concat();
    let dir = tempfile::tempdir().unwrap();
    let output = dir.path().join("film.mp4");
    let client = Client::builder().no_proxy().build().unwrap();
    let outcome = receive(&client, &origin(body).await, &info, &output, |_| {})
        .await
        .unwrap();
    assert_eq!(outcome, Outcome::Complete);
    assert_eq!(std::fs::read(output).unwrap(), bytes);
}

#[tokio::test]
async fn interrupted_and_corrupt_transfers_only_retain_piece_verified_bytes() {
    let bytes = vec![12u8; PIECE * 2 + 333];
    let info = metainfo(&bytes);
    let mut corrupt = bytes.clone();
    corrupt[PIECE + 1] ^= 1;
    let temp = tempfile::tempdir().unwrap();
    let output = temp.path().join("film.mp4");
    let client = Client::builder().no_proxy().build().unwrap();
    for body in [corrupt, bytes[..PIECE + 17].to_vec()] {
        assert_eq!(
            receive(&client, &origin(body).await, &info, &output, |_| {})
                .await
                .unwrap(),
            Outcome::Resume(PIECE as u64)
        );
        assert_eq!(std::fs::read(&output).unwrap(), bytes[..PIECE]);
        std::fs::remove_file(&output).unwrap();
    }
    let mut invalid = bytes.clone();
    invalid[0] ^= 1;
    assert!(
        receive(&client, &origin(invalid).await, &info, &output, |_| {})
            .await
            .is_err()
    );
    assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
    std::fs::write(&output, b"existing").unwrap();
    assert!(
        receive(&client, &origin(bytes).await, &info, &output, |_| {})
            .await
            .is_err()
    );
    assert_eq!(std::fs::read(&output).unwrap(), b"existing");
}

#[tokio::test]
async fn dropping_a_transfer_mid_stream_cleans_partially_verified_output() {
    let bytes = vec![9u8; 2 * PIECE];
    let info = metainfo(&bytes);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = Url::parse(&format!("http://{}/video", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move {
        let (mut connection, _) = listener.accept().await.unwrap();
        let mut request = [0; 1024];
        assert!(connection.read(&mut request).await.unwrap() > 0);
        connection
            .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        connection.write_all(&bytes[..PIECE]).await.unwrap();
        std::future::pending::<()>().await;
    });
    let tmp = tempfile::tempdir().unwrap();
    let output = tmp.path().join("film.mp4");
    let client = Client::builder().no_proxy().build().unwrap();
    let cancel = CancellationToken::new();
    let result = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            result = receive(&client, &url, &info, &output, |n| {
                assert_eq!(n, PIECE as u64);
                cancel.cancel();
            }) => Some(result),
        }
    })
    .await
    .unwrap();
    assert!(result.is_none());
    assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);
    server.abort();
}
