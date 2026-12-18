import { Type } from '@sinclair/typebox';
import { findBrowser } from '../documents/render.ts';
import { keepPicture, openInBrowser, readPage } from '../web/browse.ts';
import { checkUrl, Guard } from '../web/guard.ts';
import { searchWeb } from '../web/search.ts';
import { page } from './files.ts';
import { tool, type Approval, type ToolContext } from './types.ts';
import { fileRef, ToolError } from './workspace.ts';

/** One part of a page, in characters. Pages are mostly skimmed; more is one call away. */
const PART = 12_000;

/** Whether opening an address needs a yes, and what it may reach once it has one. */
function visit(input: string, ctx: ToolContext): { url: URL; guard: Guard; approval?: Approval } {
  const { url, local } = checkUrl(input, ctx.web.ownPorts);
  if (local) {
    return { url, guard: new Guard(url), approval: { reason: 'This is a program on your own computer. What it shows would be sent to the model.', preview: url.href, key: `local:${url.host}`, risk: 'high' } };
  }
  if (ctx.web.links.has(url)) return { url, guard: new Guard() };
  return {
    url,
    guard: new Guard(),
    approval: { reason: 'Hermione put this address together herself; it did not come from you, a search or a page. Check that nothing private is in it.', preview: url.href, key: `web:${url.host}`, risk: 'check' },
  };
}

export const webSearch = tool({
  name: 'web_search',
  pack: 'web',
  group: 'web',
  description: 'Search the web. Returns titles, addresses and excerpts. Often enough by itself.',
  parameters: Type.Object({ query: Type.String({ minLength: 2, maxLength: 400 }) }),
  async prepare({ query }, ctx) {
    return {
      title: `Search the web for “${query.length > 80 ? `${query.slice(0, 79)}…` : query}”`,
      async run() {
        const text = await searchWeb(query, ctx.signal, ctx.web.fetch);
        ctx.web.links.addFound(text);
        return { text };
      },
    };
  },
});

export const webRead = tool({
  name: 'web_read',
  pack: 'web',
  group: 'web',
  description: 'Read a web page or online PDF as text. Long ones come in parts: use offset (line) to continue.',
  parameters: Type.Object({ url: Type.String({ maxLength: 2000 }), offset: Type.Optional(Type.Integer({ minimum: 1 })) }),
  async prepare(args, ctx) {
    const { url, guard, approval } = visit(args.url, ctx);
    return {
      title: `Read ${url.host}${url.pathname === '/' ? '' : url.pathname}`.slice(0, 100),
      ...(approval ? { approval } : {}),
      async run() {
        let found = ctx.web.pages.get(url.href);
        // Only the later parts come from memory: the first read is always fresh.
        if (!found || !args.offset || args.offset === 1) {
          found = await readPage(url, guard, ctx.signal);
          ctx.web.links.addFound(`${found.url}\n${found.text}`);
          ctx.web.pages.delete(url.href);
          ctx.web.pages.set(url.href, found);
          if (ctx.web.pages.size > 8) ctx.web.pages.delete(ctx.web.pages.keys().next().value!);
        }
        return { text: `Address: ${found.url}\n\n${page(found.text, args.offset, 2000, PART)}` };
      },
    };
  },
});

export const webCapture = tool({
  name: 'web_capture',
  pack: 'web',
  group: 'web',
  description: 'Take a picture of a web page or local dev server, for when its looks matter: design, charts, checking your own work. The user sees it too.',
  parameters: Type.Object({
    url: Type.String({ maxLength: 2000 }),
    width: Type.Optional(Type.Integer({ minimum: 320, maximum: 1920, description: 'Default 1280; 390 for a phone' })),
    height: Type.Optional(Type.Integer({ minimum: 300, maximum: 4000, description: 'Default 900; more shows more of the page' })),
  }),
  async prepare({ url: input, width = 1280, height = 900 }, ctx) {
    const { url, guard, approval } = visit(input, ctx);
    if (!findBrowser()) throw new ToolError('Pictures of pages need Chrome or Edge, and neither was found. Use web_read.');
    return {
      title: `Capture ${url.host}${url.pathname === '/' ? '' : url.pathname}`.slice(0, 100),
      ...(approval ? { approval } : {}),
      async run() {
        const shot = await openInBrowser(url, guard, ctx.signal, { picture: { width, height } });
        const name = await keepPicture(ctx.workspace.attachments, url.hostname, shot.picture!);
        ctx.web.links.addFound(shot.text);
        const seen = ctx.canSee() ? 'The picture follows.' : 'You cannot see pictures with this model, but the user can.';
        return {
          text: `Saved as attachments/${name}. ${seen} The text on the page starts with:\n${shot.text.slice(0, 1500) || '[none]'}`,
          files: [fileRef({ path: `attachments/${name}` }, shot.picture!.length)],
          images: [`data:image/png;base64,${Buffer.from(shot.picture!).toString('base64')}`],
        };
      },
    };
  },
});
