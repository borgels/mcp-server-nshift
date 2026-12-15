import { z } from 'zod/v4';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import { array, compact, num, object, str, passthrough, type AddressInput } from './values.js';

/**
 * The address book (senders and receivers), pickup points (agents) and zip code checks. Senders are read only: they
 * are the company's own addresses and carry the accounts cash on delivery is paid to. Receivers can be created and
 * changed, but never with an account: the input has no field for one.
 */

/** nShift's "since" for the whole address book: everything changed after 2000. */
const ALL_SINCE = '20000101';

export const AGENT_TYPES = [
  'BRING', 'BRINGMANNED', 'BRINGBOX', 'BRINGPARCELCONNECT', 'BUSSGODS', 'DHLPARCELCONNECT', 'DHLSP', 'DHLSPCOD', 'DPD', 'DPDBALTICS',
  'GLS', 'ITELLA', 'ITELLASP', 'POSTI', 'LP', 'MHM', 'MHT', 'MHA', 'MHN', 'MHLQ', 'MHU', 'MHR', 'MHP', 'POSTNORD', 'POSTNORDINDOORLOCKER',
  'POSTNORDMYPACKBOX', 'PP', 'PPFI', 'SBTL', 'SBTLFI', 'SBTLFIPA', 'SBTLBOX', 'SCHENKERSEPOE', 'UPS', 'INPOST', 'INPOSTINT', 'DPDFR',
  'GLSDKAPI', 'GLSFIAPI', 'GLSPLAPI', 'DHLNL', 'EVRI', 'EVRIINT', 'OMNIPAR', 'OMNIPOST', 'HERMESBYBRING', 'BPOSTLOCKER', 'BPOSTSHOP',
  'BCMSE', 'PAKETTIPISTE', 'INSTABEEIBFLEX', 'INSTABEEIBSP', 'INSTABEEIBLR', 'INSTABEEBF', 'INSTABEEBSP', 'INSTABEEBLR',
] as const;

const pickupPoint = z.strictObject({
  id: z.string().nullable().describe('Give this as pickupPoint when creating the shipment.'),
  name: z.string().nullable(),
  address1: z.string().nullable(),
  address2: z.string().nullable(),
  zipcode: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string().nullable(),
  openingHours: z.string().nullable(),
});

export const pickupPointsOutputShape = { pickupPoints: z.array(pickupPoint) };

export async function findPickupPoints(
  client: UpstreamClient,
  input: { type: (typeof AGENT_TYPES)[number]; country: string; zipcode?: string; street?: string; id?: string },
) {
  if ((input.id === undefined) === (input.zipcode === undefined)) {
    throw new Error('Refused: give either zipcode (with street, if known) or id, not both. Nothing was read.');
  }
  const raw = await client.get('/addresses/agents', { type: input.type, country: input.country, zip: input.zipcode, street: input.street, id: input.id });
  return {
    pickupPoints: array(raw).map(entry => {
      const a = object(entry);
      return {
        id: str(a.id),
        name: str(a.name),
        address1: str(a.address1),
        address2: str(a.address2),
        zipcode: str(a.zipcode),
        city: str(a.city),
        country: str(a.countryCode),
        openingHours: str(a.openingHours),
      };
    }),
  };
}

export const zipcodeOutputShape = {
  zipcode: z.string(),
  country: z.string(),
  valid: z.boolean().nullable(),
  city: z.string().nullable(),
  pattern: z.string().nullable().describe("The country's zip code pattern, e.g. NNNN."),
  box: z.boolean().nullable().describe('A post box zip code.'),
  rural: z.boolean().nullable(),
};

export async function lookupZipcode(client: UpstreamClient, input: { zipcode: string; country: string }) {
  const raw = object(await client.get('/addresses/zipcodes', { zip: input.zipcode, country: input.country, sanitize: 'false' }));
  return {
    zipcode: input.zipcode,
    country: input.country,
    valid: typeof raw.valid === 'boolean' ? raw.valid : null,
    city: str(raw.city),
    pattern: str(raw.pattern),
    box: typeof raw.box === 'boolean' ? raw.box : null,
    rural: typeof raw.rural === 'boolean' ? raw.rural : null,
  };
}

