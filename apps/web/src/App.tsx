import type { Endpoint, HermioneEvent, Session } from '@hermione/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, connectEvents } from './api.ts';
import { Chat } from './Chat.tsx';
import { Endpoints } from './Endpoints.tsx';

export type EventListener = (e: HermioneEvent) => void;
export type Listen = (fn: EventListener) => () => void;

/** '#/endpoints', '#/chat/<id>', or anything else for a new chat. */
function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const update = () => setHash(location.hash);
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  return hash;
}

export function App() {
  const hash = useHash();
  const sessionId = /^#\/chat\/(.+)$/.exec(hash)?.[1];
  const [sessions, setSessions] = useState<Session[]>([]);
  const [endpoints, setEndpoints] = useState<Endpoint[]>();
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string>();
  const listeners = useRef(new Set<EventListener>());

  const listen = useCallback<Listen>((fn) => {
    listeners.current.add(fn);
    return () => listeners.current.delete(fn);
  }, []);
  const fail = useCallback((e: Error) => setError(e.message), []);
  const loadSessions = useCallback(() => void api.listSessions().then(setSessions, fail), [fail]);
  const loadEndpoints = useCallback(() => void api.listEndpoints().then(setEndpoints, fail), [fail]);

  useEffect(() => {
    loadSessions();
    loadEndpoints();
    return connectEvents((e) => {
      if (e.type === 'core.ready') setError(undefined);
      if (e.type === 'session.changed' || e.type === 'core.ready') loadSessions();
      if (e.type === 'endpoint.changed' || e.type === 'core.ready') loadEndpoints();
      for (const fn of listeners.current) fn(e);
    }, setConnected);
  }, [loadSessions, loadEndpoints]);

  const remove = async (s: Session) => {
    if (!confirm(`Delete "${s.title}"? This cannot be undone.`)) return;
    try {
      await api.deleteSession(s.id);
      if (s.id === sessionId) location.hash = '#/';
      loadSessions();
    } catch (err) {
      fail(err as Error);
    }
  };

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Chats">
        <h1>Hermione</h1>
        <a className="newchat" href="#/">
          New chat
        </a>
        <ul>
          {sessions.map((s) => (
            <li key={s.id} className={s.id === sessionId ? 'active' : ''}>
              <a href={`#/chat/${s.id}`} title={s.title} aria-current={s.id === sessionId ? 'page' : undefined}>
                {s.title}
              </a>
              {s.running && <span className="busy" role="img" aria-label="Answering" />}
              <button className="quiet" aria-label={`Delete ${s.title}`} onClick={() => void remove(s)}>
                ×
              </button>
            </li>
          ))}
        </ul>
        <footer>
          <a href="#/endpoints">Model endpoints</a>
          <span className={connected ? 'dot on' : 'dot'}>{connected ? 'Connected' : 'Core not reachable'}</span>
        </footer>
      </nav>
      <div className="content">
        {error && (
          <p className="error banner" role="alert">
            {error} <button onClick={() => setError(undefined)}>Dismiss</button>
          </p>
        )}
        {hash === '#/endpoints' ? (
          <Endpoints endpoints={endpoints} refresh={loadEndpoints} onError={setError} />
        ) : (
          <Chat
            key={sessionId ?? 'new'}
            sessionId={sessionId}
            endpoint={endpoints?.find((e) => e.isDefault)}
            ready={endpoints !== undefined}
            listen={listen}
            onError={setError}
          />
        )}
      </div>
    </div>
  );
}
