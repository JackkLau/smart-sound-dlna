import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import MovieLibrary from '../../frontend/src/video/MovieLibrary';
import MagnetDownload from '../../frontend/src/video/MagnetDownload';

const movie = {
  id: '12345',
  title: '测试电影',
  original: 'Test Film',
  year: 1990,
  rating_tenths: 80,
  observed: '2026-11-27',
  kind: 'movie',
  resource_count: 0,
};
const uri = 'magnet:?xt=urn:btih:' + '1'.repeat(40) + '&dn=Test+Film';
const source = 'https://archive.org/details/test-film';
const candidate = { title: 'Test Film 1080p', uri, source, reason: '片名一致，年份一致' };

it('browses offline, requires confirmation before saving a candidate and explicit selection before downloading', async () => {
  const saved: (typeof candidate)[] = [];
  const start = vi.fn().mockResolvedValue(false);
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_batch_status')
      return { total: 1, processed: 0, pending_review: 0, failed: 0, done: false, message: '' };
    if (command === 'movie_library_candidates') return [];
    if (command === 'movie_library_list') return [movie];
    if (command === 'movie_library_links') return saved.slice();
    if (command === 'movie_library_search')
      return {
        candidates: [candidate],
        sources: [{ name: 'Internet Archive', status: 'found', count: 1, message: '' }],
      };
    if (command === 'movie_library_remove') {
      saved.length = 0;
      return null;
    }
    if (command === 'movie_library_save') {
      saved.push(candidate);
      return null;
    }
    return null;
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={start} canStart />);
  fireEvent.click(await screen.findByRole('button', { name: /测试电影/ }));
  expect(await screen.findByText('暂无已收录版本。')).toBeVisible();
  expect(invoke).not.toHaveBeenCalledWith('movie_library_search', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: '联网找资源' }));
  expect(await screen.findByText(candidate.reason)).toBeVisible();
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '收录此版本' }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('movie_library_save', { id: movie.id, uri, source }),
  );
  const versions = await screen.findByRole('list', { name: '已收录版本' });
  fireEvent.click(within(versions).getByRole('button', { name: '选择目录并下载' }));
  await waitFor(() => expect(start).toHaveBeenCalledWith(movie.id, uri));
  expect(await screen.findByText('已取消目录选择。')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '移除关联' }));
  expect(invoke).not.toHaveBeenCalledWith('movie_library_remove', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: '确认移除关联' }));
  expect(await screen.findByText('暂无已收录版本。')).toBeVisible();
  expect(invoke).toHaveBeenCalledWith('movie_library_remove', { id: movie.id, uri });
});

it('refreshes local results after a bounded sync and preserves the catalogue when offline', async () => {
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_batch_status')
      return { total: 1, processed: 0, pending_review: 0, failed: 0, done: false, message: '' };
    if (command === 'movie_library_candidates') return [];
    if (command === 'movie_library_list') return [movie];
    if (command === 'movie_library_sync')
      return { changed: 1, pages: 1, complete: true, message: '本轮更新完成' };
    if (command === 'movie_library_import') throw Error('片单格式有误');
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={async () => false} canStart />);
  await screen.findByRole('button', { name: /测试电影/ });
  fireEvent.click(screen.getByRole('button', { name: '片库管理' }));
  fireEvent.click(screen.getByRole('button', { name: '更新豆瓣片库' }));
  expect(await screen.findByText(/本轮更新完成/)).toBeVisible();
  await waitFor(() =>
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === 'movie_library_list').length,
    ).toBeGreaterThan(1),
  );
  fireEvent.click(screen.getByRole('button', { name: '导入片单' }));
  expect(await screen.findByText('片单格式有误')).toBeVisible();
  expect(screen.getByRole('button', { name: /测试电影/ })).toBeVisible();
});

