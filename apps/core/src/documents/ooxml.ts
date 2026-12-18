// The little XML and ZIP handling that Office files need.
import { strToU8, unzipSync, zipSync } from 'fflate';

const MAX_PART = 200 * 1024 * 1024;

/** Opens an Office file. Only XML parts are unpacked, and not if they are absurdly large. */
export function openZip(bytes: Uint8Array): { text: (name: string) => string } {
  let total = 0;
  const files = unzipSync(bytes, {
    filter: (f) => {
      if (!/\.(xml|rels)$/i.test(f.name)) return false;
      total += f.originalSize;
      if (total > MAX_PART) throw new Error('it unpacks to more than 200 MB');
      return true;
    },
  });
  const decoder = new TextDecoder();
  return { text: (name) => (files[name] ? decoder.decode(files[name]) : '') };
}

/** Every `<tag>…</tag>` or `<tag/>` in the XML, outermost only. */
export function parts(xml: string, tag: string): string[] {
  const out: string[] = [];
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let at = 0;
  for (;;) {
    const start = xml.indexOf(open, at);
    if (start < 0) return out;
    const next = xml[start + open.length];
    if (next !== '>' && next !== '/' && next !== ' ' && next !== '\n' && next !== '\r' && next !== '\t') {
      at = start + open.length;
      continue;
    }
    const tagEnd = xml.indexOf('>', start);
    if (tagEnd < 0) return out;
    const end = xml[tagEnd - 1] === '/' ? tagEnd + 1 : xml.indexOf(close, tagEnd) + close.length;
    if (end < close.length) return out;
    out.push(xml.slice(start, end));
    at = end;
  }
}

/** An attribute of the first tag in the XML. */
export function attr(xml: string, name: string): string | undefined {
  const head = xml.slice(0, xml.indexOf('>') + 1);
  return new RegExp(`\\s${name}="([^"]*)"`).exec(head)?.[1];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decode(s: string): string {
  return s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, e: string) => {
    if (e[0] !== '#') return ENTITIES[e] ?? whole;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

export function encode(s: string): string {
  // XML 1.0 has no way to write most control characters.
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 'B7' → 2 */
export function colNumber(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/[^A-Z]/g, '')) n = n * 26 + ch.charCodeAt(0) - 64;
  return n;
}

export function colName(n: number): string {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

export function makeZip(files: Record<string, string>): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])));
}
