import type { Endpoint, PermissionMode } from '@hermione/protocol';
import { Folder, Globe, Paperclip, Send, ShieldCheck, ShieldOff, Sparkles, Square, X } from 'lucide-react';
import { useState, type RefObject } from 'react';
import { api } from './api.ts';

interface ComposerProps {
  input: RefObject<HTMLTextAreaElement | null>;
  welcome: boolean;
  draft: string;
  onDraft: (v: string) => void;
  files: File[];
  onFiles: (f: File[]) => void;
  folder: string;
  onFolder: (path: string) => Promise<void>;
  mode: PermissionMode;
  onMode: (m: PermissionMode) => void;
  web: boolean;
  onWeb: (on: boolean) => void;
  endpoint: Endpoint | undefined;
  running: boolean;
  canSend: boolean;
  onSend: () => void;
  onStop: () => void;
  onError: (m: string) => void;
}

const MAX_FILES = 20;
const MAX_BYTES = 50 * 1024 * 1024;

export function Composer(p: ComposerProps) {
  const [dropping, setDropping] = useState(false);

  const attach = (list: Iterable<File>) => {
    const next = [...p.files, ...list];
    const large = next.find((f) => f.size > MAX_BYTES);
    if (large) return p.onError(`${large.name} is larger than 50 MB.`);
    if (next.length > MAX_FILES) return p.onError(`You can attach up to ${MAX_FILES} files.`);
    p.onFiles(next);
  };

  return (
    <div className="composer-area">
      <form
        className={`composer ${p.welcome ? 'composer-welcome' : ''} ${dropping ? 'is-dropping' : ''}`}
        onSubmit={(e) => {
          e.preventDefault();
          p.onSend();
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={() => setDropping(false)}
        onDrop={(e) => {
          setDropping(false);
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          attach(e.dataTransfer.files);
        }}
      >
        {p.files.length > 0 && (
          <div className="attachments">
            {p.files.map((f, i) => (
              <span key={`${f.name}-${i}`} className="attachment">
                <span>{f.name}</span>
                <button type="button" aria-label={`Remove ${f.name}`} onClick={() => p.onFiles(p.files.filter((_, at) => at !== i))}>
                  <X size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={p.input}
          rows={p.welcome ? 2 : 1}
          autoFocus
          value={p.draft}
          placeholder="Talk to Hermione…"
          aria-label="Message Hermione"
          onChange={(e) => p.onDraft(e.target.value)}
          onPaste={(e) => {
            if (!e.clipboardData.files.length) return;
            e.preventDefault();
            attach(e.clipboardData.files);
          }}
          onKeyDown={(e) => {
            // isComposing: Enter is picking a word in an input method, not sending.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              p.onSend();
            }
          }}
        />
        <div className="composer-actions">
          <label className="icon-button attach-button" title="Attach files">
            <Paperclip size={17} />
            <span className="sr-only">Attach files</span>
            <input
              type="file"
              multiple
              className="sr-only"
              onChange={(e) => {
                attach(e.target.files ?? []);
                e.target.value = '';
              }}
            />
          </label>
          {p.running ? (
            <button type="button" className="send-button stop-button" onClick={p.onStop}>
              <Square size={12} fill="currentColor" /> Stop
            </button>
          ) : (
            <button type="submit" className="send-button" disabled={!p.canSend}>
              <Send size={15} /> Send
            </button>
          )}
        </div>
      </form>
      <div className="composer-controls">
        {p.endpoint && p.endpoint.models.length > 0 && <ModelControls endpoint={p.endpoint} onError={p.onError} />}
        <label className={`quiet-select ${p.mode === 'off' ? 'is-risky' : ''}`} title="When she asks before acting, in this chat">
          {p.mode === 'off' ? <ShieldOff size={13} /> : <ShieldCheck size={13} />}
          <span className="sr-only">Permissions</span>
          <select value={p.mode} onChange={(e) => p.onMode(e.target.value as PermissionMode)}>
            <option value="ask">Ask first</option>
            <option value="auto">Auto</option>
            <option value="off">Don't ask</option>
          </select>
        </label>
        <span className="control-divider" />
        <button className={`web-button ${p.web ? 'is-on' : ''}`} aria-pressed={p.web} title={p.web ? 'She may search and open the web' : 'She cannot use the web'} onClick={() => p.onWeb(!p.web)}>
          <Globe size={13} /> {p.web ? 'Web on' : 'Web off'}
        </button>
        <span className="control-divider" />
        <FolderControl folder={p.folder} disabled={p.running} onFolder={p.onFolder} onError={p.onError} />
      </div>
    </div>
  );
}

/** The model and how hard it thinks. These are the defaults, so every chat uses them. */
function ModelControls({ endpoint, onError }: { endpoint: Endpoint; onError: (m: string) => void }) {
  const { model, thinking, effort } = endpoint.defaults;
  const save = (defaults: Partial<Endpoint['defaults']>) => void api.updateEndpoint(endpoint.id, { defaults }).catch((err: Error) => onError(err.message));
  return (
    <>
      <label className="quiet-select" title="Model, for all chats">
        <Sparkles size={13} />
        <span className="sr-only">Model</span>
        <select value={model ?? ''} onChange={(e) => save({ model: e.target.value })}>
          {!model && <option value="">Pick a model</option>}
          {endpoint.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label ?? m.id}
            </option>
          ))}
        </select>
      </label>
      <span className="control-divider" />
      <label className="quiet-select" title="Thinking, for all chats">
        <span className="sr-only">Thinking</span>
        <select
          value={thinking === 'on' ? effort : thinking}
          onChange={(e) => {
            const v = e.target.value;
            save(v === 'auto' || v === 'off' ? { thinking: v } : { thinking: 'on', effort: v as 'low' | 'medium' | 'high' });
          }}
        >
          <option value="auto">Thinking: auto</option>
          <option value="off">Thinking: off</option>
          <option value="low">Thinking: low</option>
          <option value="medium">Thinking: medium</option>
          <option value="high">Thinking: high</option>
        </select>
      </label>
      <span className="control-divider" />
    </>
  );
}

function FolderControl({ folder, disabled, onFolder, onError }: { folder: string; disabled: boolean; onFolder: (path: string) => Promise<void>; onError: (m: string) => void }) {
  const [editing, setEditing] = useState<string>();
  // A browser page cannot learn the real path of a folder, so it has to be typed or pasted.
  if (editing !== undefined) {
    return (
      <form
        className="folder-form"
        onSubmit={(e) => {
          e.preventDefault();
          onFolder(editing.trim()).then(
            () => setEditing(undefined),
            (err: Error) => onError(err.message),
          );
        }}
        onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setEditing(undefined))}
      >
        <input autoFocus aria-label="Folder path" value={editing} onChange={(e) => setEditing(e.target.value)} placeholder="Full path, or empty for Hermione's own folder" />
        <button type="submit">Use</button>
        <button type="button" onClick={() => setEditing(undefined)}>
          Cancel
        </button>
      </form>
    );
  }
  const own = !folder || /[\\/]workspace$/.test(folder);
  return (
    <button className="folder-button" disabled={disabled} title={folder ? `Hermione works in ${folder}` : 'The folder Hermione works in'} onClick={() => setEditing(own ? '' : folder)}>
      <Folder size={13} /> <span>{own ? "Hermione's folder" : folder.split(/[\\/]/).filter(Boolean).at(-1)}</span>
    </button>
  );
}
