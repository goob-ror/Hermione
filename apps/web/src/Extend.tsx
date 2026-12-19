import type { Connector, Note, Skill } from '@hermione/protocol';
import { Plus, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from './api.ts';

interface Props {
  onError: (m: string) => void;
}

/** A list the core answers every change with, and what is being done to it. */
function useList<T>(get: () => Promise<T[]>, onError: (m: string) => void) {
  const [list, setList] = useState<T[]>();
  const [busy, setBusy] = useState<string>();
  useEffect(() => void get().then(setList, (e: Error) => onError(e.message)), []);
  const run = async (what: string, work: () => Promise<T[]>): Promise<boolean> => {
    setBusy(what);
    try {
      setList(await work());
      return true;
    } catch (err) {
      onError((err as Error).message);
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  return { list, busy, run };
}

export function Connectors({ onError }: Props) {
  const { list, busy, run } = useList<Connector>(api.connectors, onError);
  const [adding, setAdding] = useState(false);
  const [source, setSource] = useState('');
  const [keys, setKeys] = useState('');
  const close = () => {
    setAdding(false);
    setSource('');
    setKeys('');
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await run('add', () => api.addConnector({ source, ...(keys.trim() ? { keys } : {}) }))) close();
  };
  const remote = /^\s*https?:/i.test(source);

  return (
    <div className="settings-block">
      <div className="settings-title">
        <h2>Connectors</h2>
        <p>Let her use other apps and services, through MCP.</p>
      </div>
      {list?.map((c) => (
        <section className="provider" key={c.id}>
          <div className="provider-head">
            <div>
              <strong>{c.name}</strong>
              <span className={c.error ? 'is-error' : ''}>{c.error ?? `${c.tools.length} ${c.tools.length === 1 ? 'tool' : 'tools'}`}</span>
            </div>
            <input type="checkbox" aria-label={`Use ${c.name}`} checked={c.enabled} disabled={busy !== undefined} onChange={(e) => void run(c.id, () => api.toggleConnector(c.id, e.target.checked))} />
          </div>
          <details>
            <summary>Details</summary>
            <p className="message-note extend-target">{c.target}</p>
            <ul className="settings-list">
              {c.tools.map((t) => (
                <li key={t.name} title={t.description}>
                  {t.name}
                </li>
              ))}
            </ul>
            <div className="provider-actions">
              <button disabled={busy !== undefined} onClick={() => void run(c.id, () => api.refreshConnector(c.id))}>
                {busy === c.id ? 'Working…' : 'Reconnect'}
              </button>
              <button disabled={busy !== undefined} className="is-danger" onClick={() => confirm(`Remove ${c.name}?`) && void run(c.id, () => api.deleteConnector(c.id))}>
                Remove
              </button>
            </div>
          </details>
        </section>
      ))}
      {adding ? (
        <form className="provider" onSubmit={(e) => void submit(e)}>
          <label>
            Address, command or JSON from its instructions
            <textarea autoFocus required rows={3} spellCheck={false} value={source} onChange={(e) => setSource(e.target.value)} placeholder="npx -y @modelcontextprotocol/server-memory" />
          </label>
          <details>
            <summary>It needs a key</summary>
            <label>
              {remote ? 'Key' : 'Keys, as NAME=value, one per line'}
              {remote ? (
                <input type="password" autoComplete="off" value={keys} onChange={(e) => setKeys(e.target.value)} />
              ) : (
                <textarea rows={2} spellCheck={false} autoComplete="off" value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="API_KEY=…" />
              )}
            </label>
          </details>
          <p className="message-note">{remote ? 'Only add services you trust: they get what she sends them.' : 'Only add programs you trust: they run with your permissions.'}</p>
          <div className="provider-actions">
            <button type="submit" className="gold-button" disabled={busy !== undefined || !source.trim()}>
              {busy === 'add' ? 'Connecting…' : 'Add'}
            </button>
            <button type="button" disabled={busy !== undefined} onClick={close}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button className="add-button" onClick={() => setAdding(true)}>
          <Plus size={16} /> Add connector
        </button>
      )}
    </div>
  );
}

const NEW = { name: '', description: '', instructions: '' };

export function Skills({ onError }: Props) {
  const { list, busy, run } = useList<Skill>(api.skills, onError);
  const [draft, setDraft] = useState<typeof NEW>();
  const set = (part: Partial<typeof NEW>) => setDraft((d) => ({ ...(d ?? NEW), ...part }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (draft && (await run('add', () => api.addSkill(draft)))) setDraft(undefined);
  };

  return (
    <div className="settings-block">
      <div className="settings-title">
        <h2>Skills</h2>
        <p>Instructions for a kind of task. She uses one when it fits, or when you write /name.</p>
      </div>
      {list?.map((s) => (
        <section className="provider" key={s.id}>
          <div className="provider-head">
            <div>
              <strong>{s.name}</strong>
              <span className="extend-about">{s.description}</span>
            </div>
            <input type="checkbox" aria-label={`Use ${s.name}`} checked={s.enabled} disabled={busy !== undefined} onChange={(e) => void run(s.id, () => api.toggleSkill(s.id, e.target.checked))} />
          </div>
          <details>
            <summary>Details</summary>
            <p>{s.description}</p>
            <p className="message-note extend-target">{s.from === 'own' ? 'To change it, edit SKILL.md in' : 'Found on this computer, in'} {s.folder}</p>
            {s.from === 'own' && (
              <div className="provider-actions">
                <button disabled={busy !== undefined} className="is-danger" onClick={() => confirm(`Delete the skill ${s.name} and its files? This cannot be undone.`) && void run(s.id, () => api.deleteSkill(s.id))}>
                  Delete
                </button>
              </div>
            )}
          </details>
        </section>
      ))}
      {draft ? (
        <form className="provider" onSubmit={(e) => void submit(e)}>
          <label>
            Name
            <input autoFocus required maxLength={64} value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="weekly-report" />
          </label>
          <label>
            When to use it
            <input required maxLength={500} value={draft.description} onChange={(e) => set({ description: e.target.value })} placeholder="When I ask for my weekly report" />
          </label>
          <label>
            What to do
            <textarea required rows={6} value={draft.instructions} onChange={(e) => set({ instructions: e.target.value })} />
          </label>
          <div className="provider-actions">
            <button type="submit" className="gold-button" disabled={busy !== undefined}>
              Add
            </button>
            <button type="button" onClick={() => setDraft(undefined)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button className="add-button" onClick={() => setDraft(NEW)}>
          <Plus size={16} /> New skill
        </button>
      )}
    </div>
  );
}

export function Notes({ onError }: Props) {
  const { list, busy, run } = useList<Note>(api.notes, onError);
  return (
    <div className="settings-block">
      <div className="settings-title">
        <h2>What she remembers</h2>
        <p>Short notes about you, for every chat. Tell her what to remember or forget. She can also search your old chats: to make her forget something said there, delete the chat too.</p>
      </div>
      {list?.length === 0 && <p className="message-note">Nothing yet.</p>}
      <ul className="note-list">
        {list?.map((n) => (
          <li key={n.id}>
            <span>{n.text}</span>
            <button aria-label={`Forget: ${n.text}`} title="Forget" disabled={busy !== undefined} onClick={() => void run(String(n.id), () => api.deleteNote(n.id))}>
              <X size={15} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
