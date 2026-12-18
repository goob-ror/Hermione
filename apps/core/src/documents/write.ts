// Makes Word, Excel and PowerPoint files.
import { BorderStyle, Document, ExternalHyperlink, HeadingLevel, LevelFormat, Packer, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, WidthType, type ParagraphChild } from 'docx';
import { marked, type Token, type Tokens } from 'marked';
import pptx from 'pptxgenjs';
import { colName, encode, makeZip } from './ooxml.ts';

// pptxgenjs is CommonJS; Node hands over the class, its types describe a module around it.
const PptxGen = pptx as unknown as typeof pptx.default;

// ---- Word ------------------------------------------------------------------------------

interface Style {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  code?: boolean;
  link?: boolean;
}

function runs(tokens: Token[] | undefined, style: Style = {}): ParagraphChild[] {
  return (tokens ?? []).flatMap((t): ParagraphChild[] => {
    switch (t.type) {
      case 'strong':
        return runs(t.tokens, { ...style, bold: true });
      case 'em':
        return runs(t.tokens, { ...style, italics: true });
      case 'del':
        return runs(t.tokens, { ...style, strike: true });
      case 'link':
        return /^(https?|mailto):/i.test(t.href) ? [new ExternalHyperlink({ link: t.href, children: runs(t.tokens, { ...style, link: true }) as TextRun[] })] : runs(t.tokens, style);
      case 'br':
        return [new TextRun({ break: 1 })];
      case 'codespan':
        return [run(t.text, { ...style, code: true })];
      case 'image':
        return [run(`[${t.text || 'picture'}]`, style)];
      default:
        return 'tokens' in t && t.tokens ? runs(t.tokens, style) : [run(plain('text' in t ? String(t.text) : t.raw), style)];
    }
  });
}

function plain(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function run(text: string, s: Style): TextRun {
  return new TextRun({
    text: text.replace(/\n/g, ' '),
    ...(s.bold ? { bold: true } : {}),
    ...(s.italics ? { italics: true } : {}),
    ...(s.strike ? { strike: true } : {}),
    ...(s.code ? { font: 'Consolas', size: 20 } : {}),
    ...(s.link ? { style: 'Hyperlink' } : {}),
  });
}

const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];

