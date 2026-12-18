import { ToolError } from '../tools/workspace.ts';

/** Exa's public search for agents. It needs no key or account, up to a limit per address. */
const ENDPOINT = 'https://mcp.exa.ai/mcp';
const RESULTS = 6;
const PER_RESULT = 900;

/** Results as text: title, address, date and the parts of the page that match. */
export async function searchWeb(query: string, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<string> {
  let status = 0;
  let body: string;
  try {
    const res = await fetcher(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search_exa', arguments: { query, objective: query, numResults: RESULTS } } }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      redirect: 'error',
    });
    status = res.status;
    body = await res.text();
  } catch {
    signal.throwIfAborted();
    throw new ToolError('The search service could not be reached. Check the internet connection.');
  }
  if (status === 429) throw new ToolError('The free search limit is used up for now. Try again later, or open a known address with web_read.');
  const json = body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data:'))?.slice(5);
  let text: string | undefined;
  let failed = true;
  try {
    const result = (JSON.parse(json ?? '') as { result?: { content?: Array<{ text?: string }>; isError?: boolean } }).result;
    text = result?.content?.map((c) => c.text ?? '').join('\n');
    failed = Boolean(result?.isError) || text === undefined;
  } catch {
    // Handled below.
  }
  if (status !== 200 || failed) throw new ToolError(/rate.?limit|too many/i.test(body) ? 'The free search limit is used up for now. Try again later.' : `The search did not work (HTTP ${status}).`);
  const results = text!
    .split(/\n\s*---\s*\n/)
    .map((r) => r.replace(/^Author: .*\n/m, '').replace(/^Highlights:\s*/m, '').replace(/\n\s*\n+/g, '\n').trim())
    .filter((r) => /^URL: /m.test(r))
    .slice(0, RESULTS);
  return results.length ? results.map((r) => (r.length > PER_RESULT ? `${r.slice(0, PER_RESULT)}…` : r)).join('\n\n') : 'Nothing found. Try other words.';
}
