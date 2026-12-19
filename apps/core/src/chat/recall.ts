import { Type } from '@sinclair/typebox';
import { tool, type Tool } from '../tools/types.ts';
import { ToolError } from '../tools/workspace.ts';
import { CHECK } from './verify.ts';

export interface OldMessage {
  title: string;
  role: string;
  text: string;
  at: string;
}

const RESULTS = 8;
const EXCERPT = 300;
/** Chats named when nothing matches. */
const TITLES = 30;
/** A key the user once pasted should not travel again. */
const KEYS = /\b(?:sk|pk|rk|ghp|gho|github_pat|xox[a-z]|glpat|AKIA)[-_]?[A-Za-z0-9_-]{14,}/g;

/** "working" also finds "work". Crude, but she is told to give several words anyway. */
function pattern(word: string): RegExp {
  const stem = word.replace(/^([a-z]{3,}?)(?:ing|ed|es|s|e)$/, '$1');
  const safe = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Only Latin words are sure to have spaces around them.
  return new RegExp(/^\p{Script=Latin}/u.test(stem) ? `(?<![\\p{L}\\p{N}])${safe}` : safe, 'iu');
}

/** The messages that match best: rare words count most, and the user's own words more than hers.
 * Reads every message, which takes milliseconds for thousands of them and needs no index. */
export function findMessages(all: OldMessage[], words: string): OldMessage[] {
  const wanted = [...new Set(words.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])].slice(0, 20).map(pattern);
  const hits = wanted.map((p) => all.map((m) => p.test(m.text)));
  const weights = hits.map((h) => Math.log(1 + all.length / (1 + h.filter(Boolean).length)));
  const seen = new Set<string>();
  return all
    .map((m, i) => ({ m, i, score: weights.reduce((sum, w, k) => sum + (hits[k]![i] ? w : 0), 0) * (m.role === 'user' ? 1.5 : 1) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.i - a.i)
    .filter(({ m }) => !seen.has(m.text) && seen.add(m.text))
    .slice(0, RESULTS)
    .map(({ m }) => {
      const first = Math.min(...wanted.map((p) => m.text.search(p)).filter((n) => n >= 0));
      const from = Math.max(0, first - EXCERPT / 3);
      const part = m.text.replace(KEYS, '[key hidden]').slice(from, from + EXCERPT).replace(/\s+/g, ' ').trim();
      return { ...m, text: `${from > 0 ? '…' : ''}${part}${from + EXCERPT < m.text.length ? '…' : ''}` };
    });
}

export function searchChatsTool(messages: () => OldMessage[]): Tool {
  return tool({
    name: 'search_chats',
    pack: 'core',
    // What she said before may repeat a page or file, so it counts as outside text.
    group: 'read',
    description: 'Search all earlier chats with the user. Give several words, with other words for the same thing.',
    parameters: Type.Object({ words: Type.String() }),
    async prepare({ words }) {
      if (!/[\p{L}\p{N}]{2}/u.test(words)) throw new ToolError('Give some words to look for.');
      return {
        title: `Search old chats: ${words.length > 60 ? `${words.slice(0, 59)}…` : words}`,
        async run() {
          const all = messages();
          const found = findMessages(all, words);
          if (!found.length) {
            // Words for the same thing differ ("business", "bakery"). Titles show which ones fit.
            const titles = [...new Set(all.map((m) => m.title).reverse())].slice(0, TITLES).map((t) => `- ${t.replace(KEYS, '[key hidden]')}`);
            return { text: titles.length ? `Nothing found with these words. The latest chats:\n${titles.join('\n')}\nIf one may hold it, search again with words from it. If not, tell the user you could not find it.` : 'There are no earlier chats.' };
          }
          return { text: found.map((m) => `${m.at.slice(0, 10)}, "${m.title}", ${m.role === 'user' ? 'the user' : 'you'}: ${m.text}`).join('\n') };
        },
      };
    },
  });
}

/** She says she will remember something. Kept narrow: "as noted in the file" is not a promise. */
const PROMISE = /(?:^|[.!?]\s+)(?:got it[,.!]? )?noted\b(?! (?:in|by|on|above))|\bI(?:['’]ve| have) (?:noted|saved|remembered) (?:that|this|it|your)\b|\bI(?:['’]ll| will) (?:remember|keep (?:that|this|it) in mind|make a note)\b/im;

/** What to tell her when she promised to remember something and did not. */
export function emptyPromise(text: string): string | undefined {
  if (!PROMISE.test(text.replaceAll(CHECK, ''))) return undefined;
  return 'You said you would remember something, but nothing was saved. If it is a lasting fact about the user, call remember now and then write only a short line saying it is saved. If it only matters here, write only that you meant this chat.';
}
