import { useEffect, useState } from 'react';
import type { Invoke } from './types';
import { videoMessage } from './useVideo';

type IndexSettings = { endpoint: string; has_api_key: boolean };

export default function MovieSearchSources({
  invoke,
  onSaved,
}: {
  invoke: Invoke;
  onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<IndexSettings | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (!open) return;
    let active = true;
    setSaved(null);
    setError('');
    setStatus('');
    setKey('');
    setClearKey(false);
    invoke('movie_library_index_settings')
      .then((value) => {
        if (!active) return;
        const settings = value as IndexSettings;
        setSaved(settings);
        setEndpoint(settings.endpoint);
      })
      .catch((failure) => {
        if (active) setError(videoMessage(failure));
      });
    return () => {
      active = false;
    };
  }, [invoke, open]);

  const keepKey = saved?.has_api_key && endpoint.trim() === saved.endpoint;
  async function save(nextEndpoint: string) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const settings = (await invoke('movie_library_set_index', {
        endpoint: nextEndpoint.trim(),
        apiKey: clearKey ? '' : key.trim() || null,
      })) as IndexSettings;
      setSaved(settings);
      setEndpoint(settings.endpoint);
      setKey('');
      setClearKey(false);
      setStatus(settings.endpoint ? '已启用自定义索引。' : '已关闭自定义索引。');
      onSaved();
    } catch (failure) {
      setError(videoMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details
      className="movie-index-settings"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>搜索来源设置</summary>
      <p className="field-help">
        可添加 Jackett 或 Prowlarr 的 Torznab 源，同时检索你已配置的资源站。
      </p>
      {open && !saved && !error && (
        <p className="field-help" role="status">
          读取配置中…
        </p>
      )}
      {open && saved && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save(endpoint);
          }}
        >
          <label>
            <span className="field-label">Torznab 地址</span>
            <input
              className="text-input"
              type="url"
              value={endpoint}
              disabled={busy}
              placeholder="http://localhost:9696/1/api"
              onChange={(event) => setEndpoint(event.target.value)}
            />
          </label>
          <label>
            <span className="field-label">API Key（可选）</span>
            <input
              className="text-input"
              type="password"
              autoComplete="off"
              value={key}
              disabled={busy || clearKey}
              placeholder={keepKey ? '已保存，留空可保留' : '填写索引的 API Key'}
              onChange={(event) => setKey(event.target.value)}
            />
          </label>
          {keepKey && (
            <label>
              <input
                type="checkbox"
                checked={clearKey}
                disabled={busy}
                onChange={(event) => setClearKey(event.target.checked)}
              />{' '}
              清除已保存的 API Key
            </label>
          )}
          <div className="movie-actions">
            <button type="submit" className="button outline" disabled={busy || !endpoint.trim()}>
              保存索引
            </button>
            {saved.endpoint && (
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => void save('')}
              >
                关闭自定义索引
              </button>
            )}
          </div>
        </form>
      )}
      {error && (
        <p className="field-help" role="alert">
          {error}
        </p>
      )}
      {status && (
        <p className="field-help" role="status">
          {status}
        </p>
      )}
    </details>
  );
}
