import type { Endpoint, FileRef, HermioneEvent, Message, PermissionMode, Session, SessionDetail, Settings } from '@hermione/protocol';
import { ArrowDown, ArrowRight, ChevronRight, FileText, FolderSearch, MessageCircle, PenLine, Table2 } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import type { Listen } from './App.tsx';
import { Avatar, type AvatarState } from './Avatar.tsx';
import { Composer } from './Composer.tsx';
import { Prose } from './Prose.tsx';
import { Answered, Question } from './Question.tsx';
import { usePreference } from './preferences.ts';
import { applyEvent } from './session-state.ts';
import { Activity, Approval, Changes, FileCard, Picture } from './Steps.tsx';

const SUGGESTIONS = [
  { icon: PenLine, text: 'Help me shape an idea into a clear first draft' },
  { icon: FolderSearch, text: 'Look through my folder and explain what is in it' },
  { icon: FileText, text: 'Make a Word document about ' },
  { icon: Table2, text: 'Make a spreadsheet to keep track of ' },
];

interface ChatProps {
  sessionId: string | undefined;
  sessions: Session[];
  endpoint: Endpoint | undefined;
  choices: Settings | undefined;
  ready: boolean;
  listen: Listen;
  avatar: AvatarState;
  onAvatar: (s: AvatarState) => void;
  onOpenFile: (f: FileRef) => void;
  onOpenChanges: (turnId: string) => void;
  onError: (m: string) => void;
}

/** A session that follows the core: a snapshot, then live events on top of it. */
function useSession(sessionId: string | undefined, listen: Listen, onError: (m: string) => void) {
  const [detail, setDetail] = useState<SessionDetail>();
  const request = useRef(0);
  /** Events that arrived while a snapshot was loading; they may be newer than it. */
  const waiting = useRef<HermioneEvent[]>(undefined);

  const load = useCallback(async () => {
    if (!sessionId) return;
    const mine = ++request.current;
    waiting.current = [];
    try {
      const snapshot = await api.getSession(sessionId);
      if (mine !== request.current) return;
      setDetail(waiting.current.reduce(applyEvent, snapshot));
      waiting.current = undefined;
    } catch (err) {
      if (mine === request.current) onError((err as Error).message);
    }
  }, [sessionId, onError]);

  useEffect(() => {
    void load();
    const stop = listen((e) => {
      if (e.type === 'core.ready') void load();
      if (e.sessionId !== sessionId) return;
      if (e.type === 'turn.started' || e.type === 'turn.finished' || e.type === 'session.changed') {
        void load();
      } else {
        waiting.current?.push(e);
        setDetail((d) => d && applyEvent(d, e));
      }
    });
    return () => {
      request.current++;
      stop();
    };
  }, [load, listen, sessionId]);

  return { detail, load };
}

function avatarFor(detail: SessionDetail | undefined): AvatarState {
  const last = detail?.messages.at(-1);
  if (!last || last.role === 'user') return 'idle';
  if (last.steps.some((s) => s.status === 'waiting')) return 'listening';
  if (last.status === 'streaming') return last.text && !last.steps.some((s) => s.status === 'running') ? 'speaking' : 'thinking';
  return last.status === 'failed' ? 'concerned' : 'idle';
}

