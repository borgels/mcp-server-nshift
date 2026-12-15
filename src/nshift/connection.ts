import { z } from 'zod/v4';
import { NshiftHttpError } from '../errors.js';
import type { UpstreamClient } from './client.js';

/**
 * The connection check: one small read per nShift function the everyday tools need, so a connection that cannot work
 * says why, and a missing function (nShift sells them as license keys) is named. Nothing from nShift's answers is
 * passed on but whether each read worked.
 */

export const CONNECTION_REASONS = ['key_invalid', 'functions_missing', 'unavailable', 'failed'] as const;
export type ConnectionReason = (typeof CONNECTION_REASONS)[number];

/** The functions checked: nShift's name for each, what it is for, and a read that needs it. */
export const CHECKED_FUNCTIONS = [
  { function: 'REST API Store', usedFor: 'stored shipments, find_order', path: '/stored-shipments', query: { status: 'invalid' } },
  { function: 'REST API AddressBook', usedFor: 'senders and receivers', path: '/addresses/senders', query: { since: '20000101', page: 0 } },
  { function: 'REST API Shipment History', usedFor: 'search_shipments, get_shipment, find_order, overview', path: '/shipments-history', query: { page: 0, status: 'cancelled' } },
] as const;

export const connectionOutputShape = {
  connected: z.boolean().describe('True when nShift accepted the API key id and secret.'),
  reason: z.enum(CONNECTION_REASONS).nullable().describe('Why it does not fully work, when it does not.'),
  message: z.string().describe('What to do, in plain words.'),
  functions: z
    .array(z.strictObject({ function: z.string(), usedFor: z.string(), allowed: z.boolean() }))
    .describe('Each checked nShift function and whether the key may use it.'),
  missingFunctions: z.array(z.string()).describe('Functions the account or key lacks (license keys in nShift Delivery under Help > Session).'),
};

const MESSAGES: Record<ConnectionReason | 'ok', string> = {
  ok: 'nShift accepted the API key, and stored shipments, the address book and the shipment history can be used. Printing, prices and pickup points need their own functions; a tool that lacks one says so.',
  key_invalid:
    'nShift did not accept the API key: the id or the secret is wrong, or the key was deleted. Make a new key in nShift Delivery under Maintenance > API keys (type Web Services (REST)) and connect again.',
  functions_missing:
    'nShift accepted the API key, but the account lacks some functions, or the key is limited to a profile group that cannot use them. The functions are ordered from nShift; the ones present can be used now.',
  unavailable: 'nShift did not answer. Try again in a moment.',
  failed: 'The check could not reach nShift. Try again in a moment.',
};

type Outcome = 'allowed' | 'not_allowed' | 'key_invalid' | 'unavailable' | 'failed';

function outcomeOf(error: unknown): Outcome {
  if (error instanceof NshiftHttpError) {
    if (error.status === 401) return 'key_invalid';
    if (error.status === 403) return 'not_allowed';
    if (error.status === 429 || error.status >= 500) return 'unavailable';
    // A 400 or 404 means nShift took the key and looked: the function is there.
    if (error.status === 400 || error.status === 404) return 'allowed';
    return 'failed';
  }
  return 'failed';
}

export async function checkConnection(client: UpstreamClient) {
  const outcomes = await Promise.all(
    CHECKED_FUNCTIONS.map(async check => {
      try {
        await client.get(check.path, check.query);
        return 'allowed' as Outcome;
      } catch (error) {
        return outcomeOf(error);
      }
    }),
  );
  const functions = CHECKED_FUNCTIONS.map((check, index) => ({ function: check.function, usedFor: check.usedFor, allowed: outcomes[index] === 'allowed' }));
  const missingFunctions = functions.filter((_, index) => outcomes[index] === 'not_allowed').map(entry => entry.function);
  let reason: ConnectionReason | null = null;
  if (outcomes.includes('key_invalid')) reason = 'key_invalid';
  else if (outcomes.every(outcome => outcome === 'unavailable')) reason = 'unavailable';
  else if (outcomes.every(outcome => outcome === 'failed' || outcome === 'unavailable')) reason = 'failed';
  else if (missingFunctions.length > 0) reason = 'functions_missing';
  const connected = reason === null || reason === 'functions_missing';
  return { connected, reason, message: MESSAGES[reason ?? 'ok'], functions, missingFunctions };
}
