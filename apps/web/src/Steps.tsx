import type { FileRef, Message, Step } from '@hermione/protocol';
import { ArrowRight, Check, ChevronDown, Download, Eye, FilePenLine, FileText, Globe, Image, Plug, Terminal, Undo2, Wrench, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { Diff } from './Diff.tsx';

const ICONS = { read: Eye, edit: FilePenLine, run: Terminal, web: Globe, connector: Plug, other: Wrench };

function Seconds({ since }: { since: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <> · {Math.max(0, Math.round((now - Date.parse(since)) / 1000))}s</>;
}

/** What she is doing, in one line; open it for her thinking and every step. */
export function Activity({ message: m }: { message: Message }) {
  const [open, setOpen] = useState(false);
  const running = m.status === 'streaming';
  const waiting = m.steps.some((s) => s.status === 'waiting');
  const active = m.steps.filter((s) => s.status === 'running');
  if (!running && !m.thinking && !m.steps.length) return null;

  const took = m.stats ? Math.round((m.steps.length ? m.stats.totalMs : (m.stats.answerMs ?? m.stats.totalMs)) / 1000) : 0;
  const steps = `${m.steps.length} ${m.steps.length === 1 ? 'step' : 'steps'}`;
  let label: string;
  if (running) label = waiting ? 'Waiting for your answer' : (active.at(-1)?.title ?? (m.text ? 'Writing' : 'Thinking'));
  else label = m.steps.length ? `Worked for ${took}s · ${steps}` : `Thought for ${took}s`;
  const details = Boolean(m.thinking || m.steps.length);

  return (
    <div className="activity-wrap">
      <button className="activity-line" aria-expanded={open} disabled={!details} onClick={() => setOpen(!open)}>
        {running && !waiting && (
          <span className="thinking-dots">
            <i />
            <i />
            <i />
          </span>
        )}
        <span>
          {label}
          {running && !waiting && <Seconds since={m.createdAt} />}
        </span>
        {details && <ChevronDown size={14} className={open ? '' : 'rotate-chevron'} />}
      </button>
      {open && (
        <div className="activity-detail">
          {m.thinking && <p className="thinking-text">{m.thinking.trim()}</p>}
          {m.steps.map((s) => (
            <StepRow key={s.id} step={s} />
          ))}
        </div>
      )}
    </div>
  );
}

const STATUS: Record<Step['status'], string> = { waiting: 'Waiting', running: 'Running', done: 'Done', failed: 'Did not work', denied: 'You said no' };

function StepRow({ step: s }: { step: Step }) {
  const Icon = ICONS[s.group];
  return (
    <details className={`step is-${s.status}`}>
      <summary>
        <Icon size={14} />
        <span className="step-title">{s.title}</span>
        {s.status === 'running' ? (
          <span className="mini-spinner" role="img" aria-label="Running" />
        ) : s.status === 'done' ? (
          <span className="step-time">{s.ms !== undefined && s.ms >= 1000 ? `${(s.ms / 1000).toFixed(1)}s` : ''}</span>
        ) : (
          <span className="step-time">{STATUS[s.status]}</span>
        )}
      </summary>
      {s.group === 'run' && s.preview && <pre className="step-output">{s.preview}</pre>}
      {s.output && (s.group === 'edit' && s.status === 'done' ? <Diff text={s.output} /> : <pre className="step-output">{s.output}</pre>)}
    </details>
  );
}

/** Asks before a step that changes something. Shows exactly what would happen. */
export function Approval({ step: s, sessionId, onError }: { step: Step; sessionId: string; onError: (m: string) => void }) {
  const [sent, setSent] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const Icon = ICONS[s.group];
  // Braces matter: newer browsers return a promise here, and React takes it for a clean-up.
  useEffect(() => {
    card.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  const decide = (decision: 'allow' | 'always' | 'deny') => {
    setSent(true);
    api.decide(sessionId, s.id, decision).catch((err: Error) => {
      setSent(false);
      onError(err.message);
    });
  };
  return (
    <div className="approval-card" role="group" aria-label={`Hermione asks: ${s.title}`} ref={card}>
      <div className="approval-header">
        <div className="approval-icon">
          <Icon size={16} />
        </div>
        <div>
          <strong>{s.title}?</strong>
          <span>{s.reason}</span>
        </div>
      </div>
      {s.preview && (s.group === 'edit' ? <Diff text={s.preview} /> : <pre className="approval-preview">{s.preview}</pre>)}
      <div className="approval-actions">
        <button disabled={sent} onClick={() => decide('allow')}>
          <Check size={13} /> Allow once
        </button>
        <button disabled={sent} onClick={() => decide('always')}>
          {s.group === 'edit' ? 'Allow all edits in this chat' : s.group === 'run' ? 'Always allow this command' : s.group === 'web' ? 'Allow this site in this chat' : s.group === 'connector' ? 'Allow this in this chat' : 'Always allow this file'}
        </button>
        <button disabled={sent} onClick={() => decide('deny')}>
          <X size={13} /> Don't allow
        </button>
      </div>
    </div>
  );
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function FileCard({ file, sessionId, onOpen }: { file: FileRef; sessionId: string; onOpen: (f: FileRef) => void }) {
  const Icon = file.kind === 'image' ? Image : FileText;
  return (
    <div className="document-card">
      <button className="document-open" disabled={file.kind === 'other'} onClick={() => onOpen(file)}>
        <span className="doc-icon">
          <Icon size={17} />
        </span>
        <span className="document-name">
          <strong>{file.name}</strong>
          <small>{size(file.size)}</small>
        </span>
        {file.kind !== 'other' && <ArrowRight size={15} />}
      </button>
      <a className="icon-button" href={api.fileUrl(sessionId, file.path, true)} download={file.name} aria-label={`Download ${file.name}`}>
        <Download size={15} />
      </a>
    </div>
  );
}

/** A picture from the chat's own folder. When it is gone, or cannot be drawn, the card says which
 * file it was. */
export function Picture(props: { file: FileRef; sessionId: string; onOpen: (f: FileRef) => void }) {
  const { file, sessionId, onOpen } = props;
  const [broken, setBroken] = useState(false);
  if (broken) return <FileCard {...props} />;
  return (
    <button className="chat-picture" title={file.name} aria-label={`Open ${file.name}`} onClick={() => onOpen(file)}>
      <img src={api.fileUrl(sessionId, file.path)} alt={file.name} onError={() => setBroken(true)} />
    </button>
  );
}

export function Changes({ message: m, sessionId, onOpen, onError }: { message: Message; sessionId: string; onOpen: (turnId: string) => void; onError: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const undone = m.changes.every((c) => c.undone);
  const commands = m.steps.some((s) => s.group === 'run' && s.status === 'done');
  const undo = async () => {
    setBusy(true);
    try {
      const { skipped } = await api.undoTurn(sessionId, m.turnId);
      if (skipped.length) setNote(`Left alone, because they were edited since: ${skipped.join(', ')}`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="files-card">
      <strong className="files-title">
        {undone ? 'Changes undone' : `${m.changes.length} ${m.changes.length === 1 ? 'file' : 'files'} changed`}
      </strong>
      {m.changes.map((c) => (
        <div key={c.path} className={`file-change ${c.undone ? 'is-undone' : ''}`}>
          <code>{c.path}</code>
          {c.created && <span>new</span>}
          {c.added + c.removed > 0 && (
            <>
              <span className="added">+{c.added}</span>
              <span className="removed">−{c.removed}</span>
            </>
          )}
        </div>
      ))}
      {note && <p className="message-note">{note}</p>}
      {!undone && (
        <div className="files-actions">
          <button className="undo-button" onClick={() => onOpen(m.turnId)}>
            <Eye size={13} /> Review
          </button>
          <button className="undo-button" disabled={busy} onClick={() => void undo()}>
            <Undo2 size={13} /> Undo
          </button>
          {commands && <span>Undo does not cover what commands changed.</span>}
        </div>
      )}
    </div>
  );
}
