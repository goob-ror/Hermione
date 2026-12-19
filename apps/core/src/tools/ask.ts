import { Type } from '@sinclair/typebox';
import { tool, type Tool } from './types.ts';
import { ToolError } from './workspace.ts';

/** More than this in one turn is an interview, not help. */
const MAX_QUESTIONS = 4;

/** Lets her ask the user to choose. `answered` gets what they picked, in their own right: it is
 * the user speaking, but never a yes to a step that needs approval. */
export function askTool(answered: (question: string, answer: string) => void): Tool {
  let asked = 0;
  return tool({
    name: 'ask_user',
    pack: 'core',
    group: 'other',
    description:
      'Let the user pick from options, and wait for it. For choices that are theirs and change what you do next. They can always type something else, so no "other" option. Not for permission: steps that need it ask by themselves.',
    parameters: Type.Object({
      question: Type.String({ minLength: 1, maxLength: 500 }),
      options: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 2, maxItems: 6, description: 'Short. Your suggestion first.' }),
      several: Type.Optional(Type.Boolean({ description: 'They may pick more than one' })),
    }),
    async prepare({ question, options, several = false }) {
      const text = question.trim();
      const choices = [...new Set(options.map((o) => o.trim()).filter(Boolean))];
      if (!text || choices.length < 2) throw new ToolError('Give a question and at least two different options.');
      if (++asked > MAX_QUESTIONS) throw new ToolError('You have asked enough for now. Decide the rest yourself and say what you assumed.');
      return {
        title: `Ask: ${text.length > 80 ? `${text.slice(0, 79)}…` : text}`,
        question: { text, options: choices, several },
        async run(answer = '') {
          if (!answer) return { text: 'The user skipped the question. Go on with what seems best, and say what you assumed.', output: 'Skipped' };
          answered(text, answer);
          return { text: `The user answered: ${answer}`, output: answer };
        },
      };
    },
  });
}
