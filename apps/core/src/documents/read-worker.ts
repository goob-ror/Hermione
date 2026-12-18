// Runs in a worker thread (see read.ts). Turns a document into Markdown.
import { gfm } from '@joplin/turndown-plugin-gfm';
import mammoth from 'mammoth';
import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import TurndownService from 'turndown';
import { extractText, getDocumentProxy } from 'unpdf';
import { attr, colNumber, decode, openZip, parts } from './ooxml.ts';

const MAX_ROWS = 5000;

async function docx(bytes: Buffer): Promise<string> {
  const { value } = await mammoth.convertToHtml({ buffer: bytes }, { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) });
  const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
  turndown.use(gfm);
  turndown.addRule('picture', { filter: 'img', replacement: () => '[picture]' });
  // Word tables mark their header rows badly or not at all, and Markdown needs exactly one:
  // use the first row.
  const html = value.replace(/<table>([\s\S]*?)<\/table>/g, (whole, body: string) => {
    if (body.includes('<table')) return whole; // a table inside a table
    const rows = parts(body, 'tr').map((r) => r.replace(/<(\/?)th/g, '<$1td').replace(/<\/p>\s*<p>/g, ' ').replace(/<\/?p>/g, ''));
    const header = (rows.shift() ?? '').replace(/<(\/?)td/g, '<$1th').replace(/<\/?strong>/g, '');
    return `<table><thead>${header}</thead><tbody>${rows.join('')}</tbody></table>`;
  });
  return turndown.turndown(html);
}

async function pdf(bytes: Buffer): Promise<string> {
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false });
  const empty = text.filter((t) => t.trim().length < 20).length;
  const pages = text.map((t, i) => `## Page ${i + 1}\n\n${t.trim() || '[No text on this page]'}`).join('\n\n');
  if (empty > text.length / 2) {
    return `[${empty} of ${text.length} pages have little or no text. This is probably a scan: its words are pictures, which cannot be read yet.]\n\n${pages}`;
  }
  return pages;
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

function table(rows: string[][]): string {
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => cell(r[i] ?? '')).join(' | ')} |`;
  return [line(rows[0]!), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)].join('\n');
}

/** Excel stores dates as a number of days; only the cell's format says it is a date. */
function dateStyles(styles: string): Set<number> {
  const custom = new Set(
    parts(styles, 'numFmt')
      .filter((f) => /[ymdhs]/i.test(decode(attr(f, 'formatCode') ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')))
      .map((f) => Number(attr(f, 'numFmtId'))),
  );
  const formats = parts(parts(styles, 'cellXfs')[0] ?? '', 'xf').map((x) => Number(attr(x, 'numFmtId')));
  return new Set(formats.flatMap((id, i) => ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || custom.has(id) ? [i] : [])));
}

function excelDate(days: number, base1904: boolean): string {
  const date = new Date(Math.round((days + (base1904 ? 1462 : 0) - 25569) * 86_400_000));
  if (Number.isNaN(date.getTime())) return String(days);
  const iso = date.toISOString();
  return days % 1 === 0 ? iso.slice(0, 10) : days < 1 ? iso.slice(11, 16) : iso.slice(0, 16).replace('T', ' ');
}

function xlsx(bytes: Buffer): string {
  const zip = openZip(bytes);
  const book = zip.text('xl/workbook.xml');
  const rels = new Map(parts(zip.text('xl/_rels/workbook.xml.rels'), 'Relationship').map((r) => [attr(r, 'Id'), attr(r, 'Target') ?? '']));
  const texts = (xml: string) => parts(xml.replace(/<rPh[\s\S]*?<\/rPh>/g, ''), 't').map((t) => decode(t.replace(/^<[^>]*>|<\/[^>]*>$/g, ''))).join('');
  const shared = parts(zip.text('xl/sharedStrings.xml'), 'si').map(texts);
  const dates = dateStyles(zip.text('xl/styles.xml'));
  const base1904 = /date1904="(1|true)"/.test(book);

  return parts(book, 'sheet')
    .map((sheet) => {
      const target = rels.get(attr(sheet, 'r:id')) ?? '';
      const xml = zip.text(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
      const all = parts(xml, 'row');
      const rows = all.slice(0, MAX_ROWS).map((row) => {
        const cells: string[] = [];
        for (const c of parts(row, 'c')) {
          const col = colNumber(attr(c, 'r') ?? '') || cells.length + 1;
          if (col > 500) continue;
          const type = attr(c, 't');
          const raw = decode(/<v[^>]*>([\s\S]*?)<\/v>/.exec(c)?.[1] ?? '');
          let value = raw;
          if (type === 's') value = shared[Number(raw)] ?? '';
          else if (type === 'inlineStr') value = texts(c);
          else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE';
          else if (!type && raw && dates.has(Number(attr(c, 's') ?? -1))) value = excelDate(Number(raw), base1904);
          cells[col - 1] = value;
        }
        return Array.from(cells, (v) => v ?? '');
      });
      const used = rows.filter((r) => r.some(Boolean));
      const more = all.length > MAX_ROWS ? `\n\n[Only the first ${MAX_ROWS} of ${all.length} rows are shown.]` : '';
      return `## Sheet: ${decode(attr(sheet, 'name') ?? '')}\n\n${used.length ? table(used) : '[Empty sheet]'}${more}`;
    })
    .join('\n\n');
}

function pptx(bytes: Buffer): string {
  const zip = openZip(bytes);
  const paragraphs = (xml: string) =>
    parts(xml, 'a:p')
      .map((p) => parts(p.replace(/<a:br[^>]*\/>/g, '<a:t>\n</a:t>'), 'a:t').map((t) => decode(t.replace(/^<[^>]*>|<\/[^>]*>$/g, ''))).join(''))
      .filter((t) => t.trim());
  // The order of slides is in presentation.xml, not in the file names.
  const rels = new Map(parts(zip.text('ppt/_rels/presentation.xml.rels'), 'Relationship').map((r) => [attr(r, 'Id'), attr(r, 'Target') ?? '']));
  return parts(zip.text('ppt/presentation.xml'), 'p:sldId')
    .map((s, i) => {
      const file = `ppt/${rels.get(attr(s, 'r:id')) ?? ''}`;
      const xml = zip.text(file);
      const tables = parts(xml, 'a:tbl').map((t) => table(parts(t, 'a:tr').map((r) => parts(r, 'a:tc').map((c) => paragraphs(c).join(' ')))));
      const body = paragraphs(xml.replace(/<a:tbl>[\s\S]*?<\/a:tbl>/g, ''));
      const note = /Target="\.\.\/(notesSlides\/[^"]+)"/.exec(zip.text(file.replace('slides/', 'slides/_rels/') + '.rels'))?.[1];
      const notes = note ? paragraphs(zip.text(`ppt/${note}`)).filter((t) => !/^\d+$/.test(t)) : [];
      return [`## Slide ${i + 1}`, ...body, ...tables, ...(notes.length ? [`Notes: ${notes.join(' ')}`] : [])].join('\n\n');
    })
    .join('\n\n');
}

const { path, type } = workerData as { path: string; type: string };
try {
  const bytes = readFileSync(path);
  const read = { '.docx': docx, '.pdf': pdf, '.xlsx': xlsx, '.pptx': pptx }[type]!;
  parentPort!.postMessage({ text: (await read(bytes)).trim() || '[This document has no text.]' });
} catch (err) {
  parentPort!.postMessage({ error: err instanceof Error ? err.message.slice(0, 300) : 'unknown error' });
}
