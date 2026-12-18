import type { ApiError, Endpoint, EndpointCreate, EndpointUpdate, Health, HermioneEvent, ModelOverride, Session, SessionDetail, TurnAccepted, TurnStart } from '@hermione/protocol';
import { WS_PROTOCOL } from '@hermione/protocol';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    ...(body ? { body: JSON.stringify(body) } : {}),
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
  health: () => call<Health>('GET', '/health'),
  listEndpoints: () => call<Endpoint[]>('GET', '/v1/endpoints'),
  createEndpoint: (body: EndpointCreate) => call<Endpoint>('POST', '/v1/endpoints', body),
  updateEndpoint: (id: string, body: EndpointUpdate) => call<Endpoint>('PATCH', `/v1/endpoints/${id}`, body),
  deleteEndpoint: (id: string) => call<void>('DELETE', `/v1/endpoints/${id}`),
  detect: (id: string) => call<Endpoint>('POST', `/v1/endpoints/${id}/detect`),
  overrideModel: (id: string, body: ModelOverride) => call<Endpoint>('POST', `/v1/endpoints/${id}/model-overrides`, body),
  listSessions: () => call<Session[]>('GET', '/v1/sessions'),
  createSession: () => call<Session>('POST', '/v1/sessions'),
  getSession: (id: string) => call<SessionDetail>('GET', `/v1/sessions/${encodeURIComponent(id)}`),
  deleteSession: (id: string) => call<void>('DELETE', `/v1/sessions/${id}`),
  startTurn: (id: string, body: TurnStart) => call<TurnAccepted>('POST', `/v1/sessions/${id}/turns`, body),
  cancelTurn: (id: string) => call<void>('POST', `/v1/sessions/${id}/cancel`),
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