export function Chat({ sessionId, sessions, endpoint, choices, ready, listen, avatar, onAvatar, onOpenFile, onOpenChanges, onError }: ChatProps) {
  const { detail, load } = useSession(sessionId, listen, onError);
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [folder, setFolder] = useState('');
  const [mode, setMode] = useState<PermissionMode>();
  const [sending, setSending] = useState(false);
  const [following, setFollowing] = useState(true);
  const [name] = usePreference('name');
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const running = detail?.session.running ?? false;
  const canChat = Boolean(endpoint?.defaults.model);

  // ---- Avatar: follows the reply, and is pleased for a moment when it is done ---------------
  const mood = avatarFor(detail);
  const wasRunning = useRef(false);
  useEffect(() => {
    const finished = wasRunning.current && !running && mood === 'idle' && detail?.messages.at(-1)?.status === 'done';
    wasRunning.current = running;
    onAvatar(finished ? 'happy' : mood);
    if (!finished) return;
    const timer = setTimeout(() => onAvatar('idle'), 4000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mood, running]);

  // Follow the reply, unless the reader has scrolled up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [detail, following]);

  const send = async () => {
    const text = draft.trim() || (files.length ? 'Please look at the attached files.' : '');
    if (!text || sending || running || !canChat) return;
    setSending(true);
    setFollowing(true);
    let created: string | undefined;
    try {
      const id = sessionId ?? (created = (await api.createSession()).id);
      if (created && (folder || mode)) await api.updateSession(id, { ...(folder ? { folder } : {}), ...(mode ? { mode } : {}) });
      const sent = await Promise.all(files.map((f) => api.upload(id, f)));
      await api.startTurn(id, { text, ...(sent.length ? { files: sent.map((f) => f.path) } : {}) });
      setDraft('');
      setFiles([]);
      if (created) location.hash = `#/chat/${created}`;
      else await load();
    } catch (err) {
      onError((err as Error).message);
      if (created) await api.deleteSession(created).catch(() => undefined);
    } finally {
      setSending(false);
    }
  };

  const changeFolder = async (next: string) => {
    if (!sessionId) return setFolder(next);
    await api.updateSession(sessionId, { folder: next });
  };

  const changeMode = (next: PermissionMode) => {
    if (next === 'off' && !confirm('Turn off asking for this chat?\n\nHermione will change files, run commands and open web addresses by herself. Only steps that look dangerous still ask. Undo does not cover what commands do.')) return;
    if (!sessionId) return setMode(next);
    api.updateSession(sessionId, { mode: next }).then(load, (err: Error) => onError(err.message));
  };

  const composer = (
    <Composer
      input={input}
      welcome={!sessionId}
      draft={draft}
      onDraft={setDraft}
      files={files}
      onFiles={setFiles}
      folder={detail?.session.folder ?? folder}
      onFolder={changeFolder}
      mode={detail?.session.mode ?? mode ?? choices?.newChatMode ?? 'ask'}
      onMode={changeMode}
      web={choices?.web ?? false}
      onWeb={(web) => void api.updateSettings({ web }).catch((err: Error) => onError(err.message))}
      endpoint={endpoint}
      running={running}
      canSend={!sending && canChat && Boolean(draft.trim() || files.length)}
      onSend={() => void send()}
      onStop={() => sessionId && void api.cancelTurn(sessionId).catch((err: Error) => onError(err.message))}
      onError={onError}
    />
  );

  if (!sessionId) {
    const hour = new Date().getHours();
    const greeting = hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    const recent = sessions.slice(0, 3);
    return (
      <section className="welcome-view">
        <div className="welcome-center">
          <Avatar state={avatar} large />
          <h1>
            {greeting}
            {name && `, ${name}`}
            <span>.</span>
          </h1>
          <p className="welcome-subtitle">What would you like to work on?</p>
          {ready && !canChat && (
            <p className="welcome-setup">
              First, <a href="#/settings">connect a model</a>.
            </p>
          )}
          {composer}
          <div className="suggestion-grid">
            {SUGGESTIONS.map(({ icon: Icon, text }) => (
              <button
                key={text}
                className="suggestion"
                onClick={() => {
                  setDraft(text);
                  input.current?.focus();
                }}
              >
                <Icon size={16} />
                <span>{text.endsWith(' ') ? `${text.trim()}…` : text}</span>
                <ArrowRight size={14} className="suggestion-arrow" />
              </button>
            ))}
          </div>
          {recent.length > 0 && (
            <div className="welcome-recent">
              <h2 className="recent-heading">Recent chats</h2>
              <div className="recent-chats">
                {recent.map((s) => (
                  <a key={s.id} href={`#/chat/${s.id}`}>
                    <span className="recent-icon">
                      <MessageCircle size={15} />
                    </span>
                    <span>
                      <strong>{s.title}</strong>
                      <small>{new Date(s.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</small>
                    </span>
                    <ChevronRight size={15} />
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="conversation-layout">
      <div
        className="conversation-scroll"
        ref={scroller}
        // A picture that has just arrived makes the page longer.
        onLoadCapture={(e) => {
          if (following) e.currentTarget.scrollTop = e.currentTarget.scrollHeight;
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
        }}
      >
        <div className="conversation">
          {detail?.messages.map((m, i) => (
            <MessageRow
              key={m.id}
              message={m}
              sessionId={sessionId}
              avatar={i === detail.messages.length - 1 ? avatar : 'idle'}
              onOpenFile={onOpenFile}
              onOpenChanges={onOpenChanges}
              onError={onError}
            />
          ))}
        </div>
      </div>
      <div className="composer-dock">
        {!following && (
          <button className="jump-latest" onClick={() => setFollowing(true)}>
            <ArrowDown size={14} /> Jump to latest
          </button>
        )}
        {composer}
      </div>
    </section>
  );
}

interface RowProps {
  message: Message;
  sessionId: string;
  avatar: AvatarState;
  onOpenFile: (f: FileRef) => void;
  onOpenChanges: (turnId: string) => void;
  onError: (m: string) => void;
}

/** Memoised: while one reply streams, the rest of the conversation is not drawn again. */
const MessageRow = memo(function MessageRow({ message: m, sessionId, avatar, onOpenFile, onOpenChanges, onError }: RowProps) {
  if (m.role === 'user') {
    return (
      <div className="message-row user">
        <div className="message-content">
          <div className="user-bubble">{m.text}</div>
          {m.files.length > 0 && (
            <div className="user-files">
              {m.files.map((f) => (f.kind === 'image' ? <Picture key={f.path} file={f} sessionId={sessionId} onOpen={onOpenFile} /> : <FileCard key={f.path} file={f} sessionId={sessionId} onOpen={onOpenFile} />))}
            </div>
          )}
        </div>
      </div>
    );
  }
  const streaming = m.status === 'streaming';
  // A file saved twice in one turn is one file.
  const made = [...new Map(m.steps.filter((s) => s.group === 'edit' || s.group === 'web').flatMap((s) => s.files ?? []).map((f) => [f.path, f])).values()].filter(
    (f) => !m.changes.find((c) => c.path === f.path)?.undone,
  );
  return (
    <article className="message-row assistant">
      <Avatar state={avatar} />
      <div className="message-content">
        <Activity message={m} />
        {m.steps
          .filter((s) => s.question && s.status === 'done')
          .map((s) => (
            <Answered key={s.id} step={s} />
          ))}
        {m.text && <Prose text={m.text} streaming={streaming} />}
        {made.map((f) => (f.kind === 'image' ? <Picture key={`${f.path} ${f.size}`} file={f} sessionId={sessionId} onOpen={onOpenFile} /> : <FileCard key={f.path} file={f} sessionId={sessionId} onOpen={onOpenFile} />))}
        {/* Last, because it is what she is waiting for. */}
        {m.steps
          .filter((s) => s.status === 'waiting')
          .map((s) => (s.question ? <Question key={s.id} step={s} sessionId={sessionId} onError={onError} /> : <Approval key={s.id} step={s} sessionId={sessionId} onError={onError} />))}
        {!streaming && m.changes.length > 0 && <Changes message={m} sessionId={sessionId} onOpen={onOpenChanges} onError={onError} />}
        {m.status === 'cancelled' && <p className="message-note">Stopped.</p>}
        {m.error && (
          <p className={m.status === 'failed' ? 'message-error' : 'message-note'} role={m.status === 'failed' ? 'alert' : undefined}>
            {m.error}
          </p>
        )}
        {m.status === 'done' && m.stats && (
          <p className="message-meta">
            {m.model} · {(m.stats.totalMs / 1000).toFixed(1)} s
          </p>
        )}
      </div>
    </article>
  );
});
