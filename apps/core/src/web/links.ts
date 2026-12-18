/** Which addresses Hermione may open without asking.
 *
 * A page can tell the model to open `https://bad.example/?text=<something private>`. That address
 * exists nowhere but in the model's own words, so this is the test: addresses that came from the
 * user, a search or a page are fine as they are, and one the model put together is not. */
export class KnownLinks {
  private readonly urls = new Set<string>();
  private readonly hosts = new Set<string>();

  has(url: URL): boolean {
    return this.hosts.has(hostKey(url)) || this.urls.has(key(url));
  }

  /** Text from a search or a page: its exact links. */
  addFound(text: string): void {
    for (const url of urlsIn(text)) {
      if (this.urls.size >= 20_000) this.urls.delete(this.urls.values().next().value!);
      this.urls.add(key(url));
    }
  }

  /** Something the user wrote. Naming a site covers all of it. */
  addFromUser(text: string): void {
    for (const url of urlsIn(text)) this.hosts.add(hostKey(url));
    for (const [, host] of text.matchAll(/(?<![\w@/.-])((?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|co|edu|gov|info|me|tv|gg|id|uk|de|fr|nl|eu|jp|au|ca|in|us))(?![\w-]|\.\w)/gi)) {
      this.hosts.add(hostKey(new URL(`https://${host}`)));
    }
  }
}

const hostKey = (url: URL) => url.host.toLowerCase().replace(/^www\./, '');
const key = (url: URL) => `${hostKey(url)}${url.pathname.replace(/\/+$/, '')}${url.search}`;

export function urlsIn(text: string): URL[] {
  const out: URL[] = [];
  for (const [found] of text.matchAll(/https?:\/\/[^\s<>"'`\]]+/gi)) {
    let s = found;
    // The end of a sentence or of a Markdown link is not part of the address.
    while (/[.,;:!?*]$/.test(s) || (s.endsWith(')') && s.split(')').length > s.split('(').length)) s = s.slice(0, -1);
    // `[a](https://x.org) and (b)`: cut where a bracket closes that was never opened.
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth < 0) {
        s = s.slice(0, i);
        break;
      }
    }
    if (URL.canParse(s)) out.push(new URL(s));
  }
  return out;
}
