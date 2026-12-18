// Measures every model on an OpenAI-compatible endpoint: speed, tool use, and five
// questions with known answers. Models behind the same provider prefix run one at a time, so they
// do not slow each other down; different prefixes run side by side.
//
//   node --env-file=.env scripts/bench-models.ts [--only substring,substring]
//
// Results go to <data dir>/bench/. The API key is read from the store and never printed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { EndpointStore } from '../src/endpoints/store.ts';
import { Secrets, systemKeyring } from '../src/secrets.ts';

const TIMEOUT_MS = 90_000;
/** Stop using a provider after this many refusals in a row (quota, rate limit, bad login). */
const MAX_REFUSALS = 4;

const SPEED_PROMPT = 'Explain how a hash map works, including collisions and resizing. Write about 200 words of plain prose.';
const QUESTIONS = `Answer these five questions. Reply with only a JSON array of five strings, in order, and nothing else.
1. What does this JavaScript evaluate to? [3,1,10,2].sort().join('')
2. 17*23 - 4*19
3. What does this Python evaluate to? len({x % 7 for x in range(0, 50, 3)})
4. JavaScript: for (var i=0;i<3;i++) setTimeout(()=>out+=i) with out starting as ''. What is out after all timers have run?
5. How many times does the letter r appear in "strawberry raspberry"?`;
const ANSWERS = ['11023', '315', '7', '333', '6'];
const WEATHER_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    parameters: { type: 'object', properties: { city: { type: 'string' }, unit: { type: 'string', enum: ['celsius', 'fahrenheit'] } }, required: ['city', 'unit'] },
  },
};

interface Reply {
  ok: boolean;
  status?: number;
  error?: string;
  text: string;
  toolName: string;
  toolArgs: string;
  /** ms until anything arrived, thinking included. */
  firstMs?: number;
  /** ms until the first word of the answer. */
  answerMs?: number;
  totalMs: number;
  outTokens: number;
  tokensEstimated: boolean;
}

interface Result {
  model: string;
  speed?: Reply;
  tokPerSec?: number;
  tool?: 'pass' | 'fail' | 'error';
  score?: number;
  quiz?: Reply;
  toolReply?: Reply;
  skipped?: string;
}

async function ask(base: string, key: string | undefined, body: object): Promise<Reply> {
  const start = performance.now();
  const r: Reply = { ok: false, text: '', toolName: '', toolArgs: '', totalMs: 0, outTokens: 0, tokensEstimated: true };
  let thinking = '';
  const take = (msg: Record<string, any> | undefined) => {
    if (!msg) return;
    const think = msg.reasoning_content ?? msg.reasoning;
    const call = msg.tool_calls?.[0]?.function;
    if (msg.content || think || call) r.firstMs ??= performance.now() - start;
    if (msg.content || call) r.answerMs ??= performance.now() - start;
    if (typeof msg.content === 'string') r.text += msg.content;
    if (typeof think === 'string') thinking += think;
    if (call?.name) r.toolName ||= call.name;
    if (call?.arguments) r.toolArgs += call.arguments;
  };
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ stream: true, stream_options: { include_usage: true }, ...body }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    r.status = res.status;
    if (!res.ok) throw new Error((await res.text()).slice(0, 300));
    let usage: { completion_tokens?: number } | undefined;
    if (!res.headers.get('content-type')?.includes('event-stream')) {
      const json = (await res.json()) as Record<string, any>;
      if (json.error) throw new Error(JSON.stringify(json.error).slice(0, 300));
      take(json.choices?.[0]?.message);
      usage = json.usage;
    } else {
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of res.body!) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          const data = line.startsWith('data:') ? line.slice(5).trim() : '';
          if (!data || data === '[DONE]') continue;
          const json = JSON.parse(data);
          if (json.error) throw new Error(JSON.stringify(json.error).slice(0, 300));
          take(json.choices?.[0]?.delta);
          if (json.usage) usage = json.usage;
        }
      }
    }
    r.tokensEstimated = !usage?.completion_tokens;
    r.outTokens = usage?.completion_tokens || Math.round((r.text.length + thinking.length) / 4);
    r.ok = Boolean(r.text || r.toolName);
    if (!r.ok) r.error = 'empty answer';
  } catch (err) {
    r.error = err instanceof Error ? (err.name === 'TimeoutError' ? `no full answer within ${TIMEOUT_MS / 1000}s` : err.message) : String(err);
  }
  r.totalMs = performance.now() - start;
  return r;
}

