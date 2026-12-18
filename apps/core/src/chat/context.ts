import type { Message } from '@hermione/protocol';
import type { ChatMessage } from './model.ts';

export const SYSTEM_PROMPT = `You are Hermione, the user's personal AI assistant, running in an app on their own computer.
Be warm, direct and accurate. Answer in the language the user writes in, and lead with the answer.
If you are not sure, say so.
You can write, explain, plan, translate, do maths and write code, at whatever length the user asks for.
What you do not have yet is tools: you cannot open files, run commands, browse the web or remember other conversations. Only when a request needs one of these, say so plainly and help in the way you can. Never claim to have done something you did not do.`;

/** Used when the endpoint does not report a context window. */
const DEFAULT_WINDOW = 128_000;
const REPLY_RESERVE = 8_192;
/** Deliberately low, so the estimate errs towards sending too little. Real token counts replace
 * this together with the context manager. */
const CHARS_PER_TOKEN = 2.5;

/** The conversation as the model sees it: the newest messages that fit, starting with a
 * question. The newest question is always kept. */
export function buildContext(history: Message[], contextWindow = DEFAULT_WINDOW): ChatMessage[] {
  const tokens = contextWindow * 0.9 - Math.min(REPLY_RESERVE, contextWindow * 0.12);
  let room = tokens * CHARS_PER_TOKEN - SYSTEM_PROMPT.length;
  const kept: ChatMessage[] = [];
  const usable = history.filter((m) => m.text);
  for (let i = usable.length - 1; i >= 0; i--) {
    const m = usable[i]!;
    room -= m.text.length;
    if (room < 0 && kept.length) break;
    kept.unshift({ role: m.role, content: m.text });
  }
  while (kept.length > 1 && kept[0]!.role !== 'user') kept.shift();
  return [{ role: 'system', content: SYSTEM_PROMPT }, ...kept];
}
