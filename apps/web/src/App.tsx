import type { Effort, Endpoint, EndpointKindInput, Thinking } from '@hermione/protocol';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, connectEvents } from './api.ts';

const KINDS: Array<{ value: EndpointKindInput; label: string }> = [
  { value: 'auto', label: 'Detect automatically' },
  { value: 'openai', label: 'OpenAI-compatible' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'ollama', label: 'Ollama' },
];

const EXAMPLES = [
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { name: 'Anthropic', baseUrl: 'https://api.anthropic.com' },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { name: 'Local llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1' },
  { name: 'Local Ollama', baseUrl: 'http://127.0.0.1:11434' },
];

export function App() {
  const [endpoints, setEndpoints] = useState<Endpoint[]>();
  const [adding, setAdding] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string>();

  const refresh = useCallback(() => {
    api.listEndpoints().then(setEndpoints, (e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    refresh();
    return connectEvents(
      (e) => {
        if (e.type === 'endpoint.changed' || e.type === 'core.ready') refresh();
      },
      setConnected,
    );
  }, [refresh]);

  return (
    <main>
      <header>
        <h1>Hermione</h1>
        <span className={connected ? 'dot on' : 'dot'}>{connected ? 'Core connected' : 'Core not reachable'}</span>
      </header>
      {error && (
        <p className="error" role="alert">
          {error} <button onClick={() => (setError(undefined), refresh())}>Retry</button>
        </p>
      )}
      <div className="row between title">
        <h2>Model endpoints</h2>
        {!adding && endpoints && endpoints.length > 0 && <button onClick={() => setAdding(true)}>Add endpoint</button>}
      </div>
      {endpoints && (adding || endpoints.length === 0) && (
        <AddEndpoint
          onAdded={() => {
            setAdding(false);
            refresh();
          }}
          onCancel={endpoints.length > 0 ? () => setAdding(false) : undefined}
          onError={setError}
        />
      )}
      {endpoints?.map((ep) => (
        <EndpointCard key={ep.id} ep={ep} onChange={refresh} onError={setError} />
      ))}
    </main>
  );
}

/** A readable name from the address, for when the user does not type one. */
function nameFromUrl(url: string): string {
  try {
    return new URL(url).host.slice(0, 80);
  } catch {
    return url.slice(0, 80);
  }
}

function AddEndpoint({ onAdded, onCancel, onError }: { onAdded: () => void; onCancel?: (() => void) | undefined; onError: (m: string) => void }) {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [kind, setKind] = useState<EndpointKindInput>('auto');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const url = baseUrl.trim();
      await api.createEndpoint({ name: name.trim() || nameFromUrl(url), baseUrl: url, kind, ...(apiKey ? { apiKey } : {}) });
      onAdded();
    } catch (err) {
      onError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <form className="card" onSubmit={submit}>
      <label>
        Address
        <input autoFocus value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required placeholder="https://api.example.com/v1" list="examples" />
        <datalist id="examples">
          {EXAMPLES.map((x) => (
            <option key={x.baseUrl} value={x.baseUrl}>
              {x.name}
            </option>
          ))}
        </datalist>
      </label>
      <label>
        API key (leave empty for local servers)
        <input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
      </label>
      <details>
        <summary>More options</summary>
        <div className="row">
          <label className="grow">
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="Taken from the address" />
          </label>
          <label>
            Type
            <select value={kind} onChange={(e) => setKind(e.target.value as EndpointKindInput)}>
              {KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </details>
      <div className="row">
        <button type="submit" disabled={busy}>
          {busy ? 'Finding models…' : 'Add'}
        </button>
        {onCancel && (
          <button type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function EndpointCard({ ep, onChange, onError }: { ep: Endpoint; onChange: () => void; onError: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [newKey, setNewKey] = useState('');

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      onChange();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <div className="row between">
        <div>
          <strong>{ep.name}</strong> {ep.isDefault && <span className="badge">default</span>}
          {ep.detectError ? <p className="error">{ep.detectError}</p> : <p className="hint">{ep.models.length} models</p>}
        </div>
        <button aria-expanded={editing} onClick={() => setEditing(!editing)}>
          {editing ? 'Done' : 'Edit'}
        </button>
      </div>

      {ep.models.length > 0 && (
        <div className="row">
          <label className="grow">
            Model
            <select value={ep.defaults.model ?? ''} disabled={busy} onChange={(e) => run(() => api.updateEndpoint(ep.id, { defaults: { model: e.target.value } }))}>
              {ep.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label ?? m.id}
                </option>
              ))}
            </select>
          </label>
          <label>
            Thinking
            <select value={ep.defaults.thinking} disabled={busy} onChange={(e) => run(() => api.updateEndpoint(ep.id, { defaults: { thinking: e.target.value as Thinking } }))}>
              <option value="auto">Auto</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>
          </label>
          <label>
            Effort
            <select value={ep.defaults.effort} disabled={busy} onChange={(e) => run(() => api.updateEndpoint(ep.id, { defaults: { effort: e.target.value as Effort } }))}>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </label>
        </div>
      )}

      {editing && (
        <div className="edit">
          <p className="hint">{ep.baseUrl}</p>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              const apiKey = newKey.trim();
              if (!apiKey) return;
              setNewKey('');
              void run(() => api.updateEndpoint(ep.id, { apiKey }));
            }}
          >
            <label className="grow">
              {ep.hasKey ? 'Replace API key' : 'API key'}
              <input type="password" autoComplete="off" value={newKey} disabled={busy} onChange={(e) => setNewKey(e.target.value)} />
            </label>
            <button type="submit" disabled={busy || !newKey.trim()}>
              Save key
            </button>
          </form>
          <div className="row">
            <button disabled={busy} onClick={() => run(() => api.detect(ep.id))}>
              {busy ? 'Working…' : 'Refresh models'}
            </button>
            {!ep.isDefault && (
              <button disabled={busy} onClick={() => run(() => api.updateEndpoint(ep.id, { isDefault: true }))}>
                Make default
              </button>
            )}
            {ep.hasKey && (
              <button disabled={busy} onClick={() => confirm(`Remove the key for ${ep.name}?`) && run(() => api.updateEndpoint(ep.id, { apiKey: null }))}>
                Remove key
              </button>
            )}
            <button disabled={busy} className="danger" onClick={() => confirm(`Remove ${ep.name}?`) && run(() => api.deleteEndpoint(ep.id))}>
              Remove endpoint
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
