import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { chromium, expect } from '@playwright/test';

async function checkMovieScroll(page, viewport) {
  await page.setViewportSize(viewport);
  const opener = page.getByRole('button', { name: '浏览电影资源库' });
  await opener.click();
  const modal = page.getByRole('dialog', { name: '电影资源库' });
  const list = modal.getByRole('list', { name: '影片列表' });
  const body = modal.locator('.dialog-body');
  const frame = () => modal.evaluate((el) => [el.offsetTop, el.offsetHeight, el.clientWidth]);
  const offset = () => body.evaluate((el) => el.scrollTop);
  const query = modal.getByRole('searchbox');
  await expect(list.getByRole('button')).toHaveCount(16);
  const expanded = await frame();
  const firstRows = await list
    .getByRole('button')
    .evaluateAll((buttons) =>
      buttons.slice(0, 2).map((button) => button.getBoundingClientRect().top),
    );
  if (viewport.width >= 700) expect(firstRows[0]).toBe(firstRows[1]);
  else expect(firstRows[1]).toBeGreaterThan(firstRows[0]);
  const management = modal.getByRole('button', { name: '片库管理' });
  await expect(management).toHaveAttribute('aria-expanded', 'false');
  const update = modal.getByRole('button', { name: '更新豆瓣片库' });
  await expect(update).toBeHidden();
  await management.click();
  await expect(update).toBeVisible();
  await modal.getByText('搜索来源设置', { exact: true }).click();
  const endpoint = modal.getByRole('textbox', { name: 'Torznab 地址' });
  const draft = 'https://example.test/torznab';
  await endpoint.fill(draft);
  await management.click();
  await expect(endpoint).toBeHidden();
  await management.click();
  await expect(endpoint).toHaveValue(draft);
  await management.click();
  await page.screenshot({ path: `test-results/react/video-catalog-${viewport.width}.png` });
  await query.fill('没有这部');
  await expect(list.getByRole('button')).toHaveCount(0);
  expect(await frame()).toEqual(expanded);
  await query.fill('');
  await expect(list.getByRole('button')).toHaveCount(16);
  const narrow = viewport.width < 700;
  const selected = list.getByRole('button', { name: narrow ? /影片 12/ : /影片 13/ });
  await selected.focus();
  await expect(selected).toBeFocused();
  const listPosition = await list.evaluate((el) => el.scrollTop);
  await page.keyboard.press('Enter');
  const detail = modal.getByRole('region', { name: '影片详情' });
  await expect(detail.getByRole('heading', { name: narrow ? /影片 12/ : /影片 13/ })).toBeFocused();
  if (narrow) await expect(list).toBeHidden();
  else await expect(selected).toBeInViewport();
  const search = modal.getByRole('button', { name: '联网找资源' });
  const candidates = modal.getByRole('region', { name: '候选版本' });
  const detailPane = modal.locator('.movie-catalog-content');
  const finishLookup = () =>
    page.evaluate(() => {
      window.finishMovieLookup();
      delete window.finishMovieLookup;
    });
  await search.click();
  await page.waitForFunction(() => typeof window.finishMovieLookup === 'function');
  const reading = await detailPane.evaluate((el) => el.scrollTop);
  await finishLookup();
  await expect(candidates.getByRole('listitem')).toHaveCount(24);
  expect(await frame()).toEqual(expanded);
  expect(await detailPane.evaluate((el) => el.scrollTop)).toBe(reading);

  await search.click();
  await page.waitForFunction(() => typeof window.finishMovieLookup === 'function');
  const readingDuringRefresh = await detailPane.evaluate((el) => {
    el.scrollTop = 250;
    return el.scrollTop;
  });
  expect(readingDuringRefresh).toBeGreaterThan(0);
  const visibleVersion = candidates.getByRole('listitem').first();
  const readingY = await visibleVersion.evaluate((el) => el.getBoundingClientRect().top);
  await expect(visibleVersion).toBeInViewport();
  await finishLookup();
  await expect(search).toBeEnabled();
  // The scroll offset may compensate when a report changes height above the user's reading position.
  const readingAfter = await visibleVersion.evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(readingAfter - readingY)).toBeLessThan(1);
  const quality = modal.getByRole('combobox', { name: '筛选版本画质' });
  await quality.selectOption('2160');
  await expect(candidates.getByRole('listitem')).toHaveCount(8);
  const chosen = candidates.getByRole('listitem').first();
  await expect(chosen).toContainText('2160p');
  await page.screenshot({ path: `test-results/react/video-versions-${viewport.width}.png` });
  const saveAndDownload = chosen.getByRole('button', { name: '收录并下载' });
  await saveAndDownload.focus();
  await page.keyboard.press('Enter');
  await expect(modal.getByText('版本已收录，已取消目录选择。')).toBeVisible();
  const saved = modal.getByRole('list', { name: '已收录版本' });
  await expect(saved.getByRole('listitem')).toHaveCount(1);
  await expect(candidates.getByRole('listitem')).toHaveCount(7);
  const transfers = await page.evaluate(() =>
    window.videoCalls
      .filter(({ command }) => ['movie_library_save', 'movie_library_start'].includes(command))
      .slice(-2),
  );
  expect(transfers.map(({ command }) => command)).toEqual([
    'movie_library_save',
    'movie_library_start',
  ]);
  expect(transfers[1].args).toEqual({ id: transfers[0].args.id, uri: transfers[0].args.uri });
  expect(await page.evaluate(() => window.magnetTask)).toBeNull();
  expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  if (narrow) {
    const back = modal.getByRole('button', { name: '返回片库列表' });
    await back.focus();
    await page.keyboard.press('Enter');
    await expect(selected).toBeFocused();
    expect(await list.evaluate((el) => el.scrollTop)).toBe(listPosition);
  }

  const wheel = async () => {
    await page.evaluate(() => {
      window.afterWheel = new Promise((resolve) => {
        window.addEventListener(
          'wheel',
          () => requestAnimationFrame(() => requestAnimationFrame(resolve)),
          { once: true },
        );
      });
    });
    await page.mouse.wheel(0, 180);
    await page.waitForFunction(() => window.afterWheel);
  };
  await body.evaluate((el) => {
    el.scrollTop = 0;
  });
  await list.scrollIntoViewIfNeeded();
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await list.hover();
  const atBoundary = await offset();
  await wheel();
  expect(await offset()).toBe(atBoundary);
  const background = await page.evaluate(() => scrollY);
  await page.mouse.move(2, 2);
  await wheel();
  expect(await page.evaluate(() => scrollY)).toBe(background);
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).not.toBe(
    'hidden',
  );
}