export async function makeDocx(markdown: string): Promise<Uint8Array> {
  let lists = 0;

  const list = (t: Tokens.List, level: number, instance: number): Paragraph[] =>
    t.items.flatMap((item) => {
      const out: Paragraph[] = [];
      for (const part of item.tokens) {
        if (part.type === 'list') {
          out.push(...list(part as Tokens.List, Math.min(level + 1, 4), ++lists));
        } else if (part.type === 'text' || part.type === 'paragraph') {
          const box = item.task ? [run(item.checked ? '☑ ' : '☐ ', {})] : [];
          const children = [...box, ...runs(part.tokens ?? [part])];
          const first = out.length === 0;
          out.push(
            new Paragraph({
              children,
              spacing: { after: 60 },
              ...(!first ? { indent: { left: 720 * (level + 1) } } : t.ordered ? { numbering: { reference: 'numbers', level, instance } } : { bullet: { level } }),
            }),
          );
        } else if (part.type === 'code') {
          out.push(...code(part as Tokens.Code));
        }
      }
      return out;
    });

  const code = (t: Tokens.Code): Paragraph[] =>
    t.text.split('\n').map(
      (line) => new Paragraph({ children: [new TextRun({ text: line || ' ', font: 'Consolas', size: 19 })], shading: { type: ShadingType.CLEAR, fill: 'F3F1EC' }, spacing: { after: 0, line: 260 } }),
    );

  const table = (t: Tokens.Table): Table => {
    const row = (cells: Tokens.TableCell[], header: boolean) =>
      new TableRow({
        ...(header ? { tableHeader: true } : {}),
        children: cells.map(
          (c) =>
            new TableCell({
              children: [new Paragraph({ children: runs(c.tokens, header ? { bold: true } : {}), ...(c.align ? { alignment: c.align } : {}) })],
              margins: { top: 60, bottom: 60, left: 100, right: 100 },
              ...(header ? { shading: { type: ShadingType.CLEAR, fill: 'F3F1EC' } } : {}),
            }),
        ),
      });
    const edge = { style: BorderStyle.SINGLE, size: 4, color: 'C9C4B8' };
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: { top: edge, bottom: edge, left: edge, right: edge, insideHorizontal: edge, insideVertical: edge },
      rows: [row(t.header, true), ...t.rows.map((r) => row(r, false))],
    });
  };

  const block = (t: Token): Array<Paragraph | Table> => {
    switch (t.type) {
      case 'heading':
        return [new Paragraph({ heading: HEADINGS[t.depth - 1]!, children: runs(t.tokens), keepNext: true, spacing: { before: t.depth === 1 ? 0 : 280, after: 120 } })];
      case 'paragraph':
      case 'text':
        return [new Paragraph({ children: runs(t.tokens ?? [t]), spacing: { after: 160, line: 300 } })];
      case 'list':
        return [...list(t as Tokens.List, 0, ++lists), new Paragraph({ spacing: { after: 60 } })];
      case 'code':
        return [...code(t as Tokens.Code), new Paragraph({ spacing: { after: 120 } })];
      case 'table':
        return [table(t as Tokens.Table), new Paragraph({ spacing: { after: 120 } })];
      case 'blockquote':
        return (t.tokens ?? []).map(
          (q) => new Paragraph({ children: runs('tokens' in q ? q.tokens : [q], { italics: true }), indent: { left: 480 }, border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'B99A62', space: 12 } }, spacing: { after: 160 } }),
        );
      case 'hr':
        return [new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'C9C4B8', space: 1 } }, spacing: { after: 200 } })];
      default:
        return [];
    }
  };

  const doc = new Document({
    creator: 'Hermione',
    styles: {
      default: {
        document: { run: { font: 'Calibri', size: 22 } },
        heading1: { run: { size: 36, bold: true, color: '2B2823' } },
        heading2: { run: { size: 28, bold: true, color: '2B2823' } },
        heading3: { run: { size: 24, bold: true, color: '2B2823' } },
      },
    },
    numbering: {
      config: [
        {
          reference: 'numbers',
          levels: Array.from({ length: 5 }, (_, level) => ({
            level,
            format: LevelFormat.DECIMAL,
            text: `%${level + 1}.`,
            style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
          })),
        },
      ],
    },
    sections: [{ children: marked.lexer(markdown).flatMap(block) }],
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}

// ---- Excel -----------------------------------------------------------------------------

export interface Sheet {
  name: string;
  /** The first row is the header. Text that starts with = is a formula. */
  rows: Array<Array<string | number | boolean | null>>;
}

export function makeXlsx(sheets: Sheet[]): Uint8Array {
  const used = new Set<string>();
  const names = sheets.map((s, i) => {
    const base = s.name.replace(/[[\]*?:/\\]/g, ' ').trim().slice(0, 31) || `Sheet${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 28)} ${n}`;
    used.add(name.toLowerCase());
    return name;
  });
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

  const sheetXml = ({ rows }: Sheet) => {
    const widths = rows.reduce<number[]>((w, r) => {
      r.forEach((v, i) => (w[i] = Math.min(60, Math.max(w[i] ?? 9, String(v ?? '').length + 2))));
      return w;
    }, []);
    const data = rows
      .map((r, y) => {
        const cells = r.map((v, x) => {
          if (v === null || v === '') return '';
          const at = `r="${colName(x + 1)}${y + 1}"${y === 0 ? ' s="1"' : ''}`;
          if (typeof v === 'number' && Number.isFinite(v)) return `<c ${at}><v>${v}</v></c>`;
          if (typeof v === 'boolean') return `<c ${at} t="b"><v>${v ? 1 : 0}</v></c>`;
          const s = String(v);
          if (s.startsWith('=') && s.length > 1) return `<c ${at}><f>${encode(s.slice(1))}</f></c>`;
          return `<c ${at} t="inlineStr"><is><t xml:space="preserve">${encode(s)}</t></is></c>`;
        });
        return `<row r="${y + 1}">${cells.join('')}</row>`;
      })
      .join('');
    const cols = widths.length ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
    const freeze = '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';
    return `${head}<worksheet ${ns}>${rows.length > 1 ? freeze : ''}${cols}<sheetData>${data}</sheetData></worksheet>`;
  };

  return makeZip({
    '[Content_Types].xml': `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}.worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels': `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${head}<workbook ${ns} xmlns:r="${rel}"><sheets>${names.map((n, i) => `<sheet name="${encode(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`,
    'xl/_rels/workbook.xml.rels': `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `${head}<styleSheet ${ns}><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF3F1EC"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf xfId="0"/><xf xfId="0" fontId="1" fillId="2" applyFont="1" applyFill="1"/></cellXfs></styleSheet>`,
    ...Object.fromEntries(sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)])),
  });
}

