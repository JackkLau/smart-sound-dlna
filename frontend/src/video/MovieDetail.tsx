import { useEffect, useRef, useState } from 'react';
import { formatBytes } from './formatBytes';
import type { Invoke } from './types';
import { videoMessage } from './useVideo';
import './movie-detail.css';

export type Movie = {
  id: string;
  title: string;
  original: string;
  year: number;
  rating_tenths: number;
  observed: string;
  rating_evidence?: string | null;
  resource_count: number;
};
type Quality = {
  resolution: number | null;
  size_bytes: number | null;
  seeders: number | null;
  seeders_checked_at: number | null;
};
type Version = {
  uri: string;
  source: string;
  sources?: string[];
  license_url?: string | null;
  quality?: Quality;
};
const observedTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
function ReleaseQuality({ value }: { value?: Quality }) {
  if (!value) return null;
  const { resolution, size_bytes: size, seeders, seeders_checked_at: at } = value;
  const parts = [];
  if (resolution) parts.push(resolution + 'p');
  if (size) parts.push(formatBytes(size));
  if (seeders == null || !at) parts.push('做种数未知');
  else {
    const stale = Date.now() - at * 1000 > 86_400_000;
    parts.push((stale ? '历史做种数 ' : '索引报告做种数 ') + seeders);
    parts.push(observedTime.format(at * 1000) + ' 查询');
  }
  return <p className="field-help">{parts.join(' · ')}</p>;
}
type Candidate = Version & { title: string; reason: string };
type SearchSource = {
  name: string;
  status: 'found' | 'empty' | 'unavailable';
  count: number;
  message: string;
};
type SearchReport = { candidates: Candidate[]; sources: SearchSource[] };

function searchSummary(sources: SearchSource[], pendingCount: number) {
  const unavailable = sources.filter((source) => source.status === 'unavailable').length;
  const matched = sources.some((source) => source.status === 'found');
  let summary: string;
  if (!sources.length) summary = '本次没有可查询的资源来源。';
  else if (unavailable === sources.length) summary = '本次搜索的来源均暂时不可用。';
  else if (matched) summary = unavailable ? '已找到匹配版本，部分来源暂时不可用。' : '搜索已完成。';
  else
    summary = unavailable
      ? '已响应的来源均未找到匹配版本，部分来源暂时不可用。'
      : '已搜索的来源均未找到匹配版本。';
  if (pendingCount && !matched) return summary + '本地仍有 ' + pendingCount + ' 个待确认版本。';
  if (matched && !pendingCount) return summary + '当前没有待确认版本。';
  return summary;
}

function hasSourcePage(source: string) {
  return /^https?:\/\//i.test(source);
}

export type Start = (id: string, uri: string) => Promise<boolean>;

function versionName(uri: string) {
  const params = new URL(uri).searchParams;
  return params.get('dn') || params.get('xt')?.replace(/^urn:btih:/i, '') || '磁力资源';
}

