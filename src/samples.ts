import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';
import { atomicWriteFile } from './util/fs.js';
import { withStateLock } from './util/lock.js';
import type { TrueLayerTransaction } from './clients/truelayer.js';

/** How many recent transactions are kept per connection for the mapping page. */
export const SAMPLE_LIMIT = 5;

/**
 * The parts of a transaction the mapping page needs to show examples. IDs,
 * balances and account numbers are deliberately not kept.
 */
export interface SampleTransaction {
  timestamp: string;
  /** Signed so a spend is negative, whatever the account type. */
  amount: number;
  description: string;
  merchant_name?: string;
  meta?: { counter_party_preferred_name?: string; provider_reference?: string };
  transaction_classification?: string[];
  /** Everything the bank sent that is safe to show, flattened (e.g. `meta.provider_reference`). */
  raw?: Record<string, string>;
}

type SampleStore = Record<string, SampleTransaction[]>;

let samplesPath: string | null = null;

/** Override where samples.json is read/written (used by tests). */
export function setSamplesPathForTests(p: string | null): void {
  samplesPath = p;
}

function pathResolve(): string {
  return (samplesPath ??= path.join(process.cwd(), 'data', 'samples.json'));
}

function readStore(): SampleStore {
  try {
    const raw = JSON.parse(fs.readFileSync(pathResolve(), 'utf-8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as SampleStore) : {};
  } catch {
    return {};
  }
}

/** Keys that identify a transaction or account rather than describe it. */
const SENSITIVE_KEY = /(^|[._])(id|ids)$|iban|sort_?code|account_?number|card_?number|pan$/i;
const MAX_RAW_VALUE = 200;

function scalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value.slice(0, MAX_RAW_VALUE) : undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/**
 * Flatten the descriptive fields of a transaction so the mapping page can show
 * exactly what the bank returned. IDs, balances and account numbers are left out.
 */
export function rawFields(t: TrueLayerTransaction): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (key: string, value: unknown) => {
    const v = scalar(value);
    if (v !== undefined && !SENSITIVE_KEY.test(key)) out[key] = v;
  };
  add('merchant_name', t.merchant_name);
  add('description', t.description);
  add('transaction_type', t.transaction_type);
  add('transaction_category', t.transaction_category);
  add('status', t.status);
  const classification = t.transaction_classification?.filter((c) => c.trim()).join(', ');
  add('transaction_classification', classification);
  for (const [key, value] of Object.entries(t.meta ?? {})) add(`meta.${key}`, value);
  return out;
}

export function toSample(t: TrueLayerTransaction, isCard: boolean): SampleTransaction {
  const meta = {
    counter_party_preferred_name: t.meta?.counter_party_preferred_name,
    provider_reference: t.meta?.provider_reference,
  };
  return {
    timestamp: t.timestamp,
    amount: isCard ? -t.amount : t.amount,
    description: t.description,
    ...(t.merchant_name ? { merchant_name: t.merchant_name } : {}),
    ...(meta.counter_party_preferred_name || meta.provider_reference ? { meta } : {}),
    ...(t.transaction_classification?.length
      ? { transaction_classification: t.transaction_classification }
      : {}),
    raw: rawFields(t),
  };
}

function sampleKey(s: SampleTransaction): string {
  return `${s.timestamp}|${s.amount}|${s.description}`;
}

/** Merge new samples into existing ones: newest first, no repeats, capped. */
export function mergeSamples(
  existing: SampleTransaction[],
  incoming: SampleTransaction[],
  limit = SAMPLE_LIMIT
): SampleTransaction[] {
  const seen = new Set<string>();
  const merged: SampleTransaction[] = [];
  for (const s of [...incoming, ...existing]) {
    const key = sampleKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(s);
  }
  merged.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return merged.slice(0, limit);
}

/**
 * Remember the newest transactions seen for a connection. Best effort: a
 * failure here must never fail a sync.
 */
export async function recordSamples(
  connectionId: string,
  txns: TrueLayerTransaction[],
  isCard: boolean
): Promise<void> {
  if (txns.length === 0) return;
  try {
    await withStateLock(async () => {
      const store = readStore();
      store[connectionId] = mergeSamples(
        store[connectionId] ?? [],
        txns.map((t) => toSample(t, isCard))
      );
      // Real merchants and amounts: keep it as private as tokens.json.
      atomicWriteFile(pathResolve(), JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    });
  } catch (err) {
    logger.debug('Could not save example transactions:', err instanceof Error ? err.message : String(err));
  }
}

export function loadSamples(connectionId: string): SampleTransaction[] {
  const list = readStore()[connectionId];
  return Array.isArray(list) ? list : [];
}

/** Drop a connection's samples (when the connection is deleted). */
export async function removeSamples(connectionId: string): Promise<void> {
  try {
    await withStateLock(async () => {
      const store = readStore();
      if (!(connectionId in store)) return;
      delete store[connectionId];
      atomicWriteFile(pathResolve(), JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    });
  } catch (err) {
    logger.debug('Could not remove example transactions:', err instanceof Error ? err.message : String(err));
  }
}
