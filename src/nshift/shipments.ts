import { z } from 'zod/v4';
import { nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import { guarded, MAX_SHIPMENTS_PER_CALL } from './guards.js';
import {
  amountString,
  array,
  bool,
  compact,
  dateBound,
  isoTime,
  num,
  object,
  printConfig,
  shipmentBody,
  ShipmentInputError,
  str,
  passthrough,
  type ShipmentInput,
} from './values.js';

/**
 * Shipments: the history (printed shipments, up to six months back), the feed of newly printed shipments, stored
 * shipments (drafts that have not been sent), creating, returning and cancelling, and the price of a shipment.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Forms

const party = z.strictObject({
  name: z.string().nullable(),
  zipcode: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string().nullable(),
  quickId: z.string().nullable().describe("The quick id in nShift Delivery's address book, when it has one."),
});

export const shipmentSummary = z.strictObject({
  id: z.string().nullable().describe("nShift's id of the shipment."),
  status: z
    .string()
    .nullable()
    .describe('printed, dispatching, outfordelivery, delivering, delivered, partdelivered, returned or cancelled (lower case).'),
  shipmentNo: z.string().nullable().describe("The carrier's shipment number."),
  orderNo: z.string().nullable(),
  reference: z.string().nullable().describe("The sender's reference."),
  serviceId: z.string().nullable(),
  parcelCount: z.number().nullable(),
  parcels: z
    .array(
      z.strictObject({
        parcelNo: z.string().nullable().describe('Tracking number of the parcel.'),
        returnParcelNo: z.string().nullable(),
        reference: z.string().nullable(),
        partOrderNo: z.string().nullable().describe('Part order number of the parcel group in a consolidated shipment.'),
      }),
    )
    .describe('The parcels and their tracking numbers.'),
  sender: party,
  receiver: party,
  returnShipment: z.boolean().nullable(),
  consolidated: z.boolean().nullable(),
  shipDate: z.string().nullable().describe('ISO 8601.'),
  printed: z.string().nullable().describe('When it was printed (sent to the carrier), ISO 8601.'),
  created: z.string().nullable(),
  changed: z.string().nullable(),
});
export type ShipmentSummary = z.infer<typeof shipmentSummary>;

const MAX_PARCELS_SHOWN = 50;

function partyForm(record: Record<string, unknown>, prefix: 'snd' | 'rcv') {
  return {
    name: str(record[`${prefix}Name`]),
    zipcode: str(record[`${prefix}Zipcode`]),
    city: str(record[`${prefix}City`]),
    country: str(record[`${prefix}Country`]),
    quickId: str(record[`${prefix}QuickId`]),
  };
}

/** One shipment from the history, the feed, a creation or a consolidated shipment, in the fixed form. */
export function shipmentForm(value: unknown): ShipmentSummary {
  const record = object(value);
  const status = str(record.status);
  return {
    id: str(record.id),
    status: status ? status.toLowerCase() : null,
    shipmentNo: str(record.shipmentNo),
    orderNo: str(record.orderNo),
    reference: str(record.reference),
    serviceId: str(record.serviceId),
    parcelCount: num(record.parcelCount),
    parcels: array(record.parcels)
      .slice(0, MAX_PARCELS_SHOWN)
      .map(entry => {
        const p = object(entry);
        return { parcelNo: str(p.parcelNo), returnParcelNo: str(p.returnParcelNo), reference: str(p.reference), partOrderNo: str(p.partOrderNo) };
      }),
    sender: partyForm(record, 'snd'),
    receiver: partyForm(record, 'rcv'),
    returnShipment: bool(record.returnShipment),
    consolidated: bool(record.consolidated),
    shipDate: isoTime(record.shipDate),
    printed: isoTime(record.printed),
    created: isoTime(record.created),
    changed: isoTime(record.changed),
  };
}

const statusMessage = z.strictObject({
  type: z.string().nullable().describe('error stops the shipment; ignorable is a warning only.'),
  field: z.string().nullable(),
  message: z.string().nullable().describe("nShift's own words about the field."),
});

export const storedShipmentSummary = z.strictObject({
  id: z.string().nullable().describe("nShift's id of the stored shipment."),
  status: z.string().nullable().describe('ready, invalid, failed or warned (lower case).'),
  orderNo: z.string().nullable(),
  reference: z.string().nullable(),
  serviceId: z.string().nullable(),
  parcelCount: z.number().nullable(),
  sender: party,
  receiver: party,
  returnShipment: z.boolean().nullable(),
  shipDate: z.string().nullable(),
  created: z.string().nullable(),
  changed: z.string().nullable(),
  problems: z.array(statusMessage).describe('What nShift says is wrong or missing; empty when it is ready to send.'),
});
export type StoredShipmentSummary = z.infer<typeof storedShipmentSummary>;

const MAX_PROBLEMS = 20;

export function storedShipmentForm(value: unknown): StoredShipmentSummary {
  const record = object(value);
  const status = str(record.status);
  return {
    id: str(record.id),
    status: status ? status.toLowerCase() : null,
    orderNo: str(record.orderNo),
    reference: str(record.reference),
    serviceId: str(record.serviceId),
    parcelCount: num(record.parcelCount),
    sender: partyForm(record, 'snd'),
    receiver: partyForm(record, 'rcv'),
    returnShipment: bool(record.returnShipment),
    shipDate: isoTime(record.shipDate),
    created: isoTime(record.created),
    changed: isoTime(record.changed),
    problems: array(record.statuses)
      .slice(0, MAX_PROBLEMS)
      .map(entry => {
        const s = object(entry);
        return { type: str(s.type), field: str(s.field), message: str(s.message) };
      }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// History

export const HISTORY_SEARCH_FIELDS = ['orderNo', 'reference', 'shipmentNo', 'shipmentId', 'parcelNo'] as const;
export const HISTORY_STATUSES = ['printed', 'dispatching', 'outfordelivery', 'delivering', 'delivered', 'partdelivered', 'returned', 'cancelled'] as const;
export const HISTORY_DATE_TYPES = ['created', 'printed', 'ship'] as const;

export interface HistoryQuery {
  page?: number;
  searchField?: (typeof HISTORY_SEARCH_FIELDS)[number];
  searchValue?: string;
  status?: (typeof HISTORY_STATUSES)[number];
  dateType?: (typeof HISTORY_DATE_TYPES)[number];
  dateFrom?: string;
  dateTo?: string;
  timeZone?: string;
}

/** Thrown when a filter is given without its partner; nothing was read. */
export class FilterError extends Error {
  constructor(message: string) {
    super(`Refused: ${message} Nothing was read.`);
    this.name = 'FilterError';
  }
}

export const shipmentListOutputShape = {
  page: z.number().describe('This page, from 1.'),
  totalPages: z.number().nullable(),
  shipments: z.array(shipmentSummary),
};

function historyQuery(input: HistoryQuery): Record<string, string | number | undefined> {
  if ((input.searchField === undefined) !== (input.searchValue === undefined)) {
    throw new FilterError('searchField and searchValue go together.');
  }
  const dated = input.dateFrom !== undefined || input.dateTo !== undefined;
  if (dated && (input.dateFrom === undefined || input.dateTo === undefined)) {
    throw new FilterError('dateFrom and dateTo go together.');
  }
  return {
    page: (input.page ?? 1) - 1,
    searchField: input.searchField,
    searchValue: input.searchValue,
    status: input.status,
    dateType: dated ? (input.dateType ?? 'printed') : undefined,
    dateFrom: input.dateFrom ? dateBound(input.dateFrom, false, input.timeZone) : undefined,
    dateTo: input.dateTo ? dateBound(input.dateTo, true, input.timeZone) : undefined,
  };
}

export async function searchShipments(client: UpstreamClient, input: HistoryQuery) {
  const raw = object(await client.get('/shipments-history', historyQuery(input)));
  return {
    page: (num(raw.page) ?? (input.page ?? 1) - 1) + 1,
    totalPages: num(raw.totalPages),
    shipments: array(raw.shipments).map(shipmentForm),
  };
}

export const shipmentOutputShape = {
  found: z.boolean(),
  shipment: shipmentSummary.nullable(),
};

/** One shipment by nShift's id, from the history (nShift has no read of one shipment). */
export async function getShipment(client: UpstreamClient, input: { shipmentId: string }) {
  const raw = object(await client.get('/shipments-history', { page: 0, searchField: 'shipmentId', searchValue: input.shipmentId }));
  const match = array(raw.shipments).map(shipmentForm).find(entry => entry.id === input.shipmentId) ?? null;
  return { found: match !== null, shipment: match };
}

// ---------------------------------------------------------------------------------------------------------------------
// find_order

export const MAX_FOUND = 20;

export const findOrderOutputShape = {
  query: z.string(),
  shipments: z.array(shipmentSummary).describe('Printed shipments for the order (up to six months back), newest first.'),
  storedShipments: z.array(storedShipmentSummary).describe('Stored shipments (not sent yet) for the order, with what is wrong with them.'),
  failures: z.array(z.strictObject({ part: z.string(), error: z.string() })).describe('Parts of the lookup that could not be read.'),
};

/**
 * Everything nShift Delivery has on one order: printed shipments found by order number, reference, shipment number
 * or parcel number, and stored shipments found by order number or reference, with their problems.
 */
export async function findOrder(client: UpstreamClient, input: { query: string }) {
  const failures: Array<{ part: string; error: string }> = [];
  const historyFields = ['orderNo', 'reference', 'shipmentNo', 'parcelNo'] as const;
  const storedFields = ['orderNo', 'reference'] as const;
  const [history, stored] = await Promise.all([
    Promise.all(
      historyFields.map(field =>
        client.get('/shipments-history', { page: 0, searchField: field, searchValue: input.query }).catch((error: unknown) => {
          failures.push({ part: `shipments by ${field}`, error: nestedFailureText(error) });
          return null;
        }),
      ),
    ),
    Promise.all(
      storedFields.map(field =>
        client.get('/stored-shipments', { searchField: field, searchOp: 'equals', searchValue: input.query }).catch((error: unknown) => {
          failures.push({ part: `stored shipments by ${field}`, error: nestedFailureText(error) });
          return null;
        }),
      ),
    ),
  ]);
  const shipments = new Map<string, ShipmentSummary>();
  for (const raw of history) {
    for (const entry of array(object(raw).shipments).map(shipmentForm)) {
      if (entry.id && !shipments.has(entry.id)) shipments.set(entry.id, entry);
    }
  }
  const drafts = new Map<string, StoredShipmentSummary>();
  for (const raw of stored) {
    for (const entry of array(raw).map(storedShipmentForm)) {
      if (entry.id && !drafts.has(entry.id)) drafts.set(entry.id, entry);
    }
  }
  const newestFirst = (a: { created: string | null }, b: { created: string | null }) => (b.created ?? '').localeCompare(a.created ?? '');
  return {
    query: input.query,
    shipments: [...shipments.values()].sort(newestFirst).slice(0, MAX_FOUND),
    storedShipments: [...drafts.values()].sort(newestFirst).slice(0, MAX_FOUND),
    failures,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Overview

export const MAX_OVERVIEW_PAGES = 20;

const countRow = z.strictObject({
  serviceId: z.string().nullable(),
  serviceName: z.string().nullable().describe('From the list of carriers and services; null when it could not be read.'),
  carrier: z.string().nullable(),
  shipments: z.number(),
  parcels: z.number(),
  returns: z.number(),
  cancelled: z.number(),
  delivered: z.number(),
});

export const overviewOutputShape = {
  dateFrom: z.string(),
  dateTo: z.string(),
  dateType: z.string(),
  shipments: z.number().describe('Shipments counted.'),
  parcels: z.number(),
  byService: z.array(countRow).describe('Per service (and its carrier), most shipments first.'),
  byStatus: z.array(z.strictObject({ status: z.string(), shipments: z.number() })),
  complete: z.boolean().describe(`False when there were more than ${MAX_OVERVIEW_PAGES * 50} shipments: only the newest were counted.`),
  note: z.string(),
  failures: z.array(z.strictObject({ part: z.string(), error: z.string() })),
};

/** Service id → its name and carrier, from the carriers list; empty when it cannot be read. */
async function serviceNames(client: UpstreamClient, failures: Array<{ part: string; error: string }>): Promise<Map<string, { name: string | null; carrier: string | null }>> {
  const names = new Map<string, { name: string | null; carrier: string | null }>();
  try {
    const raw = array(await client.get('/meta/lists/partners', { language: 'en' }));
    for (const entry of raw) {
      const record = object(entry);
      const services = array(record.services);
      if (services.length > 0) {
        for (const service of services) {
          const s = object(service);
          const id = str(s.id);
          if (id) names.set(id, { name: str(s.description), carrier: str(record.description) ?? str(record.id) });
        }
      } else {
        const id = str(record.id);
        if (id) names.set(id, { name: str(record.description) ?? str(record.uniqueDescription), carrier: null });
      }
    }
  } catch (error) {
    failures.push({ part: 'service names', error: nestedFailureText(error) });
  }
  return names;
}

/**
 * Shipments in a period counted per service and carrier, and per status: read from the history 50 at a time, at most
 * MAX_OVERVIEW_PAGES pages.
 */
export async function shippingOverview(client: UpstreamClient, input: { dateFrom: string; dateTo: string; dateType?: (typeof HISTORY_DATE_TYPES)[number]; timeZone?: string }) {
  const failures: Array<{ part: string; error: string }> = [];
  const dateType = input.dateType ?? 'printed';
  const rows: ShipmentSummary[] = [];
  let complete = true;
  for (let pageNo = 1; ; pageNo += 1) {
    const result = await searchShipments(client, { page: pageNo, dateType, dateFrom: input.dateFrom, dateTo: input.dateTo, timeZone: input.timeZone });
    rows.push(...result.shipments);
    const total = result.totalPages;
    if (result.shipments.length === 0) break;
    if (total === null) {
      // Without a page count, a full page may have more after it.
      if (result.shipments.length >= 50) complete = false;
      break;
    }
    if (pageNo >= total) break;
    if (pageNo >= MAX_OVERVIEW_PAGES) {
      complete = false;
      break;
    }
  }
  const names = await serviceNames(client, failures);
  const byService = new Map<string, z.infer<typeof countRow>>();
  const byStatus = new Map<string, number>();
  let parcels = 0;
  for (const row of rows) {
    const key = row.serviceId ?? '';
    const named = row.serviceId ? names.get(row.serviceId) : undefined;
    const entry =
      byService.get(key) ??
      { serviceId: row.serviceId, serviceName: named?.name ?? null, carrier: named?.carrier ?? null, shipments: 0, parcels: 0, returns: 0, cancelled: 0, delivered: 0 };
    entry.shipments += 1;
    entry.parcels += row.parcelCount ?? 0;
    if (row.returnShipment) entry.returns += 1;
    if (row.status === 'cancelled') entry.cancelled += 1;
    if (row.status === 'delivered') entry.delivered += 1;
    byService.set(key, entry);
    const status = row.status ?? 'unknown';
    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
    parcels += row.parcelCount ?? 0;
  }
  return {
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    dateType,
    shipments: rows.length,
    parcels,
    byService: [...byService.values()].sort((a, b) => b.shipments - a.shipments),
    byStatus: [...byStatus.entries()].map(([status, shipments]) => ({ status, shipments })).sort((a, b) => b.shipments - a.shipments),
    complete,
    note: 'Counted from the shipment history, which goes six months back. nShift Delivery gives no weight or freight cost in the history.',
    failures,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Feeds: newly printed shipments, status events, prices

export const feedShape = {
  fetchId: z.string().nullable().describe('Give this as fetchId next time to get what came after.'),
  done: z.boolean().nullable().describe('False when there is more right now: call again with the new fetchId.'),
  minDelayMs: z.number().nullable().describe('nShift asks for this many milliseconds before the next call (except while done is false).'),
};

export const recentShipmentsOutputShape = { ...feedShape, shipments: z.array(shipmentSummary) };

export async function listRecentShipments(client: UpstreamClient, input: { fetchId?: string }) {
  const raw = object(await client.get('/shipments', { fetchId: input.fetchId ?? '-1' }));
  return { fetchId: str(raw.fetchId), done: bool(raw.done), minDelayMs: num(raw.minDelay), shipments: array(raw.shipments).map(shipmentForm) };
}

const alertForm = z.strictObject({
  code: z.string().nullable().describe("The event, e.g. STATUS_DELIVERED; nShift's own code."),
  info: z.string().nullable(),
  time: z.string().nullable().describe('When it happened, ISO 8601.'),
  created: z.string().nullable(),
  orderNo: z.string().nullable(),
  reference: z.string().nullable(),
  shipmentNo: z.string().nullable(),
  serviceId: z.string().nullable(),
  parcels: z.array(z.string()).describe('Tracking numbers.'),
});

export const alertsOutputShape = { ...feedShape, alerts: z.array(alertForm) };

export async function listAlerts(client: UpstreamClient, input: { fetchId?: string }) {
  const raw = object(await client.get('/alerts', { fetchId: input.fetchId ?? '-1' }));
  return {
    fetchId: str(raw.fetchId),
    done: bool(raw.done),
    minDelayMs: num(raw.minDelay),
    alerts: array(raw.alerts).map(entry => {
      const a = object(entry);
      const s = object(a.shipmentInfo);
      return {
        code: str(a.alertCode),
        info: str(a.alertInfo),
        time: isoTime(a.alertTime),
        created: isoTime(a.alertCreated),
        orderNo: str(s.orderNo),
        reference: str(s.reference),
        shipmentNo: str(s.shipmentNo),
        serviceId: str(s.serviceId),
        parcels: array(s.parcels).map(p => str(object(p).parcelNo)).filter((p): p is string => p !== null),
      };
    }),
  };
}

const priceRow = z.strictObject({
  orderNo: z.string().nullable(),
  reference: z.string().nullable(),
  shipmentNo: z.string().nullable(),
  serviceId: z.string().nullable(),
  carrier: z.string().nullable().describe("nShift's partner code of the carrier."),
  parcelCount: z.number().nullable(),
  parcels: z.array(z.string()),
  printed: z.string().nullable(),
  shipDate: z.string().nullable(),
  returnShipment: z.boolean().nullable(),
  price: z.string().nullable().describe('Decimal string, in the currency of the freight agreement (nShift does not say which).'),
  priceWithSurcharges: z.string().nullable(),
});

export const priceHistoryOutputShape = { ...feedShape, prices: z.array(priceRow) };

export async function priceHistory(client: UpstreamClient, input: { fetchId?: string }) {
  const raw = object(await client.post('/prices/history', {}, { fetchId: input.fetchId ?? '-1' }));
  return {
    fetchId: str(raw.fetchId),
    done: bool(raw.done),
    minDelayMs: num(raw.minDelay),
    prices: array(raw.priceHistoryList).map(entry => {
      const p = object(entry);
      const data = object(p.priceData);
      return {
        orderNo: str(p.orderNo),
        reference: str(p.reference),
        shipmentNo: str(p.shipmentNo),
        serviceId: str(p.serviceId),
        carrier: str(p.partnerId),
        parcelCount: num(p.parcelCount),
        parcels: array(p.parcelNumbers).map(str).filter((n): n is string => n !== null),
        printed: isoTime(p.printdate),
        shipDate: isoTime(p.shipdate),
        returnShipment: bool(p.returnShipment),
        price: amountString(data.price),
        priceWithSurcharges: amountString(data.priceWithAdditionalSurcharges),
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Prices

export const MAX_PRICE_SERVICES = 5;

export const pricesOutputShape = {
  prices: z.array(
    z.strictObject({
      serviceId: z.string(),
      price: z.string().nullable().describe('Decimal string, in the currency of the freight agreement (nShift does not say which).'),
      error: z.string().nullable().describe('Why this service gave no price.'),
    }),
  ),
  note: z.string(),
};

/** The price of the same shipment with one or more services, one POST /prices each. Nothing is booked. */
export async function shippingPrices(client: UpstreamClient, input: ShipmentInput & { compareServiceIds?: string[] }) {
  const ids = [input.serviceId, ...(input.compareServiceIds ?? [])].filter((id, index, all) => all.indexOf(id) === index).slice(0, MAX_PRICE_SERVICES);
  const prices = await Promise.all(
    ids.map(async serviceId => {
      try {
        const raw = object(await client.post('/prices', { shipment: shipmentBody({ ...input, serviceId }) }));
        return { serviceId, price: amountString(raw.price), error: null };
      } catch (error) {
        if (error instanceof ShipmentInputError) throw error;
        return { serviceId, price: null, error: nestedFailureText(error) };
      }
    }),
  );
  return { prices, note: 'A price lookup only: nothing was booked. The price is what the freight agreement in nShift Delivery gives.' };
}

// ---------------------------------------------------------------------------------------------------------------------
// Stored shipments (drafts)

export const STORED_STATUSES = ['ready', 'invalid', 'failed', 'warned'] as const;

export const storedListOutputShape = { storedShipments: z.array(storedShipmentSummary), note: z.string() };

export async function listStoredShipments(
  client: UpstreamClient,
  input: { searchField?: 'orderNo' | 'reference' | 'shipmentNo'; searchValue?: string; status?: (typeof STORED_STATUSES)[number]; dateFrom?: string; dateTo?: string; timeZone?: string },
) {
  if ((input.searchField === undefined) !== (input.searchValue === undefined)) throw new FilterError('searchField and searchValue go together.');
  const dated = input.dateFrom !== undefined || input.dateTo !== undefined;
  if (dated && (input.dateFrom === undefined || input.dateTo === undefined)) throw new FilterError('dateFrom and dateTo go together.');
  const raw = await client.get('/stored-shipments', {
    searchField: input.searchField,
    searchOp: input.searchField ? 'contains' : undefined,
    searchValue: input.searchValue,
    status: input.status,
    dateType: dated ? 'created' : undefined,
    dateFrom: input.dateFrom ? dateBound(input.dateFrom, false, input.timeZone) : undefined,
    dateTo: input.dateTo ? dateBound(input.dateTo, true, input.timeZone) : undefined,
  });
  return { storedShipments: array(raw).map(storedShipmentForm), note: 'nShift gives at most 50 stored shipments; narrow the filters to see others.' };
}

export async function getStoredShipment(client: UpstreamClient, input: { storedShipmentId: string }) {
  return passthrough(await client.get(`/stored-shipments/${encodePathParam(input.storedShipmentId)}`));
}

export const storedOutputShape = { storedShipment: storedShipmentSummary };

export async function createStoredShipment(client: UpstreamClient, input: ShipmentInput) {
  await checkAddons(client, input.serviceId, input.addons);
  const raw = await client.post('/stored-shipments', shipmentBody(input));
  return { storedShipment: storedShipmentForm(raw) };
}

/** The fields update_stored_shipment can change; the rest of the stored shipment stays as it is. */
export type StoredShipmentChanges = Partial<ShipmentInput>;

/**
 * Change a stored shipment: read it, apply the changes to the fields given, and replace it (nShift's PUT replaces
 * the whole stored shipment). Parts not named in the changes are sent back as they were.
 */
export async function updateStoredShipment(client: UpstreamClient, input: { storedShipmentId: string; changes: StoredShipmentChanges }) {
  const path = `/stored-shipments/${encodePathParam(input.storedShipmentId)}`;
  const current = object(await client.get(path));
  const changes = input.changes;
  if (changes.addons !== undefined) await checkAddons(client, changes.serviceId ?? str(object(current.service).id) ?? undefined, changes.addons);
  const next: Record<string, unknown> = { ...current };
  const service = { ...object(current.service) };
  if (changes.senderQuickId !== undefined) next.sender = { quickId: changes.senderQuickId };
  if (changes.receiver !== undefined) next.receiver = compact({ ...changes.receiver });
  else if (changes.receiverQuickId !== undefined) next.receiver = { quickId: changes.receiverQuickId };
  if (changes.pickupPoint !== undefined) next.agent = { quickId: changes.pickupPoint };
  if (changes.serviceId !== undefined) service.id = changes.serviceId;
  if (changes.addons !== undefined) service.addons = changes.addons.map(entry => compact({ ...entry }));
  next.service = service;
  if (changes.parcels !== undefined) next.parcels = changes.parcels.map(entry => compact({ ...entry, copies: entry.copies ?? 1, valuePerParcel: true }));
  for (const field of ['orderNo', 'senderReference', 'receiverReference', 'goodsDescription', 'deliveryInstruction', 'shipDate'] as const) {
    if (changes[field] !== undefined) next[field] = changes[field];
  }
  if (changes.notifications !== undefined) {
    const kept = array(current.options).filter(option => str(object(option).id) !== 'ENOT');
    next.options = [...kept, ...changes.notifications.map(entry => compact({ id: 'ENOT', to: entry.to, message: entry.message, languageCode: entry.languageCode }))];
  }
  const raw = await client.put(path, next);
  return { storedShipment: storedShipmentForm(raw) };
}

/** Thrown when a stored shipment is gone (sent or deleted) right before it would be deleted; nothing was deleted. */
export class NotAStoredShipmentError extends Error {
  constructor() {
    super('Refused: nShift has no stored shipment with that id. It has been sent or deleted already, so there is nothing to delete. Nothing was changed.');
    this.name = 'NotAStoredShipmentError';
  }
}

/**
 * Delete a stored shipment. A stored shipment has never been sent to a carrier (sending turns it into a shipment), so
 * it is checked right before that nShift still has it as a stored shipment.
 */
export async function deleteStoredShipment(client: UpstreamClient, input: { storedShipmentId: string }) {
  const path = `/stored-shipments/${encodePathParam(input.storedShipmentId)}`;
  try {
    await client.get(path);
  } catch (error) {
    if ((error as { status?: number }).status === 404) throw new NotAStoredShipmentError();
    throw error;
  }
  await client.delete(path);
  return { deleted: true, storedShipmentId: input.storedShipmentId, note: 'The stored shipment is deleted. It had not been sent to a carrier.' };
}

// ---------------------------------------------------------------------------------------------------------------------
// Sending: these buy freight

export const createdOutputShape = {
  shipments: z.array(shipmentSummary).describe('The shipments nShift made; a combined normal and return shipment gives two.'),
  prints: z.array(z.strictObject({ shipmentId: z.string().nullable(), printId: z.string().nullable(), type: z.string().nullable(), description: z.string().nullable() })),
  note: z.string(),
};

const SENT_NOTE =
  'Sent to the carrier: this buys freight on the freight agreement in nShift Delivery. The labels can be fetched with get_shipment_labels (nShift keeps them for one hour, then makes fresh copies) or printed with print_shipment.';

export function createdAnswerForm(raw: unknown) {
  const list = Array.isArray(raw) ? raw : [raw];
  return {
    shipments: list.map(shipmentForm),
    prints: list.flatMap(entry => {
      const record = object(entry);
      return array(record.prints).map(p => {
        const print = object(p);
        return { shipmentId: str(record.id), printId: str(print.id), type: str(print.type), description: str(print.description) };
      });
    }),
    note: SENT_NOTE,
  };
}

/** The parts of a shipment that make two calls the same booking. */
function shipmentParts(input: ShipmentInput, kind: string): unknown[] {
  const receiver = input.receiver ? [input.receiver.name, input.receiver.zipcode, input.receiver.address1] : [input.receiverQuickId];
  const parcels = input.parcels.map(p => [p.partOrderNo ?? '', p.reference ?? '', p.copies ?? 1, p.weight ?? '']);
  return [kind, input.serviceId, input.orderNo ?? '', input.senderReference ?? '', ...receiver, parcels];
}

export async function createShipment(client: UpstreamClient, input: ShipmentInput & { labelMedia?: string; allowDuplicate?: true }) {
  const body = { printConfig: printConfig(input.labelMedia), shipment: shipmentBody(input) };
  await checkAddons(client, input.serviceId, input.addons);
  const raw = await guarded(client, shipmentParts(input, 'shipment'), 'this shipment', input.allowDuplicate, () => client.post('/shipments', body));
  return createdAnswerForm(raw);
}

/**
 * A return shipment: from the customer back to the company's own sender. The goods go to the sender given by
 * senderQuickId (one of the company's own), never to an address the call names.
 */
export async function createReturnShipment(client: UpstreamClient, input: ShipmentInput & { labelMedia?: string; allowDuplicate?: true }) {
  const body = { printConfig: printConfig(input.labelMedia), shipment: shipmentBody(input, { returnOnly: true }) };
  await checkAddons(client, input.serviceId, input.addons);
  const raw = await guarded(client, shipmentParts(input, 'return'), 'this return shipment', input.allowDuplicate, () => client.post('/shipments', body));
  return createdAnswerForm(raw);
}

export async function sendStoredShipment(client: UpstreamClient, input: { storedShipmentId: string; labelMedia?: string; allowDuplicate?: true }) {
  const path = `/stored-shipments/${encodePathParam(input.storedShipmentId)}/shipments`;
  const raw = await guarded(client, ['stored', input.storedShipmentId], 'this stored shipment', input.allowDuplicate, () => client.post(path, printConfig(input.labelMedia)));
  return createdAnswerForm(raw);
}

// ---------------------------------------------------------------------------------------------------------------------
// Cancelling a shipment

/** Statuses a shipment can be cancelled in: printed, and not yet handed to or scanned by the carrier. */
const CANCELLABLE = new Set(['printed']);

/**
 * How long after printing a shipment can still be cancelled. Not every service reports statuses, so a shipment the
 * carrier has long had may still be "printed"; one printed more than 48 hours ago, or shipped on an earlier day than
 * that, is taken to be with the carrier.
 */
export const CANCEL_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Thrown when a shipment cannot be cancelled; nothing was changed. */
export class NotCancellableError extends Error {
  constructor(reason: string) {
    super(`Refused: ${reason} Nothing was changed.`);
    this.name = 'NotCancellableError';
  }
}

export const cancelOutputShape = {
  cancelled: z.literal(true),
  shipment: shipmentSummary.describe('The shipment as it was right before it was cancelled.'),
  note: z.string(),
};

/**
 * Cancel a printed shipment that the carrier has not had yet. Its status is read right before: only a shipment that
 * is printed and not dispatching, on its way, delivered, returned or cancelled is cancelled.
 */
export async function cancelShipment(client: UpstreamClient, input: { shipmentId: string }) {
  const { shipment } = await getShipment(client, input);
  if (!shipment) throw new NotCancellableError('nShift has no printed shipment with that id in the last six months.');
  if (!shipment.status || !CANCELLABLE.has(shipment.status)) {
    throw new NotCancellableError(`the shipment is ${shipment.status ?? 'in an unknown state'}; only a printed shipment the carrier has not had yet can be cancelled.`);
  }
  const printedAt = shipment.printed ? Date.parse(shipment.printed) : Number.NaN;
  if (!Number.isFinite(printedAt)) throw new NotCancellableError('nShift gives no time the shipment was printed, so it cannot be told whether the carrier has it.');
  const shipAt = shipment.shipDate ? Date.parse(shipment.shipDate) : Number.NaN;
  const latest = Number.isFinite(shipAt) ? Math.max(printedAt, shipAt) : printedAt;
  if (Date.now() - latest > CANCEL_WINDOW_MS) {
    throw new NotCancellableError('the shipment was printed more than 48 hours ago and is taken to be with the carrier (not every carrier reports statuses). Cancel it in nShift Delivery or with the carrier if it was never handed over.');
  }
  await client.delete(`/shipments/${encodePathParam(input.shipmentId)}`);
  return {
    cancelled: true as const,
    shipment,
    note: 'The shipment is cancelled in nShift Delivery, and nShift sends a cancel message to carriers that take one. Labels already printed must not be used. Whether a fee is credited depends on the freight agreement.',
  };
}

export { MAX_SHIPMENTS_PER_CALL };

/**
 * Add parcels to a consolidated shipment: nShift puts them on the open consolidated shipment with the same sender,
 * receiver and service, or opens a new one. Nothing goes to the carrier until the consolidated shipment is closed.
 */
export async function addToConsolidatedShipment(client: UpstreamClient, input: ShipmentInput & { labelMedia?: string; allowDuplicate?: true }) {
  const body = { printConfig: printConfig(input.labelMedia), shipment: shipmentBody(input, { consolidate: true }) };
  // Guarded like a shipment: nShift makes an ordinary shipment, sent to the carrier, when the service cannot be
  // consolidated (the answer's consolidated flag says which).
  await checkAddons(client, input.serviceId, input.addons);
  const raw = await guarded(client, shipmentParts(input, 'consolidate'), 'these parcels', input.allowDuplicate, () => client.post('/consolidated-shipments', body));
  const answer = createdAnswerForm(raw);
  const sent = answer.shipments.filter(s => s.consolidated !== true);
  return {
    ...answer,
    note:
      sent.length === 0
        ? 'Added to a consolidated shipment. Nothing goes to the carrier until close_consolidated_shipment.'
        : `nShift could not consolidate ${sent.length === answer.shipments.length ? 'these parcels' : `${sent.length} of the shipments`} and made ordinary shipments instead, which are sent to the carrier: ${sent.map(s => s.id ?? '?').join(', ')}. Cancel them with cancel_shipment if they should not go.`,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Addons

/** Addon values that name who is paid or who pays: an addon that declares one is refused. */
export const PAYMENT_ADDON_VALUES = new Set(['account', 'accountType', 'bank', 'custNo', 'custNoIssuerCode']);

/** Thrown when an addon cannot be used through the tools; nothing was sent. */
export class AddonRefusedError extends Error {
  constructor(message: string) {
    super(`Refused: ${message} Nothing was sent.`);
    this.name = 'AddonRefusedError';
  }
}

/**
 * Check the addons of a shipment against what nShift declares for its service, read right before: an addon the
 * service does not have is refused, and so is one whose declared values include an account, a bank or a carrier
 * customer number (cash on delivery to an account, a payer's customer number). Such an addon is set up in nShift
 * Delivery, never through a tool.
 */
export async function checkAddons(client: UpstreamClient, serviceId: string | undefined, addons: ReadonlyArray<{ id: string }> | undefined) {
  if (!addons?.length) return;
  const problem = addonProblem(await readServices(client), serviceId, addons);
  if (problem) throw new AddonRefusedError(problem);
}

/**
 * The services nShift lists for the account, with their addons: under each carrier's `services`, or, as in nShift's
 * own example, as a flat list of services.
 */
export async function readServices(client: UpstreamClient): Promise<Array<Record<string, unknown>>> {
  const raw = array(await client.get('/meta/lists/partners', { language: 'en' })).map(object);
  return raw.flatMap(entry => {
    const services = array(entry.services);
    return services.length > 0 ? services.map(object) : [entry];
  });
}

/** Why the addons cannot be used on the service, or undefined when they can (see checkAddons). */
export function addonProblem(services: ReadonlyArray<Record<string, unknown>>, serviceId: string | undefined, addons: ReadonlyArray<{ id: string }> | undefined): string | undefined {
  if (!addons?.length) return undefined;
  const service = services.find(s => serviceId !== undefined && str(s.id) === serviceId);
  if (!service) return `nShift lists no service ${serviceId ?? ''} for the account, so its addons cannot be checked.`;
  const declared = new Map(array(service.addons).map(object).map(a => [str(a.id), array(a.values).map(v => str(object(v).id))] as const));
  for (const addon of addons) {
    const values = declared.get(addon.id);
    if (!values) return `the service has no addon ${addon.id} (list_carriers shows its addons).`;
    if (values.some(v => v !== null && PAYMENT_ADDON_VALUES.has(v))) {
      return `the addon ${addon.id} takes an account or a payer, which no tool sets; add it to the shipment in nShift Delivery.`;
    }
  }
  return undefined;
}