export default function MovieDetail({
  movie,
  invoke,
  start,
  canStart,
  onSaved,
  onRatingRefreshed,
  cacheRevision,
  onClose,
}: {
  movie: Movie;
  invoke: Invoke;
  start: Start;
  canStart: boolean;
  onSaved: () => void;
  onRatingRefreshed: (id: string, eligible: boolean, message: string) => void;
  cacheRevision: number;
  onClose: () => void;
}) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [manual, setManual] = useState<Candidate[]>([]);
  const [sources, setSources] = useState<SearchSource[] | null>(null);
  const cacheEpoch = useRef(0);
  const [resolution, setResolution] = useState('all');
  const versionHeading = useRef<HTMLHeadingElement>(null);
  const candidateHeading = useRef<HTMLHeadingElement>(null);
  const removeTrigger = useRef<HTMLButtonElement | null>(null);
  const [draft, setDraft] = useState('');
  const [removing, setRemoving] = useState('');
  const [error, setError] = useState('');
  const [linksError, setLinksError] = useState('');
  const [candidateError, setCandidateError] = useState('');
  const [candidateRetry, setCandidateRetry] = useState(0);
  const [actionUri, setActionUri] = useState('');
  const [status, setStatus] = useState('');
  const [pending, setPending] = useState('');
  const lock = useRef(false);
  const mounted = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    mounted.current = true;
    heading.current?.focus({ preventScroll: true });
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    invoke('movie_library_links', { id: movie.id })
      .then((value) => {
        if (active) {
          setVersions(value as Version[]);
          setLinksError('');
        }
      })
      .catch((failure) => {
        if (active) setLinksError(videoMessage(failure));
      });
    return () => {
      active = false;
    };
  }, [invoke, movie.id, revision, cacheRevision]);

  useEffect(() => {
    const epoch = ++cacheEpoch.current;
    invoke('movie_library_candidates', { id: movie.id })
      .then((value) => {
        if (mounted.current && epoch === cacheEpoch.current) {
          setCandidates(value as Candidate[]);
          setCandidateError('');
        }
      })
      .catch((failure) => {
        if (mounted.current && epoch === cacheEpoch.current)
          setCandidateError(videoMessage(failure));
      });
    return () => {
      cacheEpoch.current++;
    };
  }, [invoke, movie.id, cacheRevision, candidateRetry]);
  const pendingCandidates = [...candidates, ...manual];
  const allVersions = [...(versions ?? []), ...pendingCandidates];
  const resolutions = [...new Set(allVersions.map((item) => item.quality?.resolution || 0))].sort(
    (a, b) => b - a,
  );
  const activeResolution =
    resolutions.length > 1 && resolutions.some((value) => String(value) === resolution)
      ? resolution
      : 'all';
  const matchesResolution = (item: Version) =>
    activeResolution === 'all' || String(item.quality?.resolution || 0) === activeResolution;
  const visibleVersions = versions?.filter(matchesResolution) ?? [];
  const visibleCandidates = pendingCandidates.filter(matchesResolution);

  const feedbackRow = actionUri
    ? (visibleVersions.find((item) => item.uri === actionUri) ??
      visibleCandidates.find((item) => item.uri === actionUri))
    : undefined;
  const actionFeedback = (
    <>
      {status && (
        <p className="field-help" role="status">
          {status}
        </p>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </>
  );

  function moveFocusFromRow(row: HTMLElement | null) {
    if (!row || (document.activeElement !== document.body && !row.contains(document.activeElement)))
      return;
    const adjacent = row.nextElementSibling ?? row.previousElementSibling;
    (adjacent instanceof HTMLElement ? adjacent : versionHeading.current)?.focus({
      preventScroll: true,
    });
  }

  async function act(action: string, perform: () => Promise<void>, uri = '') {
    if (lock.current) return;
    lock.current = true;
    const trigger = document.activeElement;
    setActionUri(uri);
    setPending(action);
    setError('');
    setStatus('');
    try {
      await perform();
    } catch (failure) {
      if (mounted.current) setError(videoMessage(failure));
    } finally {
      lock.current = false;
      if (mounted.current) {
        setPending('');
        if (trigger instanceof HTMLButtonElement && document.activeElement === document.body) {
          requestAnimationFrame(() => {
            if (mounted.current && trigger.isConnected && document.activeElement === document.body)
              trigger.focus({ preventScroll: true });
          });
        }
      }
    }
  }
  const openSource = (url: string) =>
    act('open', async () => {
      await invoke('movie_library_open_source', { url });
    });
  const refreshRating = () =>
    act('rating', async () => {
      const result = (await invoke('movie_library_refresh', { id: movie.id })) as {
        eligible: boolean;
        message: string;
      };
      onRatingRefreshed(movie.id, result.eligible, result.message);
    });
  const search = () =>
    act('search', async () => {
      setSources(null);
      const result = (await invoke('movie_library_search', { id: movie.id })) as SearchReport;
      if (!mounted.current) return;
      cacheEpoch.current++;
      setCandidates(result.candidates);
      setCandidateError('');
      setSources(result.sources);
      setRevision((value) => value + 1);
    });
  const parse = (text?: string) =>
    act('paste', async () => {
      const found = (
        text === undefined
          ? await invoke('read_magnet_links')
          : await invoke('read_magnet_links', { text })
      ) as { uri: string; title: string }[];
      if (!mounted.current) return;
      setManual(
        found.map((item) => ({
          ...item,
          source: 'manual',
          reason: '手动提供，请核对影片与版本。',
        })),
      );
      if (found.length) setResolution('all');
      setStatus(found.length ? '已识别磁力链接，请核对后收录。' : '未识别到有效的磁力链接。');
    });
  async function chooseDirectory(uri: string, justSaved = false) {
    const started = await start(movie.id, uri);
    if (!mounted.current) return;
    if (started) onClose();
    else setStatus(justSaved ? '版本已收录，已取消目录选择。' : '已取消目录选择。');
  }
  const save = (item: Candidate, withDownload: boolean, row: HTMLElement | null) =>
    act(
      withDownload ? 'save-download' : 'save',
      async () => {
        await invoke('movie_library_save', { id: movie.id, uri: item.uri, source: item.source });
        if (!mounted.current) return;
        moveFocusFromRow(row);
        setManual((previous) =>
          previous.filter((other) => other.uri !== item.uri || other.source !== item.source),
        );
        setCandidates((previous) =>
          previous.filter((other) => other.uri !== item.uri || other.source !== item.source),
        );
        setRevision((value) => value + 1);
        onSaved();
        setStatus('版本已收录。');
        if (withDownload) await chooseDirectory(item.uri, true);
      },
      item.uri,
    );
  const dismiss = (item: Candidate, row: HTMLElement | null) =>
    act(
      'dismiss',
      async () => {
        if (item.source !== 'manual')
          await invoke('movie_library_dismiss', { id: movie.id, uri: item.uri });
        if (!mounted.current) return;
        moveFocusFromRow(row);
        setManual((previous) => previous.filter((other) => other.uri !== item.uri));
        setCandidates((previous) => previous.filter((other) => other.uri !== item.uri));
        onSaved();
        setStatus('已忽略此候选。');
      },
      item.uri,
    );
  const detach = (uri: string, row: HTMLElement | null) =>
    act(
      'remove',
      async () => {
        await invoke('movie_library_remove', { id: movie.id, uri });
        if (!mounted.current) return;
        moveFocusFromRow(row);
        setRemoving('');
        setRevision((n) => n + 1);
        onSaved();
        setStatus('已移除影片与此版本的关联，本地文件保留。');
      },
      uri,
    );
  return (
    <section className="movie-detail" aria-label="影片详情">
      <div className="movie-detail-heading">
        <div>
          <h3 ref={heading} tabIndex={-1} dir="auto">
            {movie.title}
          </h3>
          {movie.original && movie.original !== movie.title && (
            <p lang="und" dir="auto">
              {movie.original}
            </p>
          )}
        </div>
        <strong
          className="movie-score"
          aria-label={'豆瓣评分 ' + (movie.rating_tenths / 10).toFixed(1)}
        >
          {(movie.rating_tenths / 10).toFixed(1)}
        </strong>
      </div>
      <div className="movie-rating-tools">
        <p className="field-help">
          {movie.year} 年 · 评分采集于 {movie.observed}
        </p>
        <button
          type="button"
          className="text-button"
          disabled={!!pending}
          onClick={() => void refreshRating()}
        >
          {pending === 'rating' ? '正在刷新评分…' : '刷新此片评分'}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={!!pending}
          onClick={() => void openSource('https://movie.douban.com/subject/' + movie.id + '/')}
        >
          查看豆瓣条目
        </button>
        {movie.rating_evidence && (
          <button
            type="button"
            className="text-button"
            disabled={!!pending}
            onClick={() => void openSource(movie.rating_evidence!)}
          >
            查看评分快照
          </button>
        )}
      </div>
      <div className="movie-discovery-tools">
        <button
          type="button"
          className="button primary"
          disabled={!!pending}
          onClick={() => void search()}
        >
          {pending === 'search' ? '正在搜索…' : '联网找资源'}
        </button>
        <details className="movie-manual">
          <summary>从剪贴板或文本添加</summary>
          <label className="field-label" htmlFor="movie-share">
            磁力链接或分享文本
          </label>
          <textarea
            id="movie-share"
            className="text-input"
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
            maxLength={256 * 1024}
          />
          <div className="movie-actions">
            <button
              type="button"
              className="button outline"
              disabled={!draft.trim() || !!pending}
              onClick={() => void parse(draft)}
            >
              解析文本
            </button>
            <button
              type="button"
              className="text-button"
              disabled={!!pending}
              onClick={() => void parse()}
            >
              读取剪贴板
            </button>
          </div>
        </details>
      </div>
      {sources && (
        <div className="movie-search-report">
          <p className="field-help" role="status">
            {searchSummary(sources, candidates.length)}
          </p>
          {!!sources.length && (
            <details open={sources.some((source) => source.status === 'unavailable')}>
              <summary>各站点搜索详情</summary>
              <ul aria-label="各来源搜索结果">
                {sources.map((source) => (
                  <li key={source.name}>
                    <strong>{source.name}</strong>
                    {' · '}
                    {source.status === 'found'
                      ? '找到 ' + source.count + ' 个版本'
                      : source.status === 'empty'
                        ? '没有匹配版本'
                        : '暂时不可用'}
                    {source.message && <p className="field-help">{source.message}</p>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {!feedbackRow && actionFeedback}
      <div className="movie-release-tools">
        <h4 ref={versionHeading} tabIndex={-1}>
          下载版本
        </h4>
        {resolutions.length > 1 && (
          <label className="movie-resolution">
            画质
            <select
              aria-label="筛选版本画质"
              value={activeResolution}
              onChange={(event) => setResolution(event.currentTarget.value)}
            >
              <option value="all">全部画质</option>
              {resolutions.map((value) => (
                <option key={value} value={value}>
                  {value ? value + 'p' : '画质未知'}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {visibleVersions.length > 0 && visibleCandidates.length > 0 && (
        <button
          type="button"
          className="text-button"
          onClick={() => candidateHeading.current?.focus()}
        >
          跳到待确认版本（{visibleCandidates.length}）
        </button>
      )}
      {activeResolution !== 'all' && (
        <p className="field-help" role="status">
          显示 {visibleVersions.length + visibleCandidates.length} / {allVersions.length} 个版本
        </p>
      )}
      {!canStart && allVersions.length > 0 && (
        <p className="field-help">下载器就绪且当前任务结束后可开始下载。</p>
      )}
      <div className="movie-section-heading">
        <h5>
          已收录版本 <span>{visibleVersions.length}</span>
        </h5>
      </div>
      {versions === null ? (
        !linksError && <p className="field-help">正在读取版本…</p>
      ) : visibleVersions.length ? (
        <ul className="movie-versions" aria-label="已收录版本">
          {visibleVersions.map((item) => (
            <li tabIndex={-1} key={item.uri + ' ' + item.source}>
              <strong dir="auto">{versionName(item.uri)}</strong>
              <ReleaseQuality value={item.quality} />
              <div className="movie-actions">
                <button
                  type="button"
                  className="button outline"
                  disabled={!canStart || !!pending}
                  onClick={() => void act('start', () => chooseDirectory(item.uri), item.uri)}
                >
                  {actionUri === item.uri && (pending === 'start' || pending === 'save-download')
                    ? '正在选择目录…'
                    : '选择目录并下载'}
                </button>
                {(item.sources || [item.source]).map((source, index) =>
                  !hasSourcePage(source) ? (
                    <span key={source} className="field-help" dir="auto">
                      {source === 'manual' ? '手动收录' : source}
                    </span>
                  ) : (
                    <button
                      key={source}
                      type="button"
                      className="text-button"
                      title={source}
                      disabled={!!pending}
                      onClick={() => void openSource(source)}
                    >
                      {(item.sources?.length ?? 0) > 1 ? '查看来源 ' + (index + 1) : '查看来源'}
                    </button>
                  ),
                )}
                {item.license_url && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={!!pending}
                    onClick={() => void openSource(item.license_url!)}
                  >
                    查看许可
                  </button>
                )}
                <button
                  type="button"
                  className="text-button"
                  disabled={!!pending}
                  aria-expanded={removing === item.uri}
                  onClick={(event) => {
                    removeTrigger.current = event.currentTarget;
                    setRemoving(removing === item.uri ? '' : item.uri);
                  }}
                >
                  移除关联
                </button>
              </div>
              {feedbackRow === item && actionFeedback}
              <details className="movie-uri">
                <summary>查看磁力链接</summary>
                <input
                  type="text"
                  className="text-input"
                  aria-label="已收录的磁力链接"
                  readOnly
                  value={item.uri}
                  onFocus={(event) => event.currentTarget.select()}
                />
              </details>
              {removing === item.uri && (
                <div className="movie-remove" role="group" aria-label="确认移除版本">
                  <p>从《{movie.title}》移除此版本的关联？本地文件和已开始的下载会保留。</p>
                  <div className="movie-actions">
                    <button
                      type="button"
                      className="button outline"
                      disabled={!!pending}
                      onClick={() => {
                        setRemoving('');
                        removeTrigger.current?.focus();
                      }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="button danger"
                      disabled={!!pending}
                      onClick={(event) => void detach(item.uri, event.currentTarget.closest('li'))}
                    >
                      确认移除关联
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="field-help">
          {versions.length ? '此画质暂无已收录版本。' : '暂无已收录版本。'}
        </p>
      )}
      {linksError && (
        <div className="movie-actions">
          <p className="field-error" role="alert">
            {linksError}
          </p>
          <button
            type="button"
            className="text-button"
            disabled={!!pending}
            onClick={() => setRevision((n) => n + 1)}
          >
            重试读取版本
          </button>
        </div>
      )}
      {candidateError && (
        <div className="movie-actions">
          <p className="field-error" role="alert">
            {candidateError}
          </p>
          <button
            type="button"
            className="text-button"
            disabled={!!pending}
            onClick={() => setCandidateRetry((n) => n + 1)}
          >
            重试读取候选版本
          </button>
        </div>
      )}
      {visibleCandidates.length > 0 && (
        <section className="movie-candidates" aria-label="候选版本">
          <h5 ref={candidateHeading} tabIndex={-1}>
            待确认版本 <span>{visibleCandidates.length}</span>
          </h5>
          <ul className="movie-versions">
            {visibleCandidates.map((item) => (
              <li tabIndex={-1} key={item.uri + ' ' + item.source}>
                <strong dir="auto">{item.title || versionName(item.uri)}</strong>
                <ReleaseQuality value={item.quality} />
                <p className="field-help">{item.reason}</p>
                <div className="movie-actions">
                  <button
                    type="button"
                    className="button outline"
                    disabled={!canStart || !!pending}
                    onClick={(event) => void save(item, true, event.currentTarget.closest('li'))}
                  >
                    {actionUri === item.uri && pending === 'save-download'
                      ? '正在收录…'
                      : '收录并下载'}
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    disabled={!!pending}
                    onClick={(event) => void save(item, false, event.currentTarget.closest('li'))}
                  >
                    {actionUri === item.uri && pending === 'save' ? '正在收录…' : '收录此版本'}
                  </button>
                  {hasSourcePage(item.source) ? (
                    <button
                      type="button"
                      className="text-button"
                      disabled={!!pending}
                      onClick={() => void openSource(item.source)}
                    >
                      核对发布页
                    </button>
                  ) : (
                    item.source !== 'manual' && (
                      <span className="field-help" dir="auto">
                        {item.source}
                      </span>
                    )
                  )}
                  {item.license_url && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={!!pending}
                      onClick={() => void openSource(item.license_url!)}
                    >
                      核对许可
                    </button>
                  )}
                  <button
                    type="button"
                    className="text-button"
                    disabled={!!pending}
                    onClick={(event) => void dismiss(item, event.currentTarget.closest('li'))}
                  >
                    忽略此候选
                  </button>
                </div>
                {feedbackRow === item && actionFeedback}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