it('finds a pending review through the filter and pauses a batch after its current request', async () => {
  const second = { ...movie, id: '67890', title: '待核对电影' };
  const initial = {
    processed: 0,
    total: 2,
    pending_review: 1,
    failed: 0,
    done: false,
    message: '',
  };
  let done: (value: typeof initial) => void = () => {};
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_list') return [movie, second];
    if (command === 'movie_library_review_ids') return [second.id];
    if (command === 'movie_library_batch_status') return initial;
    if (command === 'movie_library_batch_advance')
      return new Promise<typeof initial>((resolve) => {
        done = resolve;
      });
    if (command === 'movie_library_candidates') return [candidate];
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={async () => false} canStart />);
  await screen.findByRole('button', { name: /待核对电影/ });
  fireEvent.change(screen.getByRole('combobox', { name: '筛选资源状态' }), {
    target: { value: 'pending' },
  });
  expect(screen.queryByRole('button', { name: /测试电影/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /待核对电影/ }));
  expect(await screen.findByText(candidate.reason)).toBeVisible();
  const manage = screen.getByRole('button', { name: '片库管理' });
  fireEvent.click(manage);
  fireEvent.click(screen.getByRole('button', { name: '批量查找资源' }));
  fireEvent.click(manage);
  expect(screen.queryByRole('button', { name: '暂停查找' })).toBeNull();
  expect(screen.getByText('正在批量查找资源…')).toBeVisible();
  fireEvent.click(manage);
  fireEvent.click(await screen.findByRole('button', { name: '暂停查找' }));
  done({ ...initial, processed: 1 });
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: /完成当前影片后暂停/ })).not.toBeInTheDocument(),
  );
  expect(invoke.mock.calls.filter(([cmd]) => cmd === 'movie_library_batch_advance')).toHaveLength(
    1,
  );
});

it('starts a saved version through the native transfer and updates the existing download status', async () => {
  const closeLibrary = vi.fn();
  const invoke = vi.fn(async (command: string) => {
    switch (command) {
      case 'video_magnet_status':
        return null;
      case 'movie_library_list':
        return [{ ...movie, resource_count: 1 }];
      case 'movie_library_links':
        return [{ uri, source }];
      case 'movie_library_start':
        return { id: 'new-task', status: 'fetchingMetadata', files: [], name: 'Test Film' };
      case 'movie_library_batch_status':
        return { total: 1, processed: 0, pending_review: 0, failed: 0, done: false, message: '' };
      default:
        return [];
    }
  });
  render(
    <MagnetDownload
      invoke={invoke}
      libraryOpen
      visible
      ready
      canOpen
      closeLibrary={closeLibrary}
      openFile={async () => {}}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: /测试电影/ }));
  const versions = await screen.findByRole('list', { name: '已收录版本' });
  fireEvent.click(within(versions).getByRole('button', { name: '选择目录并下载' }));
  await waitFor(() => expect(closeLibrary).toHaveBeenCalled());
  expect(invoke).toHaveBeenCalledWith('movie_library_start', { id: movie.id, uri });
  expect(await screen.findByText('正在获取影片列表')).toBeInTheDocument();
});