// ---- PowerPoint ------------------------------------------------------------------------

export interface Slide {
  title: string;
  subtitle?: string;
  bullets?: string[];
  table?: string[][];
  notes?: string;
}

const THEMES = {
  light: { back: 'FBF9F5', text: '2B2823', soft: '6B675F', accent: '9B7540' },
  dark: { back: '121213', text: 'E9E7E4', soft: 'A09C96', accent: 'D2B278' },
};

export async function makePptx(slides: Slide[], theme: keyof typeof THEMES = 'light'): Promise<Uint8Array> {
  const c = THEMES[theme];
  const deck = new PptxGen();
  deck.layout = 'LAYOUT_WIDE'; // 13.33 × 7.5 in
  deck.author = 'Hermione';
  const font = 'Calibri';
  slides.forEach((s, i) => {
    const slide = deck.addSlide();
    slide.background = { color: c.back };
    const rows = s.table ?? [];
    const bullets = s.bullets ?? [];
    if (!bullets.length && !rows.length) {
      // A title or section slide.
      slide.addShape('rect', { x: 0.9, y: 2.55, w: 0.9, h: 0.06, fill: { color: c.accent } });
      slide.addText(s.title, { x: 0.8, y: 2.7, w: 11.7, h: 1.5, fontFace: 'Georgia', fontSize: 44, color: c.text, valign: 'top', fit: 'shrink' });
      if (s.subtitle) slide.addText(s.subtitle, { x: 0.8, y: 4.25, w: 11.7, h: 1.2, fontFace: font, fontSize: 20, color: c.soft, valign: 'top', fit: 'shrink' });
    } else {
      slide.addText(s.title, { x: 0.8, y: 0.5, w: 11.7, h: 0.9, fontFace: 'Georgia', fontSize: 30, color: c.text, valign: 'middle', fit: 'shrink' });
      slide.addShape('rect', { x: 0.9, y: 1.42, w: 0.7, h: 0.045, fill: { color: c.accent } });
      if (s.subtitle) slide.addText(s.subtitle, { x: 0.8, y: 1.5, w: 11.7, h: 0.5, fontFace: font, fontSize: 16, color: c.soft });
      const top = s.subtitle ? 2.15 : 1.8;
      const height = 6.9 - top;
      const split = bullets.length > 0 && rows.length > 0;
      if (bullets.length) {
        const size = bullets.join('').length > 500 || bullets.length > 7 ? 16 : 20;
        slide.addText(
          bullets.map((text) => ({ text, options: { bullet: { indent: 18 }, breakLine: true, paraSpaceAfter: 10 } })),
          { x: 0.8, y: top, w: split ? 5.6 : 11.7, h: height, fontFace: font, fontSize: size, color: c.text, valign: 'top', fit: 'shrink' },
        );
      }
      if (rows.length) {
        slide.addTable(
          rows.map((r, y) => r.map((text) => ({ text, options: { bold: y === 0, color: y === 0 ? c.accent : c.text } }))),
          { x: split ? 6.7 : 0.8, y: top + 0.05, w: split ? 5.8 : 11.7, fontFace: font, fontSize: rows.length > 10 ? 11 : 14, border: { type: 'solid', pt: 0.5, color: c.soft }, margin: 0.08 },
        );
      }
      slide.addText(String(i + 1), { x: 12, y: 6.95, w: 0.6, h: 0.3, fontFace: font, fontSize: 11, color: c.soft, align: 'right' });
    }
    if (s.notes) slide.addNotes(s.notes);
  });
  return new Uint8Array((await deck.write({ outputType: 'nodebuffer' })) as Buffer);
}
