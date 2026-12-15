import { z } from 'zod/v4';
import { nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import { guarded } from './guards.js';
import { createdAnswerForm, shipmentForm, shipmentSummary } from './shipments.js';
import { PAYMENT_ADDON_VALUES } from './shipments.js';
import { array, compact, dateBound, num, object, printConfig, str, passthrough } from './values.js';

/**
 * Carriers and services, consolidated shipments, waybills, manifests, printing through nShift Print and pickup
 * bookings.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Carriers and services

const MAX_ADDONS_SHOWN = 40;

function serviceForm(value: unknown) {
  const s = object(value);
  return compact({
    id: str(s.id),
    name: str(s.description) ?? str(s.uniqueDescription),
    pickupPoint: typeof s.isServicePoint === 'boolean' ? s.isServicePoint : undefined,
    reportsStatuses: typeof s.supportsStatuses === 'boolean' ? s.supportsStatuses : undefined,
    prices: typeof s.supportsPriceEnquiry === 'boolean' ? s.supportsPriceEnquiry : undefined,
    printSet: array(s.printSet).map(str).filter(Boolean),
    addons: array(s.addons)
      .slice(0, MAX_ADDONS_SHOWN)
      .map(a => {
        const addon = object(a);
        // The values an addon takes, without the account fields: no tool can set them.
        const values = array(addon.values)
          .map(v => str(object(v).id))
          .filter((v): v is string => v !== null && !HIDDEN_ADDON_VALUES.has(v));
        return compact({ id: str(addon.id), name: str(addon.description), values: values.length ? values : undefined });
      }),
  });
}

/** Addon values no tool can set, and that are not shown: who is paid, who pays. */
const HIDDEN_ADDON_VALUES = PAYMENT_ADDON_VALUES;

/**
 * The carriers (partners) and services the account can use, with each service's addons. The routes nShift lists per
 * addon are left out: they are long, and nShift checks them when the shipment is made.
 */
export async function listCarriers(client: UpstreamClient, input: { carrier?: string; language?: 'da' | 'sv' | 'no' | 'fi' | 'en' }) {
  const raw = array(await client.get('/meta/lists/partners', { language: input.language ?? 'en', partnerCode: input.carrier }));
  return {
    carriers: raw.map(entry => {
      const record = object(entry);
      const services = array(record.services);
      return services.length > 0
        ? { id: str(record.id), name: str(record.description), services: services.map(serviceForm) }
        : { id: null, name: null, services: [serviceForm(record)] };
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Consolidated shipments

export async function listConsolidatedShipments(
  client: UpstreamClient,
  input: { searchField?: 'orderNo' | 'reference' | 'shipmentNo'; searchValue?: string; dateFrom?: string; dateTo?: string; timeZone?: string },
) {
  const dated = input.dateFrom !== undefined && input.dateTo !== undefined;
  const raw = await client.get('/consolidated-shipments', {
    searchField: input.searchField,
    searchOp: input.searchField ? 'contains' : undefined,
    searchValue: input.searchField ? input.searchValue : undefined,
    dateType: dated ? 'created' : undefined,
    dateFrom: dated ? dateBound(input.dateFrom!, false, input.timeZone) : undefined,
    dateTo: dated ? dateBound(input.dateTo!, true, input.timeZone) : undefined,
  });
  return { consolidatedShipments: array(raw).map(shipmentForm), note: 'Open consolidated shipments; nShift gives at most 50.' };
}

export const consolidatedOutputShape = {
  consolidatedShipments: z.array(shipmentSummary),
  note: z.string(),
};

/** Remove one parcel group (by its part order number) from an open consolidated shipment. */
export async function removeConsolidatedParcels(client: UpstreamClient, input: { consolidatedId: string; partOrderNo: string }) {
  await client.delete(`/consolidated-shipments/${encodePathParam(input.consolidatedId)}/parcel/${encodePathParam(input.partOrderNo)}`);
  return { removed: true, consolidatedId: input.consolidatedId, partOrderNo: input.partOrderNo };
}

/**
 * Close an open consolidated shipment: nShift makes the shipment documents and sends it to the carrier (EDI). This
 * buys freight.
 */
export async function closeConsolidatedShipment(
  client: UpstreamClient,
  input: { consolidatedId: string; partOrderNos?: string[]; labelMedia?: string; allowDuplicate?: true },
) {
  const id = encodePathParam(input.consolidatedId);
  const raw = await guarded(client, ['close', input.consolidatedId], 'closing this consolidated shipment', input.allowDuplicate, () =>
    input.partOrderNos?.length
      ? client.post(`/consolidated-shipments/${id}/shipments/manifest`, { printConfig: printConfig(input.labelMedia), partOrderNos: input.partOrderNos })
      : client.post(`/consolidated-shipments/${id}/shipments`, printConfig(input.labelMedia)),
  );
  return createdAnswerForm(raw);
}

// ---------------------------------------------------------------------------------------------------------------------
// Waybills and manifests

export async function listWaybills(
  client: UpstreamClient,
  input: { page?: number; status?: 'ALL' | 'STD' | 'PRINTED' | 'CANCELLED'; dateFrom?: string; dateTo?: string; timeZone?: string },
) {
  const raw = object(
    await client.get('/shipment-waybills', {
      page: (input.page ?? 1) - 1,
      status: input.status,
      dateFrom: input.dateFrom ? dateBound(input.dateFrom, false, input.timeZone) : undefined,
      dateTo: input.dateTo ? dateBound(input.dateTo, true, input.timeZone) : undefined,
    }),
  );
  return { page: (num(raw.page) ?? 0) + 1, totalPages: num(raw.totalPages), totalCount: num(raw.totalCount), waybills: passthrough(array(raw.shipmentWaybillData)) };
}

export async function getWaybill(client: UpstreamClient, input: { waybillId: string }) {
  return passthrough(await client.get(`/shipment-waybills/${encodePathParam(input.waybillId)}`));
}

export async function listManifests(client: UpstreamClient, input: { manifestType: string; page?: number; dateFrom?: string; dateTo?: string }) {
  const raw = object(
    await client.get(`/shipment-manifests/${encodePathParam(input.manifestType)}/manifests`, {
      page: (input.page ?? 1) - 1,
      dateFrom: input.dateFrom,
      dateTo: input.dateTo,
    }),
  );
  return {
    page: (num(raw.page) ?? 0) + 1,
    totalPages: num(raw.totalPages),
    totalCount: num(raw.totalCount),
    manifests: array(raw.manifestIdsData).map(entry => {
      const m = object(entry);
      return { manifestId: str(m.id), description: str(m.description), shipmentIds: array(m.shipmentIds).map(str).filter(Boolean) };
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Printing (nShift Print)

export async function listPrinters(client: UpstreamClient, input: { page?: number }) {
  const raw = array(await client.get('/print/printers', { page: (input.page ?? 1) - 1, size: 50 }));
  return {
    printers: raw.map(entry => {
      const p = object(entry);
      return {
        printerId: str(p.printerId),
        name: str(p.name),
        clientId: str(p.clientId),
        medias: array(p.medias)
          .map(m => (typeof m === 'string' ? m : str(object(m).name) ?? str(object(m).id)))
          .filter(Boolean)
          .slice(0, 20),
      };
    }),
  };
}

export const PRINT_JOB_STATUSES = ['RECEIVED', 'SENT', 'FAILED', 'PRINTED', 'REGISTERED', 'READY_FOR_PRINTING'] as const;

export async function listPrintJobs(
  client: UpstreamClient,
  input: { page?: number; status?: (typeof PRINT_JOB_STATUSES)[number]; dateFrom?: string; dateTo?: string },
) {
  const raw = object(await client.get('/print/printjobs', { page: (input.page ?? 1) - 1, size: 50, status: input.status, dateFrom: input.dateFrom, dateTo: input.dateTo }));
  return { page: (num(raw.page) ?? 0) + 1, totalPages: num(raw.totalPages), printJobs: passthrough(array(raw.printJobs)) };
}

/** The most documents print_shipment sends to a printer in one call. */
export const MAX_PRINTS = 10;

/**
 * Send a shipment's documents to a printer through nShift Print: the documents nShift has from the last hour, or
 * fresh copies when it has none.
 */
export async function printShipment(client: UpstreamClient, input: { shipmentId: string; printerId: number; labelMedia?: string; copies?: number }) {
  const id = encodePathParam(input.shipmentId);
  let prints = array(await client.get(`/shipments/${id}/prints`));
  let fresh = false;
  if (prints.length === 0) {
    prints = array(await client.post(`/shipments/${id}/prints`, printConfig(input.labelMedia)));
    fresh = true;
  }
  const jobs: Array<{ printId: string | null; description: string | null; printJobId: string | null; status: string | null; error: string | null }> = [];
  // nShift Print takes no number of copies, so each copy is a print job of its own.
  const copies = input.copies ?? 1;
  for (const entry of prints.slice(0, MAX_PRINTS)) {
    const print = object(entry);
    const printId = str(print.id);
    if (!printId) continue;
    const type = str(print.type);
    for (let copy = 0; copy < copies; copy += 1) try {
      const job = object(
        await client.post(
          `/print/shipments/${id}/prints/${encodePathParam(printId)}/printjobs`,
          compact({
            printerId: input.printerId,
            contentType: type === 'zpl' ? 'raw_uri' : 'pdf_uri',
          }),
        ),
      );
      jobs.push({ printId, description: str(print.description), printJobId: str(job.id), status: str(job.status), error: null });
    } catch (error) {
      jobs.push({ printId, description: str(print.description), printJobId: null, status: null, error: nestedFailureText(error) });
    }
  }
  return { shipmentId: input.shipmentId, freshCopies: fresh, printJobs: jobs };
}

// ---------------------------------------------------------------------------------------------------------------------
// Pickup bookings

function bookingForm(value: unknown) {
  const b = object(value);
  return {
    bookingId: str(b.id),
    carrier: str(b.partnerId),
    status: str(b.status),
    bookingNo: str(b.bookingNo),
    pickupDate: str(b.pickupDate),
    pickupTimeFrom: str(b.pickupTimeFrom),
    pickupTimeTo: str(b.pickupTimeTo),
    errorMessage: str(b.errorMessage),
    messages: array(b.messages).map(str).filter(Boolean).slice(0, 10),
    shipmentIds: array(b.shipmentIds).map(str).filter(Boolean),
  };
}

export async function getPickupBooking(client: UpstreamClient, input: { bookingId: string }) {
  return bookingForm(await client.get(`/pickup-bookings/${encodePathParam(input.bookingId)}`));
}

export interface PickupInput {
  shipmentIds: string[];
  pickupDate?: string;
  pickupTimeFrom?: string;
  pickupTimeTo?: string;
  location?: string;
  instructions?: string;
  contact?: { name?: string; phone?: string; email?: string };
  allowDuplicate?: true;
}

/**
 * Book a pickup of printed shipments. The pickup address is the shipments' dispatch or sender address in nShift; the
 * carrier customer number is the one nShift has on the sender (the call cannot name another, so no one else pays).
 */
export async function bookPickup(client: UpstreamClient, input: PickupInput) {
  const ids = [...new Set(input.shipmentIds)];
  const body = compact({
    shipmentIds: ids,
    pickupDate: input.pickupDate,
    pickupTimeFrom: input.pickupTimeFrom,
    pickupTimeTo: input.pickupTimeTo,
    location: input.location,
    instructions: input.instructions,
    contact: input.contact ? compact({ ...input.contact }) : undefined,
  });
  const raw = await guarded(client, ['pickup', ...[...ids].sort(), input.pickupDate ?? ''], 'this pickup', input.allowDuplicate, () => client.post('/pickup-bookings', body));
  return {
    bookings: array(raw).map(bookingForm),
    note: 'CONFIRMED: the carrier confirmed the pickup. SUBMITTED: sent to the carrier, not confirmed (some carriers confirm later). FAILED: the carrier refused; the shipments can be booked again. The carrier may charge a fee for a pickup.',
  };
}