it('refreshes one film while retaining offline evidence, then removes a newly ineligible film with an explanation', async () => {
  let list = [{ ...movie, observed: '2022-08-29' }];
  let attempt = 0;
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_list') return list.slice();
    if (command === 'movie_library_batch_status')
      return {
        total: list.length,
        processed: 0,
        pending_review: 0,
        failed: 0,
        done: false,
        message: '',
      };
    if (command === 'movie_library_refresh') {
      attempt++;
      if (attempt === 1) throw Error('豆瓣暂时不可用');
      if (attempt === 2) {
        list = [{ ...movie, rating_tenths: 85, observed: '2026-11-26' }];
        return { eligible: true, message: '已更新该片评分。' };
      }
      list = [];
      return { eligible: false, message: '最新评分 7.9，已从当前片库移出。' };
    }
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={async () => false} canStart />);
  fireEvent.click(await screen.findByRole('button', { name: /测试电影/ }));
  const refresh = screen.getByRole('button', { name: '刷新此片评分' });
  fireEvent.click(refresh);
  expect(await screen.findByText('豆瓣暂时不可用')).toBeVisible();
  expect(screen.getByText(/评分采集于 2022-08-29/)).toBeVisible();
  fireEvent.click(refresh);
  expect(await screen.findByText(/评分采集于 2026-11-26/)).toBeVisible();
  expect(screen.getByLabelText('豆瓣评分 8.5')).toBeVisible();
  fireEvent.click(refresh);
  expect(await screen.findByText('最新评分 7.9，已从当前片库移出。')).toBeVisible();
  expect(screen.queryByRole('button', { name: /测试电影/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('region', { name: '影片详情' })).not.toBeInTheDocument();
  expect(invoke).toHaveBeenCalledWith('movie_library_refresh', { id: movie.id });
  expect(invoke).not.toHaveBeenCalledWith('movie_library_sync');
});

it('reports each source separately and preserves cached candidates throughout retries', async () => {
  const cached = { ...candidate, source: '自定义 Torznab · 片库索引' };
  const unavailable = { name: '来源 A', status: 'unavailable', count: 0, message: '连接超时' };
  const empty = { name: '来源 B', status: 'empty', count: 0, message: '' };
  const found = { ...empty, status: 'found', count: 2 };
  const responses = [
    { sources: [unavailable], candidates: [cached] },
    { sources: [unavailable, empty], candidates: [cached] },
    { sources: [unavailable, found], candidates: [cached, candidate] },
    { sources: [empty], candidates: [] },
  ];
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_list') return [movie];
    if (command === 'movie_library_links') return [cached];
    if (command === 'movie_library_candidates') return [cached];
    if (command === 'movie_library_search') return responses.shift();
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={async () => false} canStart />);
  fireEvent.click(await screen.findByRole('button', { name: /测试电影/ }));
  const saved = await screen.findByRole('list', { name: '已收录版本' });
  expect(within(saved).getByText(cached.source)).toBeVisible();
  expect(within(saved).queryByRole('button', { name: /查看来源/ })).not.toBeInTheDocument();
  const pending = await screen.findByRole('region', { name: '候选版本' });
  expect(within(pending).getByText(cached.source)).toBeVisible();
  expect(within(pending).queryByRole('button', { name: '核对发布页' })).not.toBeInTheDocument();

  const search = screen.getByRole('button', { name: '联网找资源' });
  fireEvent.click(search);
  expect(
    await screen.findByText('本次搜索的来源均暂时不可用。本地仍有 1 个待确认版本。'),
  ).toBeVisible();
  expect(screen.getByText('连接超时')).toBeVisible();
  fireEvent.click(search);
  expect(
    await screen.findByText(
      '已响应的来源均未找到匹配版本，部分来源暂时不可用。本地仍有 1 个待确认版本。',
    ),
  ).toBeVisible();
  expect(screen.getByRole('list', { name: '各来源搜索结果' })).toHaveTextContent(
    '来源 B · 没有匹配版本',
  );
  fireEvent.click(search);
  expect(await screen.findByText('已找到匹配版本，部分来源暂时不可用。')).toBeVisible();
  expect(screen.getByRole('list', { name: '各来源搜索结果' })).toHaveTextContent(
    '来源 B · 找到 2 个版本',
  );
  expect(within(pending).getByRole('button', { name: '核对发布页' })).toBeVisible();
  fireEvent.click(search);
  expect(await screen.findByText('已搜索的来源均未找到匹配版本。')).toBeVisible();
  expect(screen.queryByRole('region', { name: '候选版本' })).not.toBeInTheDocument();
});

