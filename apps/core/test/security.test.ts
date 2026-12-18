import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { loadOrCreateToken, tokenMatches } from '../src/token.ts';
import { auth, makeApp } from './helpers.ts';

describe('request guards', async () => {
  const { app } = await makeApp();
  afterAll(() => app.close());

  it('serves /health without a token', async () => {
    const res = await app.inject({ url: '/health', headers: { host: '127.0.0.1:7420' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, protocol: '0.1.0' });
    expect(res.headers['x-trace-id']).toBeTruthy();
  });

  it('refuses API calls without the right token', async () => {
    const none = await app.inject({ url: '/v1/endpoints', headers: { host: '127.0.0.1:7420' } });
    const wrong = await app.inject({ url: '/v1/endpoints', headers: { host: '127.0.0.1:7420', authorization: 'Bearer nope' } });
    expect(none.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect((await app.inject({ url: '/v1/endpoints', headers: auth })).statusCode).toBe(200);
  });

  it('refuses a foreign Host header (DNS rebinding)', async () => {
    const res = await app.inject({ url: '/health', headers: { host: 'evil.example:7420' } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('forbidden_host');
  });

  it('refuses other web origins but allows the UI', async () => {
    const evil = await app.inject({ url: '/v1/endpoints', headers: { ...auth, origin: 'https://evil.example' } });
    const ui = await app.inject({ url: '/v1/endpoints', headers: { ...auth, origin: 'http://127.0.0.1:5173' } });
    expect(evil.statusCode).toBe(403);
    expect(ui.statusCode).toBe(200);
  });

  it('answers unknown routes with a JSON 404', async () => {
    const res = await app.inject({ url: '/v1/nothing', headers: auth });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'not_found' });
  });
});

describe('config', () => {
  it('refuses to listen beyond loopback unless LAN is allowed', () => {
    expect(() => loadConfig({ HERMIONE_HOST: '0.0.0.0' })).toThrow(/127\.0\.0\.1 only/);
    expect(loadConfig({ HERMIONE_HOST: '0.0.0.0', HERMIONE_ALLOW_LAN: '1' }).host).toBe('0.0.0.0');
    expect(loadConfig({}).host).toBe('127.0.0.1');
  });

  it('rejects a bad port', () => {
    expect(() => loadConfig({ HERMIONE_PORT: 'abc' })).toThrow(/port/);
  });
});

describe('token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermione-token-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('creates a long random token once and reuses it', () => {
    const first = loadOrCreateToken(dir);
    const second = loadOrCreateToken(dir);
    expect(first.token.length).toBeGreaterThanOrEqual(43);
    expect(second.token).toBe(first.token);
    expect(readFileSync(first.path, 'utf8').trim()).toBe(first.token);
  });

  it('compares tokens safely', () => {
    expect(tokenMatches('abc', 'abc')).toBe(true);
    expect(tokenMatches('abc', 'abd')).toBe(false);
    expect(tokenMatches('abc', 'ab')).toBe(false);
    expect(tokenMatches('abc', undefined)).toBe(false);
  });
});