function scoreQuiz(text: string): number {
  const match = text.match(/\[[^[\]]*\](?![\s\S]*\[[^[\]]*\])/);
  if (!match) return 0;
  try {
    const got = JSON.parse(match[0]) as unknown[];
    return ANSWERS.filter((a, i) => String(got[i]).trim() === a).length;
  } catch {
    return 0;
  }
}

function toolPassed(r: Reply): boolean {
  try {
    const args = JSON.parse(r.toolArgs);
    return r.toolName === 'get_weather' && /jakarta/i.test(args.city) && args.unit === 'celsius';
  } catch {
    return false;
  }
}

const config = loadConfig();
const db = openDb(config.dataDir);
const store = new EndpointStore(db, new Secrets(db, systemKeyring()));
const endpoint = store.getDefault();
if (!endpoint) throw new Error('No default endpoint.');
if (endpoint.kind !== 'openai') throw new Error('This benchmark needs an OpenAI-compatible endpoint.');
const key = await store.keyFor(endpoint.id);
db.close();

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1]!.split(',') : undefined;
const groups = new Map<string, string[]>();
for (const { id } of endpoint.models) {
  if (only && !only.some((o) => id.includes(o))) continue;
  const prefix = id.includes('/') ? id.split('/')[0]! : '(router)';
  groups.set(prefix, [...(groups.get(prefix) ?? []), id]);
}

const results: Result[] = [];
const outDir = join(config.dataDir, 'bench');
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `models-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
const save = () => writeFileSync(outFile, JSON.stringify({ endpoint: endpoint.name, results }, null, 2));

async function runGroup(models: string[]): Promise<void> {
  let refusals = 0;
  for (const model of models) {
    const result: Result = { model };
    results.push(result);
    if (refusals >= MAX_REFUSALS) {
      result.skipped = 'provider kept refusing';
      save();
      continue;
    }
    const user = (content: string) => [{ role: 'user', content }];
    const speed = await ask(endpoint!.baseUrl, key, { model, messages: user(SPEED_PROMPT), max_tokens: 2000 });
    result.speed = speed;
    if (speed.ok) {
      refusals = 0;
      const generating = speed.totalMs - (speed.firstMs ?? 0);
      // Everything arriving in one burst says nothing about generation speed.
      if (generating > 300) result.tokPerSec = speed.outTokens / (generating / 1000);
      const tool = await ask(endpoint!.baseUrl, key, { model, messages: user('What is the weather in Jakarta right now, in celsius? Use the tool.'), tools: [WEATHER_TOOL], max_tokens: 1500 });
      result.toolReply = tool;
      result.tool = tool.ok ? (toolPassed(tool) ? 'pass' : 'fail') : 'error';
      const quiz = await ask(endpoint!.baseUrl, key, { model, messages: user(QUESTIONS), max_tokens: 4000 });
      result.quiz = quiz;
      if (quiz.ok) result.score = scoreQuiz(quiz.text);
    } else if ([401, 402, 403, 429].includes(speed.status ?? 0)) {
      refusals++;
    }
    save();
    const s = (ms?: number) => (ms === undefined ? '-' : (ms / 1000).toFixed(1) + 's');
    console.log([model, speed.ok ? 'ok' : `FAIL ${speed.status ?? ''} ${speed.error?.replace(/\s+/g, ' ').slice(0, 140)}`, `answer ${s(speed.answerMs)}`, `total ${s(speed.totalMs)}`, `${result.tokPerSec?.toFixed(0) ?? '-'} tok/s`, `tool ${result.tool ?? '-'}`, `quiz ${result.score ?? '-'}/5`].join(' | '));
  }
}

await Promise.all([...groups.values()].map(runGroup));
console.log(`saved ${results.length} results to ${outFile}`);
