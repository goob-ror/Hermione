import type { Endpoint, EndpointKindInput, Effort, KeyStorage, Settings as Choices, SettingsUpdate, Thinking } from '@hermione/protocol';
import { Moon, Plus, Sun } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from './api.ts';
import { Connectors, Notes, Skills } from './Extend.tsx';
import { usePreference } from './preferences.ts';

const KINDS: Array<{ value: EndpointKindInput; label: string }> = [
  { value: 'auto', label: 'Detect automatically' },
  { value: 'openai', label: 'OpenAI-compatible' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'ollama', label: 'Ollama' },
];

const EXAMPLES = [
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { name: 'Local llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1' },
  { name: 'Local Ollama', baseUrl: 'http://127.0.0.1:11434' },
];

interface SettingsProps {
  choices: Choices | undefined;
  endpoints: Endpoint[] | undefined;
  refresh: () => void;
  onError: (m: string) => void;
  theme: string;
  setTheme: (t: string) => void;
}

export function Settings({ choices, endpoints, refresh, onError, theme, setTheme }: SettingsProps) {
  const [name, setName] = usePreference('name');
  const [adding, setAdding] = useState(false);
  const [keys, setKeys] = useState<KeyStorage>();
  useEffect(() => void api.keyStorage().then(setKeys, () => undefined), [endpoints]);
  const choose = (patch: SettingsUpdate) => void api.updateSettings(patch).catch((err: Error) => onError(err.message));
  const empty = endpoints?.length === 0;

  return (
    <section className="settings-page">
      <div className="settings-intro">
        <h1>Settings</h1>
        <p>How Hermione looks and which models she uses.</p>
      </div>

      <div className="settings-block">
        <div className="settings-title">
          <h2>Models</h2>
          <p>Connect any provider. Hermione finds its models by herself.</p>
        </div>
        {endpoints?.map((ep) => (
          <Provider key={ep.id} ep={ep} onChange={refresh} onError={onError} />
        ))}
        {adding || empty ? (
          <AddProvider
            onAdded={() => {
              setAdding(false);
              refresh();
            }}
            onCancel={empty ? undefined : () => setAdding(false)}
            onError={onError}
          />
        ) : (
          <button className="add-button" onClick={() => setAdding(true)}>
            <Plus size={16} /> Add provider
          </button>
        )}
        {keys && (
          <p className={keys.locked ? 'message-note' : 'message-error'}>
            {keys.locked ? `API keys are encrypted and locked with ${keys.where}.` : `${keys.where[0]?.toUpperCase()}${keys.where.slice(1)} cannot be used, so saved API keys are unprotected or cannot be read. Start or unlock it, then restart Hermione.`}
          </p>
        )}
      </div>

      <Notes onError={onError} />
      <Connectors onError={onError} />
      <Skills onError={onError} />

      <div className="settings-block">
        <div className="settings-title">
          <h2>Appearance</h2>
        </div>
        <div className="setting-row">
          <label htmlFor="your-name">What should she call you?</label>
          <input id="your-name" value={name} maxLength={40} placeholder="Your name" onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="setting-row">
          <span>Colour theme</span>
          <button className="theme-button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
            {theme === 'dark' ? <Moon size={15} /> : <Sun size={15} />} {theme === 'dark' ? 'Dark' : 'Light'}
          </button>
        </div>
      </div>

      <div className="settings-block">
        <div className="settings-title">
          <h2>What she may do</h2>
        </div>
        <div className="setting-row">
          <label htmlFor="new-chats">New chats start with</label>
          <select id="new-chats" value={choices?.newChatMode ?? 'ask'} disabled={!choices} onChange={(e) => choose({ newChatMode: e.target.value as Choices['newChatMode'] })}>
            <option value="ask">Ask first</option>
            <option value="auto">Auto</option>
          </select>
        </div>
        <div className="setting-row">
          <label htmlFor="web-on">Use the web</label>
          <input id="web-on" type="checkbox" checked={choices?.web ?? false} disabled={!choices} onChange={(e) => choose({ web: e.target.checked })} />
        </div>
        <ul className="settings-list">
          <li>She reads files in the chat's folder and the files you attach, without asking.</li>
          <li>Ask first: she asks before she changes a file or runs a command.</li>
          <li>Auto: she edits files in the folder by herself. A quick check by the model decides about commands, and you are asked when it has doubts. Each check is a small extra request.</li>
          <li>Don't ask: can be chosen for one chat at a time, below the message box.</li>
          <li>In every mode she asks before dangerous steps, such as deleting, publishing, or opening files that may hold passwords.</li>
          <li>Web searches go to Exa, a search service. Pages are opened without your sign-ins, and your home network is off limits.</li>
          <li>Connectors are asked about like commands. Auto goes ahead with reading on this computer, and has the rest checked.</li>
          <li>She keeps notes about you by herself. Once she has read files, pages or other output in a chat, new notes follow the mode, like commands.</li>
          <li>After changing files she checks them, and runs the project's tests if there are any.</li>
          <li>File changes can be undone from the chat. What commands do cannot.</li>
          <li>Everything the model reads is sent to the provider you connected.</li>
        </ul>
      </div>
    </section>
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

function AddProvider({ onAdded, onCancel, onError }: { onAdded: () => void; onCancel?: (() => void) | undefined; onError: (m: string) => void }) {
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
    <form className="provider" onSubmit={submit}>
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
        <div className="provider-fields">
          <label>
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
      <div className="provider-actions">
        <button type="submit" className="gold-button" disabled={busy}>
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

function Provider({ ep, onChange, onError }: { ep: Endpoint; onChange: () => void; onError: (m: string) => void }) {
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
  const setDefault = (defaults: Partial<Endpoint['defaults']>) => run(() => api.updateEndpoint(ep.id, { defaults }));
  const models = ep.models.map((m) => (
    <option key={m.id} value={m.id}>
      {m.label ?? m.id}
    </option>
  ));

  return (
    <section className="provider">
      <div className="provider-head">
        <span className="provider-mark" aria-hidden="true">
          {ep.name[0]?.toUpperCase()}
        </span>
        <div>
          <strong>{ep.name}</strong>
          <span className={ep.detectError ? 'is-error' : ''}>{ep.detectError ?? `${ep.models.length} models`}</span>
        </div>
        {ep.isDefault && <span className="in-use">In use</span>}
        <button aria-expanded={editing} onClick={() => setEditing(!editing)}>
          {editing ? 'Done' : 'Edit'}
        </button>
      </div>

      {ep.models.length > 0 && (
        <div className="provider-fields">
          <label>
            Model
            <select value={ep.defaults.model ?? ''} disabled={busy} onChange={(e) => setDefault({ model: e.target.value })}>
              {!ep.defaults.model && <option value="">Pick a model</option>}
              {models}
            </select>
          </label>
          <label>
            If it is unavailable, use
            <select value={ep.defaults.fallbackModel ?? ''} disabled={busy} onChange={(e) => setDefault({ fallbackModel: e.target.value })}>
              <option value="">Nothing, show the error</option>
              {models}
            </select>
          </label>
          <label>
            Thinking
            <select value={ep.defaults.thinking} disabled={busy} onChange={(e) => setDefault({ thinking: e.target.value as Thinking })}>
              <option value="auto">Auto</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>
          </label>
          <label>
            Effort
            <select value={ep.defaults.effort} disabled={busy} onChange={(e) => setDefault({ effort: e.target.value as Effort })}>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </label>
        </div>
      )}

      {editing && (
        <div className="provider-edit">
          <p className="message-note">{ep.baseUrl}</p>
          {ep.models.length > 0 && (
            <label>
              Safety checks in Auto use
              <select value={ep.defaults.checkModel ?? ''} disabled={busy} onChange={(e) => setDefault({ checkModel: e.target.value })}>
                <option value="">The same model</option>
                {models}
              </select>
            </label>
          )}
          <form
            className="key-form"
            onSubmit={(e) => {
              e.preventDefault();
              const apiKey = newKey.trim();
              if (!apiKey) return;
              setNewKey('');
              void run(() => api.updateEndpoint(ep.id, { apiKey }));
            }}
          >
            <label>
              {ep.hasKey ? 'Replace API key' : 'API key'}
              <input type="password" autoComplete="off" value={newKey} disabled={busy} onChange={(e) => setNewKey(e.target.value)} />
            </label>
            <button type="submit" disabled={busy || !newKey.trim()}>
              Save key
            </button>
          </form>
          <div className="provider-actions">
            <button disabled={busy} onClick={() => run(() => api.detect(ep.id))}>
              {busy ? 'Working…' : 'Refresh models'}
            </button>
            {!ep.isDefault && (
              <button disabled={busy} onClick={() => run(() => api.updateEndpoint(ep.id, { isDefault: true }))}>
                Use this provider
              </button>
            )}
            {ep.hasKey && (
              <button disabled={busy} onClick={() => confirm(`Remove the key for ${ep.name}?`) && run(() => api.updateEndpoint(ep.id, { apiKey: null }))}>
                Remove key
              </button>
            )}
            <button disabled={busy} className="is-danger" onClick={() => confirm(`Remove ${ep.name}?`) && run(() => api.deleteEndpoint(ep.id))}>
              Remove provider
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
