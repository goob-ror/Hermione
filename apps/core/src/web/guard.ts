// Every byte Hermione gets from the web goes through here. Pages are untrusted and models can be
// talked into opening things, so this decides by the real address, not by the name: the home
// network, other programs on this computer and Hermione's own service stay out of reach.
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, connect, isIP, type AddressInfo, type Socket } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { ToolError } from '../tools/workspace.ts';

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
/** Only 2000::/3 is the public IPv6 internet; these parts of it are special or wrap an IPv4 address. */
const PUBLIC6 = new BlockList();
PUBLIC6.addSubnet('2000::', 3, 'ipv6');
const SPECIAL6 = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) SPECIAL6.addSubnet(net, bits, 'ipv6');

export function isPublic(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return !PRIVATE.check(ip, 'ipv4');
  return kind === 6 && PUBLIC6.check(ip, 'ipv6') && !SPECIAL6.check(ip, 'ipv6');
}

const bare = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

/** An address of this computer, as a dev server has. */
export function isLoopback(host: string): boolean {
  const h = bare(host);
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

const portOf = (url: URL) => Number(url.port) || (url.protocol === 'https:' ? 443 : 80);

/** Checks an address the model wants to open, before anyone is asked about it. */
export function checkUrl(input: string, ownPorts: ReadonlySet<number>): { url: URL; local: boolean } {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(input.trim()) && !/^[\w.-]+:\d+(\/|$)/.test(input.trim()) ? input.trim() : `https://${input.trim()}`);
  } catch {
    throw new ToolError('That is not a web address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolError('Only http and https addresses can be opened.');
  if (url.username || url.password) throw new ToolError('Addresses with a name or password in them are not opened.');
  const local = isLoopback(url.hostname);
  if (local && ownPorts.has(portOf(url))) throw new ToolError("That is Hermione's own address. It is off limits.");
  if (!local && isIP(bare(url.hostname)) && !isPublic(bare(url.hostname))) throw new ToolError('That address is on a private network. Only the public web and this computer can be opened.');
  return { url, local };
}

/** What one request may reach: the public web, plus at most one address on this computer. */
export class Guard {
  private readonly local: string | undefined;

  /** `local` is an address on this computer that the user has said yes to. */
  constructor(local?: URL) {
    this.local = local && `${bare(local.hostname)}:${portOf(local)}`;
  }

  /** The one real address to connect to. Connecting to the name instead would look it up again,
   * and it could then answer differently. */
  async address(host: string, port: number): Promise<string> {
    const name = bare(host);
    if (isLoopback(name)) {
      if (`${name}:${port}` !== this.local) throw new ToolError(`${name}:${port} is on this computer and was not allowed.`);
      return isIP(name) ? name : '127.0.0.1';
    }
    const found = isIP(name) ? [{ address: name }] : await lookup(name, { all: true }).catch(() => []);
    if (!found.length) throw new ToolError(`There is no site called ${name}.`);
    if (!found.every((f) => isPublic(f.address))) throw new ToolError(`${name} leads to a private network. It was not opened.`);
    return (found.find((f) => isIP(f.address) === 4) ?? found[0]!).address;
  }
}

export interface Fetched {
  url: URL;
  type: string;
  charset: string;
  bytes: Buffer;
}

const MAX_BYTES = 15 * 1024 * 1024;
const TIMEOUT_MS = 25_000;
const AGENT = 'Hermione/0.1 (personal assistant; reads pages for its user)';

/** Downloads one address, following redirects. Each hop is checked like the first. */
export async function download(start: URL, guard: Guard, signal: AbortSignal): Promise<Fetched> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const both = AbortSignal.any([signal, timeout]);
  let url = start;
  try {
    for (let hops = 0; hops <= 6; hops++) {
      const address = await guard.address(url.hostname, portOf(url));
      const res = await request(url, address, both);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.destroy();
        url = checkUrl(new URL(res.headers.location, url).href, new Set()).url;
        continue;
      }
      if (status >= 400) {
        res.destroy();
        const why = status === 404 || status === 410 ? 'has no such page' : status === 401 || status === 403 || status === 429 ? 'does not let automatic readers in' : 'answered with an error';
        throw new ToolError(`${url.hostname} ${why} (HTTP ${status}).`);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res as AsyncIterable<Buffer>) {
        if ((size += chunk.length) > MAX_BYTES) {
          res.destroy();
          throw new ToolError('That is larger than 15 MB. It was not downloaded.');
        }
        chunks.push(chunk);
      }
      const [type = '', ...rest] = (res.headers['content-type'] ?? '').split(';');
      const charset = /charset="?([\w-]+)/i.exec(rest.join(';'))?.[1] ?? '';
      return { url, type: type.trim().toLowerCase(), charset, bytes: unpack(Buffer.concat(chunks), res.headers['content-encoding']) };
    }
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof ToolError) throw err;
    if (timeout.aborted) throw new ToolError(`${url.hostname} took too long to answer.`);
    throw new ToolError(`${url.hostname} could not be reached.`);
  }
  throw new ToolError(`${start.hostname} keeps sending visitors on to other addresses.`);
}

