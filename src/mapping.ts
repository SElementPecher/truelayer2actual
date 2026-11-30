import { z } from 'zod';

/**
 * Which TrueLayer field feeds each Actual field the user may remap. Everything
 * else (date, amount, cleared, imported ID) is fixed.
 */
export const PAYEE_SOURCES = [
  'merchant_name',
  'counter_party_preferred_name',
  'provider_merchant_name',
  'provider_reference',
  'description',
] as const;

export const NOTES_SOURCES = [
  'description',
  'merchant_name',
  'counter_party_preferred_name',
  'provider_merchant_name',
  'provider_reference',
  'transaction_classification',
  'none',
] as const;

export type TrueLayerSource = (typeof NOTES_SOURCES)[number];

export const FieldMappingSchema = z.object({
  payee: z.enum(PAYEE_SOURCES).default('merchant_name'),
  notes: z.enum(NOTES_SOURCES).default('description'),
  /** Turn SHOUTY payee names into normal capitalisation. */
  tidyPayee: z.boolean().default(false),
  /** Same for the notes. */
  tidyNotes: z.boolean().default(false),
});

export type FieldMapping = z.infer<typeof FieldMappingSchema>;

/** Matches the app's behaviour before mapping existed. */
export const DEFAULT_MAPPING: FieldMapping = {
  payee: 'merchant_name',
  notes: 'description',
  tidyPayee: false,
  tidyNotes: false,
};

/** Names shown in the dashboard; `meta.*` mirrors TrueLayer's response shape. */
export const SOURCE_LABELS: Record<TrueLayerSource, string> = {
  merchant_name: 'merchant_name',
  counter_party_preferred_name: 'meta.counter_party_preferred_name',
  provider_merchant_name: 'meta.provider_merchant_name',
  provider_reference: 'meta.provider_reference',
  description: 'description',
  transaction_classification: 'transaction_classification',
  none: 'Leave blank',
};

/** The subset of a transaction the mapping reads (also what is kept as a sample). */
export interface MappableTransaction {
  merchant_name?: string;
  description: string;
  meta?: {
    counter_party_preferred_name?: string;
    provider_merchant_name?: string;
    provider_reference?: string;
  };
  transaction_classification?: string[];
}

/** Value of one TrueLayer field, or `undefined` when the bank left it empty. */
export function sourceValue(t: MappableTransaction, source: TrueLayerSource): string | undefined {
  let value: string | undefined;
  switch (source) {
    case 'merchant_name':
      value = t.merchant_name;
      break;
    case 'counter_party_preferred_name':
      value = t.meta?.counter_party_preferred_name;
      break;
    case 'provider_merchant_name':
      value = t.meta?.provider_merchant_name;
      break;
    case 'provider_reference':
      value = t.meta?.provider_reference;
      break;
    case 'description':
      value = t.description;
      break;
    case 'transaction_classification':
      value = t.transaction_classification?.filter((c) => c.trim()).join(', ');
      break;
    case 'none':
      return undefined;
  }
  return value && value.trim() ? value : undefined;
}

/** Words of this many letters or fewer are left alone: GB, KFC, B&M, PLC. */
const SHORT_WORD = 3;

/**
 * Give words written entirely in capitals normal capitalisation
 * (`ACME FOODS GB` becomes `Acme Foods GB`). Anything with a
 * lowercase letter is left as the bank wrote it, and so are codes containing
 * digits (`7ABCDEF`) and short words, which are usually acronyms.
 */
export function tidyCase(text: string): string {
  return text
    .split(/(\s+)/)
    .map((token) => {
      if (/[a-z]/.test(token) || /\d/.test(token)) return token;
      return token.replace(/[A-Z]+/g, (run) =>
        run.length <= SHORT_WORD ? run : run[0] + run.slice(1).toLowerCase()
      );
    })
    .join('');
}

export interface MappedText {
  payee_name?: string;
  notes?: string;
}

/**
 * Apply a mapping. An empty payee source falls back to `description` so a
 * payee is never lost; notes simply stay empty.
 */
export function applyMapping(t: MappableTransaction, mapping: FieldMapping): MappedText {
  const payee = sourceValue(t, mapping.payee) ?? sourceValue(t, 'description') ?? t.description;
  const notes = sourceValue(t, mapping.notes);
  return {
    payee_name: mapping.tidyPayee ? tidyCase(payee) : payee,
    notes: notes !== undefined && mapping.tidyNotes ? tidyCase(notes) : notes,
  };
}

/** The mapping for a connection, or the defaults when none was saved. */
export function mappingFor(
  mappings: Record<string, FieldMapping> | undefined,
  connectionId: string
): FieldMapping {
  return { ...DEFAULT_MAPPING, ...(mappings?.[connectionId] ?? {}) };
}