/** One page of the address book, or one entry by id or quick id; without accounts and carrier credentials. */
async function addressBook(
  client: UpstreamClient,
  kind: 'senders' | 'receivers',
  input: { id?: string; quickId?: string; changedSince?: string; page?: number },
) {
  const idParam = kind === 'senders' ? 'senderId' : 'receiverId';
  const since = input.changedSince ? input.changedSince.replaceAll('-', '') : ALL_SINCE;
  const query =
    input.id !== undefined || input.quickId !== undefined
      ? { [idParam]: input.id, quickId: input.quickId }
      : { since, page: (input.page ?? 1) - 1 };
  const raw = object(await client.get(`/addresses/${kind}`, query));
  return {
    page: (num(raw.page) ?? 0) + 1,
    totalPages: num(raw.totalPages),
    [kind]: passthrough(array(raw.senderReceiverData)),
  };
}

export const listSenders = (client: UpstreamClient, input: { quickId?: string; page?: number }) => addressBook(client, 'senders', input);

export const listReceivers = (client: UpstreamClient, input: { changedSince?: string; page?: number }) => addressBook(client, 'receivers', input);

export async function getReceiver(client: UpstreamClient, input: { receiverId?: string; quickId?: string }) {
  if ((input.receiverId === undefined) === (input.quickId === undefined)) {
    throw new Error('Refused: give receiverId or quickId. Nothing was read.');
  }
  const result = await addressBook(client, 'receivers', { id: input.receiverId, quickId: input.quickId });
  const list = result.receivers as unknown[];
  return { found: list.length > 0, receiver: list[0] ?? null };
}

/** The address fields as nShift's address book takes them. */
function bookAddress(value: Partial<AddressInput>): Record<string, unknown> {
  return compact({ ...value, residential: value.residential === undefined ? undefined : String(value.residential) });
}

export interface ReceiverInput {
  quickId?: string;
  address: AddressInput;
  deliveryAddress?: AddressInput;
  orgNo?: string;
  vatNo?: string;
  freeText1?: string;
  freeText2?: string;
}

const addressResponse = (raw: unknown) => {
  const record = object(raw);
  return { receiverId: str(record.id), quickId: str(record.quickId), created: str(record.created), changed: str(record.changed) };
};

export async function createReceiver(client: UpstreamClient, input: ReceiverInput) {
  const body = compact({
    quickId: input.quickId,
    postalAddress: bookAddress(input.address),
    deliveryAddress: input.deliveryAddress ? bookAddress(input.deliveryAddress) : undefined,
    orgNo: input.orgNo,
    vatNo: input.vatNo,
    freeText1: input.freeText1,
    freeText2: input.freeText2,
  });
  return addressResponse(await client.post('/addresses/receivers', body));
}

export async function updateReceiver(
  client: UpstreamClient,
  input: { receiverId: string; changes: Partial<Omit<ReceiverInput, 'address' | 'deliveryAddress'>> & { address?: Partial<AddressInput>; deliveryAddress?: Partial<AddressInput> } },
) {
  const changes = input.changes;
  const body = compact({
    quickId: changes.quickId,
    postalAddress: changes.address ? bookAddress(changes.address) : undefined,
    deliveryAddress: changes.deliveryAddress ? bookAddress(changes.deliveryAddress) : undefined,
    orgNo: changes.orgNo,
    vatNo: changes.vatNo,
    freeText1: changes.freeText1,
    freeText2: changes.freeText2,
  });
  if (Object.keys(body).length === 0) throw new Error('Refused: no changes were given. Nothing was changed.');
  const raw = await client.patch(`/addresses/receivers/${encodePathParam(input.receiverId)}`, body);
  return { ...addressResponse(raw), receiverId: str(object(raw).id) ?? input.receiverId };
}
