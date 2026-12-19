import type { ApiError, Connector, ConnectorAdd, Skill, SkillAdd, Endpoint, EndpointCreate, EndpointUpdate, HermioneEvent, KeyStorage, Note, ApprovalDecision, FileDiff, FileRef, FileText, Session, SessionDetail, SessionUpdate, Settings, SettingsUpdate, TurnAccepted, TurnStart, UndoResult } from '@hermione/protocol';
import { WS_PROTOCOL } from '@hermione/protocol';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    ...(body instanceof File
      ? { body, headers: { 'content-type': 'application/octet-stream' } }
      : body
        ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
        : {}),
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as T | ApiError;
  if (!res.ok) {
    const err = data as ApiError;
    throw new Error(err.message ?? `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  listEndpoints: () => call<Endpoint[]>('GET', '/v1/endpoints'),
  createEndpoint: (body: EndpointCreate) => call<Endpoint>('POST', '/v1/endpoints', body),
  updateEndpoint: (id: string, body: EndpointUpdate) => call<Endpoint>('PATCH', `/v1/endpoints/${id}`, body),
  deleteEndpoint: (id: string) => call<void>('DELETE', `/v1/endpoints/${id}`),
  detect: (id: string) => call<Endpoint>('POST', `/v1/endpoints/${id}/detect`),
  keyStorage: () => call<KeyStorage>('GET', '/v1/key-storage'),
  getSettings: () => call<Settings>('GET', '/v1/settings'),
  updateSettings: (body: SettingsUpdate) => call<Settings>('PATCH', '/v1/settings', body),
  connectors: () => call<Connector[]>('GET', '/v1/connectors'),
  addConnector: (body: ConnectorAdd) => call<Connector[]>('POST', '/v1/connectors', body),
  toggleConnector: (id: string, enabled: boolean) => call<Connector[]>('PATCH', `/v1/connectors/${id}`, { enabled }),
  refreshConnector: (id: string) => call<Connector[]>('POST', `/v1/connectors/${id}/refresh`),
  deleteConnector: (id: string) => call<Connector[]>('DELETE', `/v1/connectors/${id}`),
  skills: () => call<Skill[]>('GET', '/v1/skills'),
  addSkill: (body: SkillAdd) => call<Skill[]>('POST', '/v1/skills', body),
  toggleSkill: (id: string, enabled: boolean) => call<Skill[]>('PATCH', `/v1/skills/${id}`, { enabled }),
  deleteSkill: (id: string) => call<Skill[]>('DELETE', `/v1/skills/${id}`),
  notes: () => call<Note[]>('GET', '/v1/notes'),
  deleteNote: (id: number) => call<Note[]>('DELETE', `/v1/notes/${id}`),
  listSessions: () => call<Session[]>('GET', '/v1/sessions'),
  createSession: () => call<Session>('POST', '/v1/sessions'),
  getSession: (id: string) => call<SessionDetail>('GET', `/v1/sessions/${encodeURIComponent(id)}`),
  deleteSession: (id: string) => call<void>('DELETE', `/v1/sessions/${id}`),
  startTurn: (id: string, body: TurnStart) => call<TurnAccepted>('POST', `/v1/sessions/${id}/turns`, body),
  cancelTurn: (id: string) => call<void>('POST', `/v1/sessions/${id}/cancel`),
  updateSession: (id: string, body: SessionUpdate) => call<Session>('PATCH', `/v1/sessions/${id}`, body),
  decide: (id: string, callId: string, decision: ApprovalDecision['decision']) =>
    call<void>('POST', `/v1/sessions/${id}/approvals/${encodeURIComponent(callId)}`, { decision }),
  answer: (id: string, callId: string, answer: string) => call<void>('POST', `/v1/sessions/${id}/answers/${encodeURIComponent(callId)}`, { answer }),
  turnDiff: (id: string, turnId: string) => call<FileDiff[]>('GET', `/v1/sessions/${id}/turns/${turnId}/diff`),
  undoTurn: (id: string, turnId: string) => call<UndoResult>('POST', `/v1/sessions/${id}/turns/${turnId}/undo`),
  fileText: (id: string, path: string) => call<FileText>('GET', `/v1/sessions/${id}/file-text?path=${encodeURIComponent(path)}`),
  fileUrl: (id: string, path: string, download = false) => `/v1/sessions/${id}/file?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`,
  upload: (id: string, file: File) => call<FileRef>('POST', `/v1/sessions/${id}/files?name=${encodeURIComponent(file.name)}`, file),
};

/** Opens the event socket and keeps it open, resuming after the last seen seq. */
export function connectEvents(onEvent: (e: HermioneEvent) => void, onState: (connected: boolean) => void): () => void {
  let lastSeq: number | undefined;
  let ws: WebSocket | undefined;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const open = () => {
    ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/v1/events`, [WS_PROTOCOL]);
    ws.onopen = () => {
      onState(true);
      ws?.send(JSON.stringify(lastSeq === undefined ? { type: 'subscribe' } : { type: 'subscribe', after: lastSeq }));
    };
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as HermioneEvent | { type: 'resync' | 'pong' };
      if (msg.type === 'resync') {
        lastSeq = undefined; // the core restarted or we fell behind: reload state, follow live
        ws?.send(JSON.stringify({ type: 'subscribe' }));
        onEvent({ seq: 0, at: new Date().toISOString(), type: 'core.ready', data: { version: '?' } });
        return;
      }
      if ('seq' in msg) {
        lastSeq = msg.seq;
        onEvent(msg);
      }
    };
    ws.onclose = () => {
      onState(false);
      if (!stopped) retry = setTimeout(open, 1500);
    };
  };
  open();
  return () => {
    stopped = true;
    clearTimeout(retry);
    ws?.close();
  };
}