it('allows a completed batch to search again after an index is configured', async () => {
  const endpoint = 'http://localhost:9696/1/api';
  let enabled = false;
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_list') return [movie];
    if (command === 'movie_library_batch_status')
      return {
        total: 1,
        processed: enabled ? 0 : 1,
        pending_review: 0,
        failed: 0,
        done: !enabled,
        message: '',
      };
    if (command === 'movie_library_index_settings') return { endpoint: '', has_api_key: false };
    if (command === 'movie_library_set_index') {
      enabled = true;
      return { endpoint, has_api_key: false };
    }
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={async () => false} canStart />);
  const manage = screen.getByRole('button', { name: '片库管理' });
  expect(screen.queryByRole('button', { name: '批量查找资源' })).toBeNull();
  fireEvent.click(manage);
  const batch = await screen.findByRole('button', { name: '批量查找资源' });
  await waitFor(() => expect(batch).toBeDisabled());
  fireEvent.click(screen.getByText('搜索来源设置'));
  fireEvent.change(await screen.findByLabelText('Torznab 地址'), { target: { value: endpoint } });
  fireEvent.click(manage);
  expect(screen.queryByRole('textbox', { name: 'Torznab 地址' })).toBeNull();
  fireEvent.click(manage);
  expect(screen.getByLabelText('Torznab 地址')).toHaveValue(endpoint);
  fireEvent.click(screen.getByRole('button', { name: '保存索引' }));
  await waitFor(() => expect(batch).toBeEnabled());
  expect(invoke).toHaveBeenCalledWith('movie_library_set_index', { endpoint, apiKey: null });
});

it('shows quality and dates for cached reports and distinguishes zero seeds from missing data', async () => {
  const now = Math.floor(Date.now() / 1000);
  const rows = [
    {
      ...candidate,
      quality: {
        resolution: 2160,
        size_bytes: 3 * 1024 ** 3,
        seeders: 12,
        seeders_checked_at: now,
      },
    },
    {
      ...candidate,
      uri: uri.replace(/1/g, '2'),
      quality: { resolution: 1080, size_bytes: null, seeders: 0, seeders_checked_at: now - 172800 },
    },
    {
      ...candidate,
      uri: uri.replace(/1/g, '3'),
      quality: { resolution: 720, size_bytes: null, seeders: null, seeders_checked_at: null },
    },
  ];
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_list') return [movie];
    if (command === 'movie_library_links') return rows.slice(0, 1);
    if (command === 'movie_library_candidates') return rows.slice(1);
    if (command === 'movie_library_batch_status')
      return { total: 1, processed: 0, pending_review: 2, failed: 0, done: false, message: '' };
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={async () => false} canStart />);
  fireEvent.click(await screen.findByRole('button', { name: /测试电影/ }));
  expect(await screen.findByText(/2160p · 3.0 GiB · 索引报告做种数 12/)).toBeVisible();
  expect(await screen.findByText(/1080p · 历史做种数 0/)).toBeVisible();
  expect(await screen.findByText('720p · 做种数未知')).toBeVisible();
  const quality = screen.getByRole('combobox', { name: '筛选版本画质' });
  fireEvent.change(quality, { target: { value: '1080' } });
  const pending = screen.getByRole('region', { name: '候选版本' });
  expect(screen.getByText('显示 1 / 3 个版本')).toBeVisible();
  expect(within(pending).getAllByRole('listitem')).toHaveLength(1);
  expect(within(pending).getByText(/1080p · 历史做种数 0/)).toBeVisible();
  expect(screen.queryByText(/2160p · 3.0 GiB/)).toBeNull();
  expect(screen.queryByText('720p · 做种数未知')).toBeNull();
  fireEvent.change(quality, { target: { value: 'all' } });
  expect(within(pending).getAllByRole('listitem')).toHaveLength(2);
  expect(screen.getByRole('list', { name: '已收录版本' })).toHaveTextContent('2160p');
  expect(invoke).not.toHaveBeenCalledWith('movie_library_search', expect.anything());
});

