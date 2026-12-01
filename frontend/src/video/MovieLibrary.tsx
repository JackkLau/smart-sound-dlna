import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ClearableInput, Dialog, Icon } from '../components.jsx';
import MovieBatch from './MovieBatch';
import MovieSearchSources from './MovieSearchSources';
import type { Invoke } from './types';
import { videoMessage } from './useVideo';

import MovieDetail, { type Movie, type Start } from './MovieDetail';

import './movie-library.css';

const pageSize = 16;

export default function MovieLibrary({
  invoke,
  onClose,
  start,
  canStart,
}: {
  invoke: Invoke;
  onClose: () => void;
  start: Start;
  canStart: boolean;
}) {
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const composing = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const listOffset = useRef(0);
  const returnFocus = useRef(false);
  const firstOnPage = useRef(false);
  const [managementOpen, setManagementOpen] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [movies, setMovies] = useState<Movie[]>([]);
  const [loadedQuery, setLoadedQuery] = useState('');
  const [selected, setSelected] = useState('');
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');
  const [reviewIds, setReviewIds] = useState<Set<string>>(new Set());
  const [reviewError, setReviewError] = useState('');
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [pending, setPending] = useState('');
  const lock = useRef(false);
  const pauseSync = useRef(false);
  const [pausing, setPausing] = useState(false);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      pauseSync.current = true;
    };
  }, []);
  useEffect(() => {
    let active = true;
    setLoading(true);
    const timer = setTimeout(
      async () => {
        try {
          const matches = (await invoke('movie_library_list', { query: query.trim() })) as Movie[];
          if (active) {
            setMovies(matches);
            setLoadedQuery(query.trim());
            setReadError('');
          }
        } catch (failure) {
          if (active) {
            setMovies([]);
            setReadError(videoMessage(failure));
          }
        } finally {
          if (active) setLoading(false);
        }
      },
      query.trim() ? 140 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, revision, invoke]);
  useEffect(() => {
    let active = true;
    invoke('movie_library_review_ids')
      .then((value) => {
        if (active) {
          setReviewIds(new Set(value as string[]));
          setReviewError('');
        }
      })
      .catch((failure) => {
        if (active) setReviewError(videoMessage(failure));
      });
    return () => {
      active = false;
    };
  }, [invoke, revision]);
  const rows = movies.filter(
    (item) =>
      filter === 'all' ||
      (filter === 'saved' && item.resource_count > 0) ||
      (filter === 'pending' && reviewIds.has(item.id)),
  );
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const currentPage = Math.min(page, lastPage);
  const current = movies.find((item) => item.id === selected);
  useLayoutEffect(() => {
    const row = opener.current;
    const viewport = list.current;
    if (!selected || !viewport || !row?.getClientRects().length) return;
    const bounds = viewport.getBoundingClientRect();
    const item = row.getBoundingClientRect();
    if (item.bottom > bounds.bottom) viewport.scrollTop += item.bottom - bounds.bottom;
    else if (item.top < bounds.top) viewport.scrollTop += item.top - bounds.top;
  }, [selected]);
  useLayoutEffect(() => {
    if (current || !returnFocus.current) return;
    returnFocus.current = false;
    if (list.current) list.current.scrollTop = listOffset.current;
    (opener.current?.isConnected ? opener.current : searchInput.current)?.focus({
      preventScroll: true,
    });
  }, [current]);
  useLayoutEffect(() => {
    if (!firstOnPage.current) return;
    firstOnPage.current = false;
    if (list.current) {
      list.current.scrollTop = 0;
      list.current.querySelector('button')?.focus({ preventScroll: true });
    }
  }, [currentPage]);
  function resetList() {
    setSelected('');
    setPage(0);
    if (list.current) list.current.scrollTop = 0;
  }
  function applyQuery(next: string) {
    setQuery(next);
    resetList();
  }
  function resetFilters() {
    setDraft('');
    applyQuery('');
    setFilter('all');
    searchInput.current?.focus({ preventScroll: true });
  }
  function selectMovie(item: Movie, button: HTMLButtonElement) {
    opener.current = button;
    listOffset.current = list.current?.scrollTop ?? 0;
    setSelected(item.id);
  }
  function backToList() {
    returnFocus.current = true;
    setSelected('');
  }
  function goToPage(next: number) {
    setSelected('');
    firstOnPage.current = true;
    setPage(next);
  }
  async function update(action: 'sync' | 'import') {
    if (lock.current) return;
    lock.current = true;
    setPending(action);
    setActionError('');
    setFeedback('');
    try {
      if (action === 'sync') {
        pauseSync.current = false;
        setPausing(false);
        let pages = 0;
        let changed = 0;
        do {
          const result = (await invoke('movie_library_sync')) as {
            changed: number;
            pages: number;
            complete: boolean;
            message: string;
          };
          if (!alive.current) return;
          pages += result.pages;
          changed += result.changed;
          setFeedback('本次检查 ' + pages + ' 页，更新 ' + changed + ' 项。' + result.message);
          setRevision((n) => n + 1);
          if (result.complete || result.pages === 0 || pauseSync.current) break;
          await new Promise((resolve) => setTimeout(resolve, 2400));
        } while (alive.current && !pauseSync.current);
        return;
      } else {
        const count = (await invoke('movie_library_import')) as number | null;
        if (!alive.current || count === null) return;
        setFeedback('片单处理完成，更新 ' + count + ' 项。');
      }
      setRevision((v) => v + 1);
    } catch (failure) {
      if (alive.current) setActionError(videoMessage(failure));
    } finally {
      lock.current = false;
      if (alive.current) {
        setPending('');
        setPausing(false);
      }
    }
  }
  return (
    <Dialog
      id="movie-library-dialog"
      title="电影资源库"
      eyebrow=""
      description="movie-library-criteria"
      open
      onClose={onClose}
      className="feature-dialog movie-library-dialog"
    >
      <div className={'dialog-body movie-catalog-frame' + (current ? ' has-movie-detail' : '')}>
        <div className="movie-catalog-bar">
          <p className="dialog-description" id="movie-library-criteria">
            收录 1990 年至今、豆瓣评分 8.0 分及以上的电影。
          </p>
          <button
            type="button"
            className="text-button movie-tools-toggle"
            aria-expanded={managementOpen}
            aria-controls="movie-catalog-tools"
            onClick={() => setManagementOpen((open) => !open)}
          >
            片库管理 <Icon name="arrow" />
          </button>
        </div>
        <div id="movie-catalog-tools" className="movie-catalog-tools" hidden={!managementOpen}>
          <div className="movie-actions">
            {pending === 'sync' ? (
              <button
                type="button"
                className="button outline"
                disabled={pausing}
                onClick={() => {
                  pauseSync.current = true;
                  setPausing(true);
                }}
              >
                {pausing ? '正在暂停…' : '暂停豆瓣更新'}
              </button>
            ) : (
              <button
                type="button"
                className="button outline"
                disabled={!!pending}
                onClick={() => void update('sync')}
              >
                更新豆瓣片库
              </button>
            )}
            <button
              type="button"
              className="text-button"
              title="选择本地 JSON 片单"
              disabled={!!pending}
              onClick={() => void update('import')}
            >
              导入片单
            </button>
          </div>
          <MovieBatch
            invoke={invoke}
            revision={revision}
            onRunningChange={setBatchRunning}
            onRefresh={() => setRevision((n) => n + 1)}
          />
          <MovieSearchSources invoke={invoke} onSaved={() => setRevision((n) => n + 1)} />
        </div>
        {!managementOpen && (batchRunning || pending) && (
          <p className="field-help movie-catalog-notice" role="status">
            {pending === 'sync' && '正在更新豆瓣片库…'}
            {pending === 'import' && '正在导入片单…'}
            {batchRunning && '正在批量查找资源…'}
          </p>
        )}
        {feedback && (
          <p className="field-help movie-catalog-notice" role="status">
            {feedback}
          </p>
        )}
        {actionError && (
          <p className="field-error movie-catalog-notice" role="alert">
            {actionError}
          </p>
        )}
        <div className="movie-grid movie-catalog-grid">
          <section className="movie-index movie-catalog-index" aria-label="片库列表">
            <div className="movie-catalog-filters">
              <div className="movie-catalog-query">
                <label htmlFor="movie-catalog-search" className="field-label">
                  搜索本地片库
                </label>
                <ClearableInput
                  id="movie-catalog-search"
                  className="text-input"
                  type="search"
                  data-autofocus
                  inputRef={searchInput}
                  disabled={false}
                  value={draft}
                  clearLabel="清除搜索"
                  placeholder="片名、原名、年份或豆瓣 ID"
                  onClear={() => {
                    setDraft('');
                    applyQuery('');
                  }}
                  onCompositionStart={() => {
                    composing.current = true;
                  }}
                  onCompositionEnd={(event: React.CompositionEvent<HTMLInputElement>) => {
                    composing.current = false;
                    applyQuery(event.currentTarget.value);
                  }}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                    setDraft(event.target.value);
                    if (!composing.current) applyQuery(event.target.value);
                  }}
                />
              </div>
              <div className="movie-list-head">
                <strong aria-live="polite">
                  {loading ? '正在读取…' : rows.length + ' 部影片'}
                </strong>
                <label>
                  <span className="sr-only">筛选资源状态</span>
                  <select
                    aria-label="筛选资源状态"
                    value={filter}
                    onChange={(event) => {
                      setFilter(event.target.value);
                      resetList();
                    }}
                  >
                    <option value="all">全部影片</option>
                    <option value="saved">已有资源</option>
                    <option value="pending">待确认资源</option>
                  </select>
                </label>
              </div>
            </div>
            {reviewError && filter === 'pending' && (
              <p className="field-error" role="alert">
                {reviewError}{' '}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setRevision((n) => n + 1)}
                >
                  重试读取候选
                </button>
              </p>
            )}
            {readError && (
              <p className="field-error" role="alert">
                {readError}{' '}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setRevision((n) => n + 1)}
                >
                  重试
                </button>
              </p>
            )}
            {!loading && !readError && rows.length === 0 && (
              <div className="movie-catalog-empty">
                <p>
                  {query || filter !== 'all'
                    ? '没有符合当前筛选的影片。'
                    : '本地片库为空，可更新豆瓣片库或导入片单。'}
                </p>
                {(query || filter !== 'all') && (
                  <button type="button" className="text-button" onClick={resetFilters}>
                    重置筛选
                  </button>
                )}
                {!query && filter === 'all' && !managementOpen && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setManagementOpen(true)}
                  >
                    打开片库管理
                  </button>
                )}
              </div>
            )}
            <ul ref={list} className="movie-list" aria-label="影片列表">
              {rows.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-pressed={item.id === selected}
                    disabled={query.trim() !== loadedQuery}
                    onClick={(event) => selectMovie(item, event.currentTarget)}
                  >
                    <span>
                      <strong>{item.title}</strong>
                      <small>
                        {item.year} 年
                        {item.resource_count > 0 ? ' · ' + item.resource_count + ' 个资源' : ''}
                        {reviewIds.has(item.id) && ' · 待确认'}
                      </small>
                    </span>
                    <span
                      className="movie-rating"
                      aria-label={'豆瓣 ' + (item.rating_tenths / 10).toFixed(1) + ' 分'}
                    >
                      {(item.rating_tenths / 10).toFixed(1)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {lastPage > 0 && (
              <nav className="movie-pager" aria-label="片库分页">
                <button
                  type="button"
                  className="text-button"
                  disabled={currentPage === 0}
                  onClick={() => goToPage(currentPage - 1)}
                >
                  上一页
                </button>
                <span>
                  {currentPage + 1} / {lastPage + 1}
                </span>
                <button
                  type="button"
                  className="text-button"
                  disabled={currentPage === lastPage}
                  onClick={() => goToPage(currentPage + 1)}
                >
                  下一页
                </button>
              </nav>
            )}
          </section>
          {current && (
            <div className="movie-catalog-detail" key={current.id}>
              <button type="button" className="text-button movie-back" onClick={backToList}>
                <Icon name="arrow" /> 返回片库列表
              </button>
              <div className="movie-catalog-content">
                <MovieDetail
                  movie={current}
                  cacheRevision={revision}
                  invoke={invoke}
                  start={start}
                  canStart={canStart}
                  onClose={onClose}
                  onSaved={() => setRevision((v) => v + 1)}
                  onRatingRefreshed={(id, eligible, message) => {
                    if (!alive.current) return;
                    if (!eligible) {
                      returnFocus.current = true;
                      setMovies((items) => items.filter((item) => item.id !== id));
                      setSelected((currentId) => (currentId === id ? '' : currentId));
                    }
                    setFeedback(message);
                    setRevision((v) => v + 1);
                  }}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
