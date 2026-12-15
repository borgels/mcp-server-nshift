import { createHash } from 'node:crypto';
import { errorStatus } from '../batch.js';
import type { UpstreamClient } from './client.js';

/**
 * Guards on the changes that can cost money (sending a shipment to a carrier, booking a pickup, closing a consolidated
 * shipment). They hold whatever an embedding host decides:
 *
 * - The same change repeated within REPEAT_WINDOW_MS is refused unless the call says `allowDuplicate: true`, so a
 *   retried call does not buy the same freight twice. Only a hash of the change and of the account is kept, in this
 *   process, for that window; never an answer.
 * - An account makes at most MAX_PER_WINDOW such changes per window through this process.
 *
 * conformance: not an answer cache (hashes of requests, for the repeat guard).
 */

export const REPEAT_WINDOW_MS = 10 * 60 * 1000;
export const MAX_PER_WINDOW = 50;
/** The most shipments one call may touch (a pickup booking: nShift's own limit is 50). */
export const MAX_SHIPMENTS_PER_CALL = 50;
const MAX_REMEMBERED = 10_000;

// conformance: not an answer cache (request hashes with the end of their window)
const recent = new Map<string, number>();
// conformance: not an answer cache (counts per account within the window)
const counted = new Map<string, number[]>();

function prune(now: number): void {
  for (const [key, until] of recent) {
    if (until > now && recent.size <= MAX_REMEMBERED) break;
    recent.delete(key);
  }
  for (const [scope, slots] of counted) {
    const live = slots.filter(until => until > now);
    if (live.length === 0) counted.delete(scope);
    else if (live.length !== slots.length) counted.set(scope, live);
  }
}

const normal = (part: unknown) => (typeof part === 'string' ? part.trim().toLowerCase().replace(/\s+/g, ' ') : String(part ?? ''));

/** The hash of one change on one account: nothing of either can be read back from it. */
export function changeKey(scope: string, parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify([scope, ...parts.map(normal)])).digest('hex');
}

/** For tests: forget every change. */
export function forgetChanges(): void {
  recent.clear();
  counted.clear();
}

/** Thrown when the same change was made less than REPEAT_WINDOW_MS ago; nothing was sent. */
export class RepeatedChangeError extends Error {
  constructor(what: string) {
    super(
      `Refused: ${what} was sent through this server less than ${REPEAT_WINDOW_MS / 60_000} minutes ago, or is being sent right now, so this looks like a repeated call. Nothing was sent and no freight was bought. Check find_order or search_shipments first; to do it again on purpose, repeat the call with allowDuplicate: true.`,
    );
    this.name = 'RepeatedChangeError';
  }
}

/** Thrown when an account has made MAX_PER_WINDOW such changes in the window; nothing was sent. */
export class ChangeLimitError extends Error {
  constructor() {
    super(
      `Refused: this account has sent ${MAX_PER_WINDOW} shipments, pickups or closings through this server in the last ${REPEAT_WINDOW_MS / 60_000} minutes, the most allowed. Wait, or do the rest in nShift Delivery itself. Nothing was sent.`,
    );
    this.name = 'ChangeLimitError';
  }
}

/** Whether an error after the request means the change was certainly not made (a 4xx other than 408). */
function certainlyNotMade(error: unknown): boolean {
  const status = errorStatus(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

/**
 * Run one change that can cost money under the guards: held before it is sent (synchronously, so two equal calls at
 * the same time cannot both get through) and released only when it was certainly not made.
 */
export async function guarded<T>(client: UpstreamClient, parts: readonly unknown[], what: string, allowDuplicate: boolean | undefined, run: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const scope = client.bookingScope ?? 'unscoped';
  const key = changeKey(scope, parts);
  prune(now);
  const until = recent.get(key);
  if (allowDuplicate !== true && until !== undefined && until > now) throw new RepeatedChangeError(what);
  if ((counted.get(scope)?.length ?? 0) >= MAX_PER_WINDOW) throw new ChangeLimitError();
  const slot = now + REPEAT_WINDOW_MS;
  const previous = recent.get(key);
  recent.delete(key);
  recent.set(key, slot);
  counted.set(scope, [...(counted.get(scope) ?? []), slot]);
  try {
    return await run();
  } catch (error) {
    if (certainlyNotMade(error)) {
      if (previous !== undefined && previous > Date.now()) recent.set(key, previous);
      else recent.delete(key);
      const slots = counted.get(scope);
      if (slots) {
        const index = slots.indexOf(slot);
        if (index >= 0) slots.splice(index, 1);
      }
    }
    throw error;
  }
}

/** The guards as numbers, for a host that holds them across processes. */
export const MONEY_GUARDS = Object.freeze({
  repeatWindowMs: REPEAT_WINDOW_MS,
  maxPerWindow: MAX_PER_WINDOW,
  heldPer: 'process' as const,
});
