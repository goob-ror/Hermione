import type { Endpoint, HermioneEvent, Message, SessionDetail } from '@hermione/protocol';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api } from './api.ts';
import type { Listen } from './App.tsx';
import { applyEvent } from './session-state.ts';

interface ChatProps {
  sessionId: string | undefined;
  endpoint: Endpoint | undefined;
  ready: boolean;
  listen: Listen;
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
      if (e.type === 'turn.started' || e.type === 'turn.finished') void load();
      else {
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

export function Chat({ sessionId, endpoint, ready, listen, onError }: ChatProps) {
  const { detail, load } = useSession(sessionId, listen, onError);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const running = detail?.session.running ?? false;
  const canChat = Boolean(endpoint?.defaults.model);

  // Follow the reply, unless the reader has scrolled up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [detail]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || running) return;
    setSending(true);
    atBottom.current = true;
    let created: string | undefined;
    try {
      const id = sessionId ?? (created = (await api.createSession()).id);
      await api.startTurn(id, { text });
      setDraft('');
      if (created) location.hash = `#/chat/${created}`;
      else await load();
    } catch (err) {
      onError((err as Error).message);
      if (created) await api.deleteSession(created).catch(() => undefined);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="chat">
      <div
        className="messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {!sessionId && (
          <div className="empty">
            <h2>What can I help with?</h2>
            {ready && !canChat && (
              <p>
                First, <a href="#/endpoints">add a model endpoint</a> and pick a model.
              </p>
            )}
          </div>
        )}
        {detail?.messages.map((m) => (
          <Bubble key={m.id} message={m} />
        ))}
      </div>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          aria-label="Message Hermione"
          placeholder="Message Hermione"
          rows={1}
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // isComposing: Enter is picking a word in an input method, not sending.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {running && sessionId ? (
          <button type="button" onClick={() => void api.cancelTurn(sessionId).catch((err: Error) => onError(err.message))}>
            Stop
          </button>
        ) : (
          <button type="submit" disabled={sending || !draft.trim() || !canChat}>
            Send
          </button>
        )}
      </form>
      {endpoint?.defaults.model && (
        <p className="hint under">
          {endpoint.defaults.model} on {endpoint.name}
        </p>
      )}
    </div>
  );
}

const Bubble = memo(function Bubble({ message: m }: { message: Message }) {
  if (m.role === 'user') return <div className="msg user">{m.text}</div>;
  const streaming = m.status === 'streaming';
  return (
    <article className="msg assistant">
      {m.thinking && (
        <details className="thinking">
          <summary>{streaming && !m.text ? 'Thinking…' : 'Thinking'}</summary>
          <p>{m.thinking}</p>
        </details>
      )}
      {m.text && (
        <div className="prose">
          <Markdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ href, children }) => (
                <a href={href} target="_blank" rel="noreferrer noopener">
                  {children}
                </a>
              ),
              // Loading an image would tell its server that this message was read.
              img: ({ src, alt }) => (
                <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noreferrer noopener">
                  {alt || 'Image'}
                </a>
              ),
            }}
          >
            {m.text}
          </Markdown>
        </div>
      )}
      {streaming && !m.text && !m.thinking && (
        <p className="hint" role="status">
          Waiting for the model…
        </p>
      )}
      {m.status === 'cancelled' && <p className="hint">Stopped.</p>}
      {m.error && (
        <p className="error" role="alert">
          {m.error}
        </p>
      )}
      {m.status === 'done' && m.stats && (
        <p className="hint">
          {m.model} · {(m.stats.totalMs / 1000).toFixed(1)} s
        </p>
      )}
    </article>
  );
});
