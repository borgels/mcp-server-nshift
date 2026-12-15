/**
 * The size limit on answers.
 */

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// ---------------------------------------------------------------------------------------------------------------------
// Answer size

/** The most characters of JSON one answer may have (about 60 KB), so one answer cannot take over the AI's context. */
export const MAX_ANSWER_CHARS = 60_000;

export const TRUNCATED_NOTE =
  'The answer was cut to fit: only the first rows are given. Narrow the filters (a shorter period, a search) to see the rest.';

/**
 * An answer cut to MAX_ANSWER_CHARS: rows are dropped from the end of its first list (`shipments`,
 * `storedShipments`, `receivers` and the other lists named in LIST_KEYS), and `truncated: true` with a note is added. An answer that is still too large, or has no
 * such list, is replaced by a note: the call succeeded, and a narrower call gives the data.
 */
export function capAnswer(data: unknown): unknown {
  if (JSON.stringify(data ?? null).length <= MAX_ANSWER_CHARS) return data;
  const record = object(data);
  const key = ['shipments', 'storedShipments', 'receivers', 'senders', 'carriers', 'printJobs', 'waybills', 'alerts', 'prices', 'pickupPoints', 'consolidatedShipments', 'manifests', 'printers'].find(k => Array.isArray(record[k]));
  if (key) {
    const rows = [...(record[key] as unknown[])];
    while (rows.length > 0) {
      rows.pop();
      const cut = { ...record, [key]: rows, truncated: true, truncatedNote: TRUNCATED_NOTE };
      if (JSON.stringify(cut).length <= MAX_ANSWER_CHARS) return cut;
    }
  }
  return {
    truncated: true,
    truncatedNote: `The answer was larger than ${MAX_ANSWER_CHARS} characters and was left out. The call succeeded; ask for less (a filter, a shorter period, or one object).`,
  };
}
