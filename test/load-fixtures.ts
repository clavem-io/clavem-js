import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('./fixtures/', import.meta.url));

export interface TokenFixtures {
  publicKey: string;
  otherPublicKey: string;
  productId: number;
  /** Seconds since the epoch: 2026-12-14T12:00:00Z. */
  now: number;
  key: string;
  fingerprint: string;
  instanceId: string;
  tokens: Record<string, string>;
}

export interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export const fixtures: TokenFixtures = JSON.parse(readFileSync(dir + 'tokens.json', 'utf8'));

const rawAnswers: Record<string, Answer> = JSON.parse(readFileSync(dir + 'answers.json', 'utf8'));

function resolve(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('$token:')) {
    const token = fixtures.tokens[value.slice('$token:'.length)];
    if (!token) throw new Error(`unknown token fixture ${value}`);
    return token;
  }
  if (Array.isArray(value)) return value.map(resolve);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v)]));
  }
  return value;
}

/** The recorded License API answers, with every "$token:<name>" replaced by that fixture token. */
export const answers: Record<string, Answer> = resolve(rawAnswers) as Record<string, Answer>;
