//! Retrieve a single-file torrent from its publisher and verify every BEP 3 piece.
use librqbit::{ByteBufOwned, ValidatedTorrentMetaV1Info};
use reqwest::{Client, StatusCode};
use ring::digest::{Context, SHA1_FOR_LEGACY_USE_ONLY};
use std::{path::Path, time::Duration};
use tokio::{io::AsyncWriteExt, time::Instant};
use tokio_util::sync::CancellationToken;
use url::Url;

const IDLE_TIMEOUT: Duration = Duration::from_secs(10);
const RATE_WINDOW: Duration = Duration::from_secs(15);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Outcome {
    Complete,
    /// Complete verified pieces committed to the private staging area for swarm resumption.
    Resume(u64),
}

pub(super) async fn try_download(
    url: &Url,
    info: &ValidatedTorrentMetaV1Info<ByteBufOwned>,
    output: &Path,
    cancel: &CancellationToken,
    report: impl Fn(u64),
) -> Result<Outcome, String> {
    if !crate::magnet::trusted_web_seed(url) {
        return Err("无法确认发布方文件地址。".into());
    }
    let client = crate::movie_discovery::http_client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(6))
        .read_timeout(IDLE_TIMEOUT)
        .build()
        .map_err(|_| "无法初始化发布站连接。")?;
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err("磁力下载已取消。".into()),
        result = receive(&client, url, info, output, report) => result,
    }
}

pub(super) async fn receive(
    client: &Client,
    url: &Url,
    info: &ValidatedTorrentMetaV1Info<ByteBufOwned>,
    output: &Path,
    report: impl Fn(u64),
) -> Result<Outcome, String> {
    let meta = info.info();
    let size = meta
        .length
        .filter(|n| *n > 0)
        .ok_or("发布站直连需要单文件种子。")?;
    let piece_length = u64::from(meta.piece_length);
    let hashes = meta.pieces.as_ref();
    if meta.private
        || meta.files.is_some()
        || piece_length == 0
        || size.div_ceil(piece_length).checked_mul(20) != Some(hashes.len() as u64)
    {
        return Err("发布站直连缺少可校验的分片信息。".into());
    }
    let mut response = tokio::time::timeout(
        IDLE_TIMEOUT,
        client
            .get(url.clone())
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .send(),
    )
    .await
    .map_err(|_| "发布站响应超时。")?
    .map_err(|_| "无法连接发布站。")?;
    if response.status() != StatusCode::OK || response.content_length().is_some_and(|n| n != size) {
        return Err("发布站返回的文件或大小与种子不符。".into());
    }

    let temp = tempfile::NamedTempFile::new_in(output.parent().ok_or("无效的下载位置。")?)
        .map_err(|_| "无法创建直连下载临时文件。")?;
    let (file, temp_path) = temp.into_parts();
    let mut file = tokio::io::BufWriter::with_capacity(128 * 1024, tokio::fs::File::from_std(file));
    let mut expected = hashes.as_chunks::<20>().0.iter();
    let mut hash = Context::new(&SHA1_FOR_LEGACY_USE_ONLY);
    let mut received = 0u64;
    let mut verified = 0u64;
    let mut window = (Instant::now(), 0u64);
    let result: Result<(), String> = async {
        while let Some(chunk) = response.chunk().await.map_err(|_| "发布站传输中断。")? {
            // A chunked origin may append unrelated bytes or never close. Only consume the
            // exact torrent length; the final piece authenticates all remaining bytes.
            let count = (size - received).min(chunk.len() as u64) as usize;
            let chunk = &chunk[..count];
            file.write_all(chunk)
                .await
                .map_err(|_| "直连下载写入失败。")?;
            let before = verified;
            let mut data = chunk;
            while !data.is_empty() {
                let left = piece_length - (received - verified);
                let count = left.min(data.len() as u64) as usize;
                hash.update(&data[..count]);
                received += count as u64;
                data = &data[count..];
                if received == size || received - verified == piece_length {
                    let done =
                        std::mem::replace(&mut hash, Context::new(&SHA1_FOR_LEGACY_USE_ONLY));
                    if expected.next().map(|v| v.as_slice()) != Some(done.finish().as_ref()) {
                        return Err("发布站数据未通过种子分片校验。".into());
                    }
                    verified = received;
                }
            }
            if verified > before {
                report(verified);
            }
            if verified == size {
                break;
            }
            let elapsed = window.0.elapsed();
            if elapsed >= RATE_WINDOW {
                // Yield to peers if the origin keeps the connection open but only trickles data.
                if (received - window.1) / elapsed.as_secs() < 16 * 1024 {
                    return Err("发布站传输缓慢，改用种子节点。".into());
                }
                window = (Instant::now(), received);
            }
        }
        if verified != size {
            return Err("发布站下载不完整。".into());
        }
        Ok(())
    }
    .await;
    let outcome = match result {
        Ok(()) => Outcome::Complete,
        Err(_) if verified > 0 => Outcome::Resume(verified),
        Err(error) => return Err(error),
    };
    file.flush().await.map_err(|_| "无法保存直连下载。")?;
    if let Outcome::Resume(prefix) = outcome {
        file.get_ref()
            .set_len(prefix)
            .await
            .map_err(|_| "无法保存已验证的分片。")?;
    }
    drop(file);
    temp_path
        .persist_noclobber(output)
        .map_err(|_| "无法保存直连影片文件。")?;
    Ok(outcome)
}

#[cfg(test)]
mod tests;