it('saves the last pending candidate once, retains it on picker cancellation and retries as a saved download', async () => {
  const onClose = vi.fn();
  let saved = false;
  let allowSave!: () => void;
  let dismissPicker!: (started: boolean) => void;
  const start = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          dismissPicker = resolve;
        }),
    )
    .mockResolvedValueOnce(true);
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_list') return [{ ...movie, resource_count: Number(saved) }];
    if (command === 'movie_library_review_ids') return saved ? [] : [movie.id];
    if (command === 'movie_library_links') return saved ? [candidate] : [];
    if (command === 'movie_library_candidates') return saved ? [] : [candidate];
    if (command === 'movie_library_save') {
      await new Promise<void>((resolve) => {
        allowSave = resolve;
      });
      saved = true;
    }
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={onClose} start={start} canStart />);
  await screen.findByRole('button', { name: /测试电影/ });
  fireEvent.change(screen.getByRole('combobox', { name: '筛选资源状态' }), {
    target: { value: 'pending' },
  });
  fireEvent.click(screen.getByRole('button', { name: /测试电影/ }));
  const combined = await screen.findByRole('button', { name: '收录并下载' });
  fireEvent.click(combined);
  fireEvent.click(combined);
  expect(invoke.mock.calls.filter(([name]) => name === 'movie_library_save')).toHaveLength(1);
  expect(start).not.toHaveBeenCalled();
  await act(async () => allowSave());
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith(movie.id, uri);
  await waitFor(() => expect(screen.queryByRole('button', { name: /测试电影/ })).toBeNull());
  await act(async () => dismissPicker(false));
  expect(await screen.findByText('版本已收录，已取消目录选择。')).toBeVisible();
  expect(onClose).not.toHaveBeenCalled();
  const versions = screen.getByRole('list', { name: '已收录版本' });
  fireEvent.click(within(versions).getByRole('button', { name: '选择目录并下载' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(start).toHaveBeenCalledTimes(2);
  expect(invoke.mock.calls.filter(([name]) => name === 'movie_library_save')).toHaveLength(1);
});

it('keeps the candidate available after a failed save and opens no directory picker', async () => {
  const start = vi.fn();
  const invoke = vi.fn(async (command: string) => {
    if (command === 'movie_library_list') return [movie];
    if (command === 'movie_library_candidates') return [candidate];
    if (command === 'movie_library_save') throw new Error('无法写入电影资源库');
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={start} canStart />);
  fireEvent.click(await screen.findByRole('button', { name: /测试电影/ }));
  fireEvent.click(await screen.findByRole('button', { name: '收录并下载' }));
  expect(await screen.findByText('无法写入电影资源库')).toBeVisible();
  expect(screen.getByRole('button', { name: '收录并下载' })).toBeEnabled();
  expect(start).not.toHaveBeenCalled();
});

it('waits for Chinese composition to finish and ignores a late reply after the search is cleared', async () => {
  let finishQuery!: (movies: (typeof movie)[]) => void;
  const invoke = vi.fn(async (command: string, input?: Record<string, unknown>) => {
    if (command === 'movie_library_list')
      return input?.query
        ? new Promise<(typeof movie)[]>((resolve) => {
            finishQuery = resolve;
          })
        : [movie];
    return [];
  });
  render(<MovieLibrary invoke={invoke} onClose={() => {}} start={async () => false} canStart />);
  await screen.findByRole('button', { name: /测试电影/ });
  const search = screen.getByRole('searchbox', { name: '搜索本地片库' });
  vi.useFakeTimers();
  try {
    fireEvent.compositionStart(search);
    fireEvent.change(search, { target: { value: 'dian' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(invoke).not.toHaveBeenCalledWith('movie_library_list', { query: 'dian' });
    fireEvent.change(search, { target: { value: '电影' } });
    fireEvent.compositionEnd(search);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(invoke).toHaveBeenCalledWith('movie_library_list', { query: '电影' });
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => finishQuery([]));
    expect(search).toHaveValue('');
    expect(screen.getByRole('button', { name: /测试电影/ })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});