function request(url: URL, address: string, signal: AbortSignal): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const family = isIP(address);
    const req = (url.protocol === 'https:' ? https : http).get(
      url,
      {
        signal,
        agent: false,
        lookup: (_host, opts, done) => (opts.all ? done(null, [{ address, family }]) : done(null, address, family)),
        headers: { 'user-agent': AGENT, accept: 'text/html,application/xhtml+xml,application/pdf,text/*;q=0.9,*/*;q=0.5', 'accept-language': 'en,*;q=0.5', 'accept-encoding': 'identity' },
      },
      resolve,
    );
    req.on('error', reject);
  });
}

/** Some servers compress even when asked not to. */
function unpack(bytes: Buffer, encoding = ''): Buffer {
  const opts = { maxOutputLength: MAX_BYTES };
  if (encoding === 'gzip') return gunzipSync(bytes, opts);
  if (encoding === 'br') return brotliDecompressSync(bytes, opts);
  if (encoding === 'deflate') return inflateSync(bytes, opts);
  return bytes;
}

/** A proxy for one browser run. The browser is told to send everything through it, so pictures,
 * scripts and redirects of a page are held to the same rule as the page. */
export async function startProxy(guard: Guard): Promise<{ port: number; close: () => void }> {
  const open = new Set<Socket>();
  const track = (s: Socket) => {
    open.add(s);
    s.on('close', () => open.delete(s)).on('error', () => s.destroy());
  };
  const server = http.createServer((req, res) => {
    const url = URL.canParse(req.url ?? '') ? new URL(req.url!) : undefined;
    if (url?.protocol !== 'http:') return void res.writeHead(400).end();
    guard.address(url.hostname, portOf(url)).then(
      (host) => {
        const { 'proxy-connection': _, ...headers } = req.headers;
        const up = http.request({ host, port: portOf(url), method: req.method, path: url.pathname + url.search, headers: { ...headers, host: url.host }, agent: false }, (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        });
        up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
        res.on('close', () => up.destroy());
        req.pipe(up);
      },
      () => res.writeHead(403).end(),
    );
  });
  server.on('connection', track);
  server.on('connect', (req, client: Socket, head: Buffer) => {
    const target = URL.canParse(`http://${req.url}`) ? new URL(`http://${req.url}`) : undefined;
    const port = Number(/:(\d+)$/.exec(req.url ?? '')?.[1]);
    if (!target || !port) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    guard.address(target.hostname, port).then(
      (host) => {
        if (client.destroyed) return;
        const up = connect(port, host, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          up.write(head);
          up.pipe(client).pipe(up);
        });
        track(up);
        up.on('close', () => client.destroy());
        client.on('close', () => up.destroy());
      },
      () => client.end('HTTP/1.1 403 Forbidden\r\n\r\n'),
    );
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.close();
      for (const s of open) s.destroy();
    },
  };
}