const server = createServer(async (request, response) => {
  const asset = new URL(request.url, 'http://localhost').pathname.slice(1) || 'index.html';
  if (asset === 'favicon.ico') return response.writeHead(204).end();
  if (!['index.html', 'app.js', 'app.css'].includes(asset)) return response.writeHead(404).end();
  try {
    let body = await readFile(resolve('dist/desktop', asset));
    const nonce = randomBytes(24).toString('base64');
    if (asset === 'index.html') {
      body = Buffer.from(
        body
          .toString()
          .replace('<style id="ui-style-nonce">', `<style id="ui-style-nonce" nonce="${nonce}">`),
      );
    }
    response
      .writeHead(200, {
        'Content-Type': asset.endsWith('.js')
          ? 'text/javascript'
          : asset.endsWith('.css')
            ? 'text/css'
            : 'text/html',
        'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'`,
      })
      .end(body);
  } catch (error) {
    response.writeHead(500).end(error.message);
  }
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const browser = await chromium.launch({
  executablePath:
    process.env.CHROMIUM_PATH ||
    (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
  headless: true,
});
await mkdir('test-results/react', { recursive: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1180, height: 850 },
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (event) => {
    if (event.type() === 'error') errors.push(event.text());
  });
  await page.addInitScript(() => {
    const music = {
      tracks: [{ id: 'song', title: '晴天', filename: '晴天.mp3', size: 2048, format: 'mp3' }],
      devices: [
        {
          id: 'speaker',
          name: '小爱音箱 Pro',
          model: 'Pro',
          address: '192.168.1.5',
          is_xiaomi: true,
          is_xiaomi_pro: true,
        },
        {
          id: 'tv',
          name: '创维 A7H',
          model: 'A7H',
          address: '192.168.1.6',
          is_xiaomi: false,
          is_xiaomi_pro: false,
        },
      ],
      selected_device_id: 'speaker',
      device_connection: 'connected',
      current_track_id: 'song',
      transport_state: 'PLAYING',
      volume: 30,
      duration: 180,
      position: 30,
      queue_mode: 'repeat-all',
      warnings: [],
      playback_context: {
        active_kind: 'audio',
        owner_revision: 1,
        music_control_blocked_reason: null,
      },
    };
    const video = {
      enabled: true,
      recent_videos: [],
      catalog_warning: null,
      entry: null,
      probe: null,
      plan: null,
      session: null,
      owner_kind: 'audio',
      owner_revision: 1,
      music_active: true,
      error: null,
    };
    const savedVersions = new Map();
    const candidates = new Map();
    window.videoCalls = [];
    window.magnetTask = null;
    window.failVideoPause = false;
    window.failVideoRecheck = false;
    window.cancelVideoExport = true;
    window.__TAURI__ = {
      core: {
        invoke: async (command, args = {}) => {
          window.videoCalls.push({ command, args });
          if (command === 'movie_library_list') {
            return Array.from({ length: 32 }, (_, i) => ({
              id: String(i + 1),
              title: '滚动验证影片 ' + String(i + 1).padStart(2, '0'),
              original: '',
              year: 2010,
              rating_tenths: 85,
              observed: '2026-11-30',
              resource_count: savedVersions.get(String(i + 1))?.length || 0,
            })).filter((film) => film.title.includes(args.query || ''));
          }
          if (command === 'movie_library_links') return savedVersions.get(args.id) || [];
          if (command === 'movie_library_candidates') return candidates.get(args.id) || [];
          if (command === 'movie_library_review_ids')
            return Array.from(candidates.entries())
              .filter(([, items]) => items.length)
              .map(([id]) => id);
          if (command === 'movie_library_index_settings')
            return { endpoint: '', has_api_key: false };
          if (command === 'movie_library_save') {
            const versions = candidates.get(args.id) || [];
            const saved = versions.find(
              (item) => item.uri === args.uri && item.source === args.source,
            );
            if (!saved) throw new Error('候选版本不存在');
            savedVersions.set(args.id, [...(savedVersions.get(args.id) || []), saved]);
            candidates.set(
              args.id,
              versions.filter((item) => item !== saved),
            );
            return;
          }
          if (command === 'movie_library_start') {
            const existing = savedVersions.get(args.id) || [];
            if (!existing.some((item) => item.uri === args.uri)) throw new Error('版本未收录');
            if (!window.acceptMovieDownload) return structuredClone(window.magnetTask);
          }
          if (command === 'movie_library_batch_status')
            return {
              processed: 0,
              total: 32,
              pending_review: 0,
              failed: 0,
              done: false,
              message: '',
            };
          if (command === 'movie_library_search') {
            await new Promise((resolve) => {
              window.finishMovieLookup = resolve;
            });
            const releases = Array.from({ length: 24 }, (_, i) => ({
              title: '已核对的电影版本 ' + i,
              uri: 'magnet:?xt=urn:btih:' + String(i + 1).padStart(40, '0'),
              reason: '匹配',
              source: '本地索引',
              quality: {
                resolution: [2160, 1080, 720][i % 3],
                size_bytes: 2 ** 30,
                seeders: i + 1,
                seeders_checked_at: Math.floor(Date.now() / 1000),
              },
            }));
            candidates.set(args.id, releases);
            return {
              candidates: releases,
              sources: [{ name: '已有索引', status: 'found', count: 24, message: '' }],
            };
          }
          if (command === 'get_config')
            return { formats: ['mp3', 'flac'], max_tracks: 20000, video_casting_enabled: true };
          if (command === 'get_features')
            return {
              voice: { devices: [], connected: false, listening: false },
              downloads: { jobs: [], directory: '', authenticated: false },
            };
          if (command === 'get_state') return structuredClone(music);
          if (command === 'get_video_state') return structuredClone(video);
          if (command === 'video_magnet_status') return structuredClone(window.magnetTask);
          if (command === 'video_magnet_cancel') {
            if (args.id !== window.magnetTask?.id) throw new Error('下载任务不存在');
            window.magnetTask.status = 'cancelled';
            return structuredClone(window.magnetTask);
          }
          if (command === 'video_magnet_start' || command === 'movie_library_start') {
            window.magnetTask = {
              id: command === 'movie_library_start' ? 'catalog-download' : 'demo-download',
              status: 'downloading',
              name: '影视示例',
              progressBytes: 1024,
              totalBytes: 2048,
              speedBytesPerSec: 512,
              files: [],
              error: null,
            };
            return structuredClone(window.magnetTask);
          }
          if (command === 'pick_video_file' || command === 'video_magnet_open') {
            video.entry = {
              id: 'film',
              title: '群山与海洋 4K HDR10 原文件演示.mkv',
              format: 'mkv',
              size: '85899345920',
              duration_ms: 7200000,
              video_codec: 'hevc',
              width: 3840,
              height: 2160,
              pixel_format: 'yuv420p10le',
              color_transfer: 'smpte2084',
              can_burn_hdr10: true,
              audio_tracks: [
                { index: 1, codec: 'eac3', language: 'zho', title: '国语', channels: 6 },
              ],
              subtitle_tracks: [
                { index: 2, codec: 'subrip', language: 'zho', title: '中文字幕', channels: null },
              ],
            };
            video.probe = { task_id: 'probe', status: 'ready', error: null };
            video.recent_videos = Array.from({ length: 7 }, (_, index) => ({
              id: index === 0 ? 'film' : `recent-${index}`,
              title:
                index === 0
                  ? video.entry.title
                  : `另一部很长的影片名称 第 ${index} 部 电影完整版.mkv`,
              format: 'mkv',
              size: '85899345920',
              duration_ms: 7200000,
              video_codec: 'hevc',
              last_selected_ms: 1000,
              progress: { position_ms: 45000, duration_ms: 7200000, observed_at_ms: 1000 },
            }));
          } else if (command === 'select_recent_video') {
            if (window.failRecentSelection)
              throw new Error('SOURCE_CHANGED：影片文件已改变，请重新选择原文件。');
            const entry = video.entry;
            video.entry = null;
            video.plan = null;
            video.probe = { task_id: 'recent-probe', status: 'running', error: null };
            window.completeRecentProbe = () => {
              video.entry = entry;
              video.probe.status = 'ready';
            };
          } else if (command === 'forget_recent_video') {
            if (window.failRecentRemoval) throw new Error('最近影片记录未保存，请重试。');
            video.recent_videos = video.recent_videos.filter((entry) => entry.id !== args.mediaId);
          } else if (command === 'prepare_video_play') {
            video.plan = {
              id: 'plan',
              media_id: 'film',
              device_id: args.deviceId,
              subtitle: args.subtitle,
              mode: 'trial',
              reason: '尚未完成真机格式验证，可试播原文件。',
              can_pause: true,
              can_seek: true,
            };
          } else if (command === 'start_video_play') {
            if (video.music_active && !args.replaceCurrent) throw new Error('请明确切换当前音乐。');
            video.owner_revision += 1;
            video.owner_kind = 'video';
            video.music_active = false;
            video.session = {
              id: 'session',
              generation: video.owner_revision,
              media_id: 'film',
              device_id: 'tv',
              title: video.entry.title,
              phase: 'playing',
              subtitle: video.plan?.subtitle,
              position_ms: 180000,
              duration_ms: 7200000,
              can_pause: true,
              can_seek: true,
              command_accepted: true,
              http_requested: true,
              transport_state: 'PLAYING',
              error: null,
              diagnostics: {
                schema_version: 1,
                elapsed_ms: 180000,
                last_command: { action: 'Play', outcome: 'accepted', elapsed_ms: 45 },
                last_poll_age_ms: 1000,
                consecutive_poll_failures: 0,
                state_source: 'poll',
                transfer: {
                  get_requests: 3,
                  head_requests: 1,
                  range_requests: 2,
                  rejected_requests: 0,
                  active_streams: 1,
                  peak_active_streams: 2,
                  bytes_streamed: '8589934592',
                  last_request: {
                    method: 'GET',
                    status: 206,
                    range_start: '4294967296',
                    range_end: '4295032831',
                  },
                  revoked: false,
                },
              },
            };
            video.plan = null;
            music.current_track_id = null;
            music.position = 0;
            music.duration = 0;
            music.transport_state = 'STOPPED';
            music.playback_context = {
              active_kind: 'video',
              owner_revision: video.owner_revision,
              music_control_blocked_reason: '当前正在影视播放，请先在电脑切换到音乐。',
            };
          } else if (command === 'export_video_diagnostics') {
            if (window.cancelVideoExport) {
              window.cancelVideoExport = false;
              return false;
            }
            return true;
          } else if (command === 'recheck_video_session') {
            if (window.failVideoRecheck) {
              video.session.diagnostics.consecutive_poll_failures += 1;
              throw new Error('电视仍未响应，请检查网络后重试。');
            }
            video.session.phase = 'playing';
            video.session.error = null;
            video.session.diagnostics.consecutive_poll_failures = 0;
            video.owner_kind = 'video';
          } else if (command === 'control_video') {
            if (args.action === 'pause' && window.failVideoPause) {
              video.session.phase = 'remote_state_unknown';
              video.owner_kind = 'unknown';
              video.session.error = '电视暂未确认暂停，请核对电视状态。';
              throw new Error(video.session.error);
            }
            if (args.action === 'stop') {
              video.session.phase = 'stopped';
              video.session.error = null;
              video.owner_kind = 'none';
              video.owner_revision += 1;
              music.playback_context = {
                active_kind: 'none',
                owner_revision: video.owner_revision,
                music_control_blocked_reason: null,
              };
            }
            if (args.action === 'pause') video.session.phase = 'paused';
            if (args.action === 'resume') video.session.phase = 'playing';
          } else if (command === 'start_music_play') {
            video.owner_kind = 'audio';
            video.owner_revision += 1;
            video.music_active = true;
            video.session.phase = 'stopped';
            video.session.error = null;
            music.current_track_id = args.trackId;
            music.transport_state = 'PLAYING';
            music.duration = 180;
            music.playback_context = {
              active_kind: 'audio',
              owner_revision: video.owner_revision,
              music_control_blocked_reason: null,
            };
            return structuredClone(music);
          } else {
            return structuredClone(music);
          }
          return structuredClone(video);
        },
      },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const navigation = page.getByRole('navigation', { name: '媒体类型' });
  await navigation.getByRole('button', { name: '影视', exact: true }).click();
  await expect(page.locator('#video-title')).toBeVisible();
  const download = page.getByRole('region', { name: '磁力下载' });
  const magnet = download.getByRole('textbox', { name: '影片磁力链接' });
  const draft = 'magnet:?xt=urn:btih:0123456789012345678901234567890123456789';
  await page.screenshot({ path: 'test-results/react/video-overview-1180.png' });
  await magnet.fill(draft);
  await page.setViewportSize({ width: 390, height: 640 });
  await page.screenshot({ path: 'test-results/react/video-overview-390.png' });
  await checkMovieScroll(page, { width: 390, height: 640 });
  await checkMovieScroll(page, { width: 1180, height: 850 });
  await page.getByRole('button', { name: '浏览电影资源库' }).click();
  const library = page.getByRole('dialog', { name: '电影资源库' });
  await library
    .getByRole('list', { name: '影片列表' })
    .getByRole('button', { name: /影片 13/ })
    .click();
  await expect(library.getByRole('list', { name: '已收录版本' }).getByRole('listitem')).toHaveCount(
    1,
  );
  await page.evaluate(() => {
    window.acceptMovieDownload = true;
  });
  await library
    .getByRole('region', { name: '候选版本' })
    .getByRole('button', { name: '收录并下载' })
    .first()
    .click();
  await expect(library).toBeHidden();
  await expect(download.getByRole('heading', { name: '磁力下载' })).toBeFocused();
  await expect(download.getByRole('progressbar')).toHaveAttribute('value', '1024');
  await download.getByRole('button', { name: '取消下载' }).click();
  await expect(download.getByText('下载已取消')).toBeVisible();
  await navigation.getByRole('button', { name: '音乐', exact: true }).click();
  await navigation.getByRole('button', { name: '影视', exact: true }).click();
  await expect(magnet).toHaveValue(draft);
  await download.getByRole('button', { name: '选择目录并下载' }).click();
  await expect(download.getByRole('progressbar')).toHaveAttribute('value', '1024');
  await navigation.getByRole('button', { name: '音乐', exact: true }).click();
  await navigation.getByRole('button', { name: '影视', exact: true }).click();
  await expect(download.getByRole('progressbar')).toHaveAttribute('value', '1024');
  expect(
    await page.evaluate(
      () => window.videoCalls.filter(({ command }) => command === 'video_magnet_start').length,
    ),
  ).toBe(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    window.magnetTask.status = 'complete';
    window.magnetTask.files = [{ index: 7, name: '长片名'.repeat(40) + '.mkv', size: 2048 }];
  });
  const downloadedFile = download.getByRole('button', { name: /^载入影片 / });
  await expect(downloadedFile).toBeVisible();
  await downloadedFile.scrollIntoViewIfNeeded();
  expect(
    await page.evaluate(() => document.body.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);
  await download.screenshot({ path: 'test-results/react/video-magnet-narrow.png' });
  await downloadedFile.click();
  await expect(page.getByRole('heading', { name: '影片文件', exact: true })).toBeFocused();
  expect(
    await page.evaluate(
      () => window.videoCalls.findLast(({ command }) => command === 'video_magnet_open').args,
    ),
  ).toEqual({ id: 'demo-download', index: 7 });
  await page.getByRole('button', { name: '选择投送电视' }).click();
  await expect(page.getByRole('combobox', { name: '候选电视' })).toBeFocused();
  await page.evaluate(() => {
    window.magnetTask = null;
  });
  await page.setViewportSize({ width: 1180, height: 850 });
  await page.getByRole('button', { name: '选择其他影片', exact: true }).click();
  const recent = page.getByRole('region', { name: '最近影片', exact: true });
  await expect(recent.getByRole('listitem')).toHaveCount(5);
  await recent.getByRole('button', { name: '显示更多影片', exact: true }).click();
  await expect(recent.getByRole('listitem')).toHaveCount(7);
  const recentSelect = recent.getByRole('button', {
    name: '重新选择 群山与海洋 4K HDR10 原文件演示.mkv',
    exact: true,
  });
  await page.evaluate(() => {
    window.failRecentSelection = true;
  });
  await recentSelect.click();
  await expect(page.getByRole('alert').filter({ hasText: '影片文件已改变' }).first()).toBeVisible();
  await page.evaluate(() => {
    window.failRecentSelection = false;
  });
  await recentSelect.click();
  await expect(
    page.getByText('正在读取影片信息，不会复制或转换原文件。', { exact: true }),
  ).toBeVisible();
  await expect(recentSelect).toBeDisabled();
  await expect(page.getByRole('heading', { name: '影片文件', exact: true })).toBeFocused();
  await page.evaluate(() => window.completeRecentProbe());
  await expect(recentSelect).toBeEnabled();
  await recent.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/react/video-recent.png' });

  await page.getByRole('combobox', { name: '候选电视', exact: true }).click();
  await expect(page.getByRole('option', { name: /创维 A7H/ })).toBeVisible();
  await page.screenshot({ path: 'test-results/react/video-device-select.png' });
  await expect(page.getByRole('option', { name: /创维 A7H/ })).toBeVisible();
  await page.getByRole('option', { name: /创维 A7H/ }).click();
  await page.getByRole('button', { name: '检查并准备', exact: true }).click();
  expect(
    await page.evaluate(() =>
      window.videoCalls.some(({ command }) =>
        ['control', 'select_device', 'start_video_play', 'play_track'].includes(command),
      ),
    ),
  ).toBe(false);
  await page.getByRole('button', { name: '切换并播放影片', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '切换到影片', exact: true })).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.videoCalls.some(({ command }) => command === 'start_video_play'),
    ),
  ).toBe(false);
  await page.getByRole('button', { name: '停止当前内容并播放', exact: true }).click();
  await expect(page.getByRole('button', { name: '暂停影片', exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/react/video-playing.png', fullPage: true });
  const diagnosticToggle = page.getByText('连接与传输诊断', { exact: true });
  await diagnosticToggle.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('8,589,934,592 字节', { exact: true })).toBeVisible();
  await expect(page.getByText('GET 3 · HEAD 1 · Range 2', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '导出诊断', exact: true }).click();
  await expect(page.getByText('诊断已保存。', { exact: true })).not.toBeVisible();
  await page.getByRole('button', { name: '导出诊断', exact: true }).click();
  await expect(page.getByText('诊断已保存。', { exact: true })).toBeVisible();
  await diagnosticToggle.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/react/video-diagnostics.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.body.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);
  await expect(page.locator('header.topbar')).toHaveCount(1);
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await page.screenshot({ path: 'test-results/react/video-narrow.png' });
  await page.getByRole('combobox', { name: '候选电视', exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('combobox', { name: '候选电视', exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/react/video-narrow-device.png' });
  await diagnosticToggle.scrollIntoViewIfNeeded();
  expect(
    await page.evaluate(() => document.body.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);
  await page.screenshot({ path: 'test-results/react/video-diagnostics-narrow.png' });
  await recent.getByRole('heading', { name: '最近影片', exact: true }).scrollIntoViewIfNeeded();
  expect(
    await page.evaluate(() => document.body.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);
  await page.screenshot({ path: 'test-results/react/video-recent-narrow.png' });
  const removeRecent = recent.getByRole('button', {
    name: '移除记录 群山与海洋 4K HDR10 原文件演示.mkv',
    exact: true,
  });
  await removeRecent.click();
  const forgetDialog = page.getByRole('dialog', { name: '移除影片记录', exact: true });
  await expect(forgetDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(removeRecent).toBeFocused();
  await removeRecent.click();
  await page.evaluate(() => {
    window.failRecentRemoval = true;
  });
  await forgetDialog.getByRole('button', { name: '移除记录', exact: true }).click();
  await expect(forgetDialog.getByRole('alert')).toContainText('最近影片记录未保存');
  await expect(removeRecent).toHaveCount(1);
  await page.screenshot({ path: 'test-results/react/video-recent-removal-error.png' });
  await page.evaluate(() => {
    window.failRecentRemoval = false;
  });
  await forgetDialog.getByRole('button', { name: '移除记录', exact: true }).click();
  await expect(forgetDialog).not.toBeVisible();
  await expect(recent.getByRole('heading', { name: '最近影片', exact: true })).toBeFocused();
  await expect(removeRecent).toHaveCount(0);
  await expect(page.getByRole('button', { name: '暂停影片', exact: true })).toBeEnabled();
  expect(
    await page.evaluate(() => window.videoCalls.some(({ command }) => command === 'control_video')),
  ).toBe(false);

  await page.evaluate(() => {
    window.failVideoPause = true;
  });
  await page.getByRole('button', { name: '暂停影片', exact: true }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: '电视暂未确认暂停' }).first(),
  ).toBeVisible();
  await page.evaluate(() => {
    window.failVideoRecheck = true;
  });
  await page.getByRole('button', { name: '重新检查连接', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '电视仍未响应' }).first()).toBeVisible();
  await page.evaluate(() => {
    window.failVideoRecheck = false;
  });
  await page.getByRole('button', { name: '重新检查连接', exact: true }).click();
  await expect(page.getByRole('button', { name: '暂停影片', exact: true })).toBeEnabled();
  expect(
    await page.evaluate(
      () => window.videoCalls.filter(({ command }) => command === 'start_video_play').length,
    ),
  ).toBe(1);
  await page.getByRole('button', { name: '停止影片', exact: true }).click();
  await expect(page.getByRole('button', { name: '停止影片', exact: true })).not.toBeVisible();
  await page.setViewportSize({ width: 1180, height: 850 });
  await page.getByRole('combobox', { name: '投送字幕' }).click();
  await page.getByRole('option', { name: /轨道 2/ }).click();
  await page.getByRole('combobox', { name: '字幕处理方式' }).click();
  await page.getByRole('option', { name: /1080p 兼容模式/ }).click();
  await page.screenshot({ path: 'test-results/react/video-subtitles.png' });
  await page.getByRole('button', { name: '检查并准备', exact: true }).click();
  await page.getByRole('button', { name: '播放字幕版本', exact: true }).click();
  await expect(page.getByRole('button', { name: '暂停影片', exact: true })).toBeVisible();
  await navigation.getByRole('button', { name: '音乐', exact: true }).click();
  await page.getByRole('button', { name: '切换到音乐并播放 晴天', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '切换回音乐', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /停止.*并播放音乐/ }).click();
  await expect(page.locator('#now-title')).toHaveText('晴天');
  expect(
    await page.evaluate(
      () => window.videoCalls.filter(({ command }) => command === 'start_music_play').length,
    ),
  ).toBe(1);
  expect(errors).toEqual([]);
  console.log(
    'Video browser flow passed: responsive library navigation, keyboard and scroll restoration, version filtering, save/download cancellation, source drafts, download continuity and file-to-TV handoff, recent history, casting, diagnosis and recovery.',
  );
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}
