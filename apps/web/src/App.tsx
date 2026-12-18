import type { Endpoint, FileRef, HermioneEvent, Session, Settings as Choices } from '@hermione/protocol';
import { ArrowLeft, LockKeyhole, Menu, PanelRight, Plus, Search, Settings as SettingsIcon, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, connectEvents } from './api.ts';
import { Avatar, type AvatarState } from './Avatar.tsx';
import { Chat } from './Chat.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { Panel, type PanelView } from './Panel.tsx';
import { usePreference } from './preferences.ts';
import { Settings } from './Settings.tsx';

export type EventListener = (e: HermioneEvent) => void;
export type Listen = (fn: EventListener) => () => void;

const AVATAR_LABEL: Record<AvatarState, string> = {
  idle: 'Here with you',
  listening: 'Waiting for your answer',
  thinking: 'Thinking',
  speaking: 'Writing',
  happy: 'Done',
  concerned: 'Something went wrong',
};

/** '#/settings', '#/chat/<id>', or anything else for a new chat. */
function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const update = () => setHash(location.hash);
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  return hash;
}

const narrow = () => matchMedia('(max-width: 760px)').matches;

export function App() {
  const hash = useHash();
  const sessionId = /^#\/chat\/(.+)$/.exec(hash)?.[1];
  const inSettings = hash === '#/settings';
  const [sessions, setSessions] = useState<Session[]>([]);
  const [endpoints, setEndpoints] = useState<Endpoint[]>();
  const [choices, setChoices] = useState<Choices>();
  const [connected, setConnected] = useState(true);
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState('');
  const [sidebar, setSidebar] = useState(() => !narrow());
  const [panel, setPanel] = useState<PanelView>();
  const [avatar, setAvatar] = useState<AvatarState>('idle');
  const [theme, setTheme] = usePreference('theme', 'dark');
  const listeners = useRef(new Set<EventListener>());
  const searchBox = useRef<HTMLInputElement>(null);

  const listen = useCallback<Listen>((fn) => {
    listeners.current.add(fn);
    return () => listeners.current.delete(fn);
  }, []);
  const fail = useCallback((e: Error) => setError(e.message), []);
  const loadSessions = useCallback(() => void api.listSessions().then(setSessions, fail), [fail]);
  const loadEndpoints = useCallback(() => void api.listEndpoints().then(setEndpoints, fail), [fail]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const loadChoices = useCallback(() => void api.getSettings().then(setChoices, fail), [fail]);

  useEffect(() => {
    loadSessions();
    loadEndpoints();
    loadChoices();
    return connectEvents((e) => {
      if (e.type === 'core.ready') setError(undefined);
      if (e.type === 'session.changed' || e.type === 'core.ready') loadSessions();
      if (e.type === 'endpoint.changed' || e.type === 'core.ready') loadEndpoints();
      if (e.type === 'settings.changed' || e.type === 'core.ready') loadChoices();
      for (const fn of listeners.current) fn(e);
    }, setConnected);
  }, [loadSessions, loadEndpoints, loadChoices]);

  // Another chat or page: what the panel showed belongs to the old one.
  useEffect(() => {
    setPanel(undefined);
    setAvatar('idle');
    if (narrow()) setSidebar(false);
  }, [hash]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        location.hash = '#/';
      } else if ((e.ctrlKey || e.metaKey) && e.key === '/') {
        e.preventDefault();
        setSidebar(true);
        requestAnimationFrame(() => searchBox.current?.focus());
      } else if (e.key === 'Escape') {
        setPanel(undefined);
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const remove = async (s: Session) => {
    if (!confirm(`Delete "${s.title}"? This cannot be undone. Files in its folder stay.`)) return;
    try {
      await api.deleteSession(s.id);
      if (s.id === sessionId) location.hash = '#/';
      loadSessions();
    } catch (err) {
      fail(err as Error);
    }
  };

  const openFile = useCallback((file: FileRef) => setPanel({ tab: 'document', file }), []);
  const openChanges = useCallback((turnId: string) => setPanel((p) => ({ ...p, tab: 'changes', turnId })), []);

  const current = sessions.find((s) => s.id === sessionId);
  const found = sessions.filter((s) => s.title.toLowerCase().includes(search.trim().toLowerCase()));
  const today = new Date().toDateString();
  const groups = [
    { label: 'Today', items: found.filter((s) => new Date(s.updatedAt).toDateString() === today) },
    { label: 'Earlier', items: found.filter((s) => new Date(s.updatedAt).toDateString() !== today) },
  ].filter((g) => g.items.length);

  return (
    <div className="app-shell">
      <nav className={`sidebar ${sidebar ? '' : 'sidebar-hidden'}`} aria-label="Chats" inert={!sidebar}>
        <div className="brand-row">
          <Avatar state={avatar} />
          <div className="brand-copy">
            <span className="brand-name">Hermione</span>
            <span className={`brand-status ${connected ? '' : 'is-offline'}`} role="status">
              <i /> {connected ? AVATAR_LABEL[avatar] : 'Not connected'}
            </span>
          </div>
          <button className="icon-button sidebar-collapse" aria-label="Hide the sidebar" onClick={() => setSidebar(false)}>
            <ArrowLeft />
          </button>
        </div>
        <a className="new-chat" href="#/">
          <Plus size={17} /> <span>New chat</span>
          <kbd>Ctrl K</kbd>
        </a>
        <label className="search-box">
          <Search size={15} />
          <input ref={searchBox} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search chats" aria-label="Search chats" />
          <kbd>Ctrl /</kbd>
        </label>
        <div className="side-section history-section">
          <div className="history-list">
            {groups.map((g) => (
              <section key={g.label}>
                <h2 className="section-label">{g.label}</h2>
                {g.items.map((s) => (
                  <div key={s.id} className={`history-item ${s.id === sessionId ? 'selected' : ''}`}>
                    <a href={`#/chat/${s.id}`} title={s.title} aria-current={s.id === sessionId ? 'page' : undefined}>
                      {s.title}
                    </a>
                    {s.running && <span className="history-busy" role="img" aria-label="Answering" />}
                    <button className="tiny-icon history-delete" aria-label={`Delete ${s.title}`} onClick={() => void remove(s)}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </section>
            ))}
            {!groups.length && <p className="history-empty">{search ? 'No chats with that name.' : 'Your chats will appear here.'}</p>}
          </div>
        </div>
        <div className="sidebar-bottom">
          <div className="privacy-note">
            <LockKeyhole size={14} />
            <span>Chats are saved on this computer. Messages go to the model you choose.</span>
          </div>
          <a className={`side-link ${inSettings ? 'selected' : ''}`} href="#/settings">
            <SettingsIcon size={16} /> Settings
          </a>
        </div>
      </nav>
      {sidebar && <button className="mobile-sidebar-backdrop" aria-label="Close the sidebar" onClick={() => setSidebar(false)} />}

      <main className="main-column">
        <header className="topbar">
          <div className="topbar-left">
            {!sidebar && (
              <button className="icon-button" aria-label="Show the sidebar" onClick={() => setSidebar(true)}>
                <Menu size={18} />
              </button>
            )}
            <span className="chat-title">{inSettings ? 'Settings' : (current?.title ?? 'New chat')}</span>
          </div>
          {sessionId && (
            <button
              className={`icon-button panel-toggle ${panel ? 'control-active' : ''}`}
              aria-label={panel ? 'Close the side panel' : 'Open the side panel'}
              aria-expanded={Boolean(panel)}
              onClick={() => setPanel(panel ? undefined : { tab: 'document' })}
            >
              <PanelRight size={17} />
            </button>
          )}
        </header>
        {!connected && <p className="banner">Hermione's core is not running. This page reconnects by itself when it is back.</p>}
        {error && (
          <p className="banner is-error" role="alert">
            <span>{error}</span>
            <button onClick={() => setError(undefined)}>Dismiss</button>
          </p>
        )}
        <ErrorBoundary key={hash}>
        {inSettings ? (
          <Settings choices={choices} endpoints={endpoints} refresh={loadEndpoints} onError={setError} theme={theme} setTheme={setTheme} />
        ) : (
          <Chat
            key={sessionId ?? 'new'}
            sessionId={sessionId}
            sessions={sessions}
            endpoint={endpoints?.find((e) => e.isDefault)}
            choices={choices}
            ready={endpoints !== undefined}
            listen={listen}
            avatar={avatar}
            onAvatar={setAvatar}
            onOpenFile={openFile}
            onOpenChanges={openChanges}
            onError={setError}
          />
        )}
        </ErrorBoundary>
      </main>
      {panel && sessionId && (
        <ErrorBoundary key={panel.file?.path ?? panel.tab}>
          <Panel view={panel} sessionId={sessionId} onView={setPanel} onClose={() => setPanel(undefined)} />
        </ErrorBoundary>
      )}
    </div>
  );
}
