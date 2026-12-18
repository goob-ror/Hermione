import { Type } from '@sinclair/typebox';
import { extname } from 'node:path';
import { render, reportHtml } from '../documents/render.ts';
import { makeDocx, makePptx, makeXlsx } from '../documents/write.ts';
import { prepareWrite } from './files.ts';
import { tool, type PreparedCall, type ToolContext } from './types.ts';
import { ToolError } from './workspace.ts';

const MAX_PREVIEW = 4000;

/** Makes the file first, so what the user approves is exactly what is saved. */
async function save(ctx: ToolContext, path: string, allowed: string[], make: (ext: string) => Promise<Uint8Array> | Uint8Array, preview: string): Promise<PreparedCall> {
  const at = await ctx.workspace.locate(path, 'write');
  const ext = extname(at.abs).toLowerCase();
  if (!allowed.includes(ext)) throw new ToolError(`The path must end in ${allowed.join(' or ')}.`);
  return prepareWrite(ctx, at, await make(ext), { preview: preview.length > MAX_PREVIEW ? `${preview.slice(0, MAX_PREVIEW)}\n…` : preview });
}

export const docCreate = tool({
  name: 'doc_create',
  pack: 'documents',
  group: 'edit',
  description: 'Make a Word (.docx) or PDF (.pdf) document from Markdown, with clean standard styling.',
  parameters: Type.Object({ path: Type.String(), markdown: Type.String({ minLength: 1 }) }),
  prepare: ({ path, markdown }, ctx) =>
    save(ctx, path, ['.docx', '.pdf'], (ext) => (ext === '.docx' ? makeDocx(markdown) : render(reportHtml(markdown), { to: 'pdf', signal: ctx.signal })), markdown),
});

export const docDesign = tool({
  name: 'doc_design',
  pack: 'documents',
  group: 'edit',
  description:
    'Design a page, poster, report or CV yourself as HTML with CSS, saved as .pdf or .png. Set the PDF page with @page { size; margin }. Scripts and web resources are blocked: use system fonts, inline SVG and CSS.',
  parameters: Type.Object({
    path: Type.String(),
    html: Type.String({ minLength: 1 }),
    width: Type.Optional(Type.Integer({ minimum: 100, maximum: 4000, description: 'PNG only' })),
    height: Type.Optional(Type.Integer({ minimum: 100, maximum: 6000, description: 'PNG only' })),
  }),
  prepare: ({ path, html, width, height }, ctx) =>
    save(
      ctx,
      path,
      ['.pdf', '.png'],
      (ext) => render(html, { to: ext === '.pdf' ? 'pdf' : 'png', ...(width ? { width } : {}), ...(height ? { height } : {}), signal: ctx.signal }),
      html,
    ),
});

const Cell = Type.Union([Type.Number(), Type.Boolean(), Type.String(), Type.Null()]);

export const sheetCreate = tool({
  name: 'sheet_create',
  pack: 'documents',
  group: 'edit',
  description: 'Make an Excel file (.xlsx). The first row of each sheet is its header. "=SUM(B2:B9)" makes a formula.',
  parameters: Type.Object({
    path: Type.String(),
    sheets: Type.Array(Type.Object({ name: Type.String(), rows: Type.Array(Type.Array(Cell)) }), { minItems: 1 }),
  }),
  prepare: ({ path, sheets }, ctx) =>
    save(ctx, path, ['.xlsx'], () => makeXlsx(sheets), sheets.map((s) => `${s.name}\n${s.rows.map((r) => r.map((v) => v ?? '').join(' | ')).join('\n')}`).join('\n\n')),
});

export const slidesCreate = tool({
  name: 'slides_create',
  pack: 'documents',
  group: 'edit',
  description: 'Make a PowerPoint file (.pptx). A slide with only a title and subtitle is a title slide. Keep bullets short, at most 6.',
  parameters: Type.Object({
    path: Type.String(),
    theme: Type.Optional(Type.Union([Type.Literal('light'), Type.Literal('dark')])),
    slides: Type.Array(
      Type.Object({
        title: Type.String(),
        subtitle: Type.Optional(Type.String()),
        bullets: Type.Optional(Type.Array(Type.String())),
        table: Type.Optional(Type.Array(Type.Array(Type.String()))),
        notes: Type.Optional(Type.String()),
      }),
      { minItems: 1, maxItems: 100 },
    ),
  }),
  prepare: ({ path, theme, slides }, ctx) =>
    save(
      ctx,
      path,
      ['.pptx'],
      () => makePptx(slides, theme),
      slides.map((s, i) => [`${i + 1}. ${s.title}`, s.subtitle, ...(s.bullets ?? []).map((b) => `- ${b}`), ...(s.table ?? []).map((r) => r.join(' | '))].filter(Boolean).join('\n')).join('\n\n'),
    ),
});
