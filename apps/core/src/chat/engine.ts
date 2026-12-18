import type { Endpoint, Message, MessageStats, TurnStart } from '@hermione/protocol';
import { randomUUID } from 'node:crypto';
import type { EndpointStore } from '../endpoints/store.ts';
import type { EventBus } from '../events.ts';
import { buildContext } from './context.ts';
import { ModelError, streamModel } from './model.ts';
import { NEW_TITLE, type ChatStore } from './store.ts';
import { ThinkSplitter, type Split } from './think-split.ts';

/** Clients get at most one update per kind in this time, however fast the model writes. */
const FLUSH_MS = 40;
/** How often a reply in progress is saved, so a crash loses little. */
const SAVE_MS = 1000;

interface LiveTurn {
  turnId: string;
  sessionId: string;
  messageId: string;
  /** What clients have been sent so far. */
  text: string;
  thinking: string;
  abort: AbortController;
  done: Promise<void>;
}

export interface ChatEngineDeps {
  store: ChatStore;
  endpoints: EndpointStore;
  events: EventBus;
  fetch?: typeof fetch;
}

function refuse(statusCode: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { statusCode, code });
}

function titleFrom(text: string): string {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

/** Runs turns. A turn belongs to the core, not to the page that started it: closing the page
 * does not stop it. One turn at a time per session. */
export class ChatEngine {
  private readonly deps: ChatEngineDeps;
  private readonly live = new Map<string, LiveTurn>();

  constructor(deps: ChatEngineDeps) {
    this.deps = deps;
  }

  isRunning(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Saved messages, with the reply in progress exactly as far as clients have been sent it. */
  messages(sessionId: string): Message[] {
    const turn = this.live.get(sessionId);
    return this.deps.store
      .messages(sessionId)
      .map((m) => (turn && m.id === turn.messageId ? { ...m, text: turn.text, thinking: turn.thinking } : m));
  }

  start(sessionId: string, input: TurnStart, traceId: string): string {
    const { store, endpoints, events } = this.deps;
    const session = store.get(sessionId);
    if (!session) throw refuse(404, 'not_found', 'No session with that id.');
    if (this.live.has(sessionId)) throw refuse(409, 'turn_running', 'Hermione is still answering. Stop her first or wait.');
    const text = input.text.trim();
    if (!text) throw refuse(400, 'empty_message', 'The message is empty.');
    const endpoint = endpoints.getDefault();
    if (!endpoint) throw refuse(409, 'no_endpoint', 'Add a model endpoint first.');
    const model = input.model ?? endpoint.defaults.model;
    if (!model) throw refuse(409, 'no_model', `Pick a model for ${endpoint.name} first.`);

    const turnId = randomUUID();
    store.addMessage(sessionId, turnId, 'user', text, 'done');
    if (session.title === NEW_TITLE) store.rename(sessionId, titleFrom(text));
    const history = store.messages(sessionId);
    const messageId = store.addMessage(sessionId, turnId, 'assistant', '', 'streaming');

    const turn: LiveTurn = { turnId, sessionId, messageId, text: '', thinking: '', abort: new AbortController(), done: Promise.resolve() };
    this.live.set(sessionId, turn);
    events.emit('turn.started', { turnId }, { sessionId, traceId });
    events.emit('session.changed', { change: 'updated' }, { sessionId, traceId });
    turn.done = this.run(turn, endpoint, model, input, history, traceId);
    return turnId;
  }

  /** Stops the running turn, if any, and waits until it is saved. */
  async cancel(sessionId: string): Promise<void> {
    const turn = this.live.get(sessionId);
    turn?.abort.abort();
    await turn?.done;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.cancel(id)));
  }

  private async run(turn: LiveTurn, endpoint: Endpoint, model: string, input: TurnStart, history: Message[], traceId: string): Promise<void> {
    const { store, endpoints, events } = this.deps;
    const meta = { sessionId: turn.sessionId, traceId };
    const started = performance.now();
    const splitter = new ThinkSplitter();
    const pending: Split = { text: '', thinking: '' };
    let servedModel = model;
    let answerMs: number | undefined;
    let outTokens: number | undefined;
    let finish: string | undefined;

    const add = (part: Split) => {
      if (part.text) answerMs ??= Math.round(performance.now() - started);
      pending.text += part.text;
      pending.thinking += part.thinking;
    };
    const flush = () => {
      for (const [field, type] of [['thinking', 'thinking.delta'], ['text', 'token.delta']] as const) {
        const delta = pending[field];
        if (!delta) continue;
        pending[field] = '';
        turn[field] += delta;
        events.emit(type, { turnId: turn.turnId, delta }, meta);
      }
    };
    const save = (status: Message['status'], error?: string, stats?: MessageStats) =>
      store.saveMessage(turn.messageId, { text: turn.text, thinking: turn.thinking, status, error, model: servedModel, stats });

    const flushTimer = setInterval(flush, FLUSH_MS);
    const saveTimer = setInterval(() => save('streaming'), SAVE_MS);
    let status: 'done' | 'cancelled' | 'failed' = 'done';
    let error: string | undefined;
    try {
      const stream = streamModel({
        endpoint,
        apiKey: endpoints.keyFor(endpoint.id),
        model,
        thinking: input.thinking ?? endpoint.defaults.thinking,
        effort: input.effort ?? endpoint.defaults.effort,
        messages: buildContext(history, endpoint.models.find((m) => m.id === model)?.contextWindow),
        signal: turn.abort.signal,
        ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      });
      for await (const chunk of stream) {
        if (chunk.type === 'model') servedModel = chunk.model;
        else if (chunk.type === 'usage') outTokens = chunk.outTokens;
        else if (chunk.type === 'finish') finish = chunk.reason;
        else add(chunk.type === 'text' ? splitter.push(chunk.delta) : { text: '', thinking: chunk.delta });
      }
    } catch (err) {
      if (turn.abort.signal.aborted) {
        status = 'cancelled';
      } else {
        status = 'failed';
        error = err instanceof ModelError ? err.message : 'Something went wrong while answering.';
      }
    } finally {
      clearInterval(flushTimer);
      clearInterval(saveTimer);
    }
    add(splitter.end());
    flush();
    if (status === 'done' && !turn.text.trim()) {
      status = 'failed';
      error = turn.thinking ? 'The model thought about it but gave no answer. Try again.' : 'The model sent an empty answer. Try again.';
    } else if (status === 'done' && finish === 'length') {
      error = 'This answer was cut off: it reached the model’s length limit.';
    }

    save(status, error, {
      totalMs: Math.round(performance.now() - started),
      ...(answerMs !== undefined ? { answerMs } : {}),
      ...(outTokens !== undefined ? { outTokens } : {}),
    });
    this.live.delete(turn.sessionId);
    events.emit('turn.finished', { turnId: turn.turnId, outcome: status === 'done' ? 'plain' : status }, meta);
    events.emit('session.changed', { change: 'updated' }, meta);
  }
}
