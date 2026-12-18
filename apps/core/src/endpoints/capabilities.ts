import type { EndpointKind, ModelInfo } from '@hermione/protocol';

type Caps = Pick<ModelInfo, 'supportsThinking' | 'supportsEffort'> & { supportsVision?: boolean };

/** Families that take an effort level (OpenAI-style `reasoning_effort` or Anthropic `effort`). */
const EFFORT = [/^o[134](\b|-)/, /gpt-5/, /gpt-oss/, /codex/, /grok-(3-mini|4)/, /claude-(opus|sonnet|haiku)-4-[5-9]/, /claude-[a-z]+-[5-9]/];

/** Families that can reason before answering, by switch or by default. */
const THINKING = [
  ...EFFORT,
  /claude-3-7/, /claude-(opus|sonnet|haiku)-4/, /claude-[a-z]+-4/,
  /qwen3/, /qwq/, /deepseek-(r1|reasoner)/, /\br1\b/, /magistral/, /gemini-(2\.5|[3-9])/,
  /glm-4\.[5-9]/, /glm-[5-9]/, /kimi-k2-thinking/, /thinking/, /reason/,
];

const VISION = [/gpt-4o/, /gpt-4\.1/, /gpt-5/, /claude-(3|opus|sonnet|haiku)/, /gemini/, /llava/, /-vl\b|vl-/, /vision/, /gemma-?3/, /pixtral/, /qwen2\.5-vl|qwen3-vl/, /llama-?4/];

/** A best guess from the model id. Detection data from the server (when it has any) and
 * the user's own overrides both win over this. */
export function guessCapabilities(kind: EndpointKind, id: string): Caps {
  const name = id.toLowerCase();
  const any = (list: RegExp[]) => list.some((re) => re.test(name));
  const supportsEffort = any(EFFORT);
  return {
    supportsEffort,
    supportsThinking: supportsEffort || any(THINKING),
    supportsVision: any(VISION) || (kind === 'anthropic' && name.startsWith('claude')),
  };
}
