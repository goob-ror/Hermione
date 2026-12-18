import { Value } from '@sinclair/typebox/value';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ClientMessage, EndpointCreate, HermioneEvent } from '../src/index.ts';

describe('protocol', () => {
  it('accepts a well-formed event and rejects an unknown type', () => {
    const ok = { seq: 1, at: '2026-12-18T00:00:00Z', type: 'token.delta', data: { turnId: 't1', delta: 'hi' } };
    expect(Value.Check(HermioneEvent, ok)).toBe(true);
    expect(Value.Check(HermioneEvent, { ...ok, type: 'token.unknown' })).toBe(false);
  });

  it('rejects extra fields on endpoint input', () => {
    expect(Value.Check(EndpointCreate, { name: 'x', baseUrl: 'http://127.0.0.1:8080/v1' })).toBe(true);
    expect(Value.Check(EndpointCreate, { name: 'x', baseUrl: 'u', secret: 1 })).toBe(false);
  });

  it('validates client socket messages', () => {
    expect(Value.Check(ClientMessage, { type: 'subscribe', after: 3 })).toBe(true);
    expect(Value.Check(ClientMessage, { type: 'subscribe', after: -1 })).toBe(false);
  });

  it('generated schema file is valid JSON and contains the endpoint schema', () => {
    const file = new URL('../schema/hermione.schema.json', import.meta.url);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    expect(doc.$defs.Endpoint.$id).toBe('Endpoint');
    expect(doc.$defs.HermioneEvent.anyOf.length).toBeGreaterThan(5);
  });
});
