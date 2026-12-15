import { z } from 'zod/v4';
import {
  APPEND_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  STATE_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../nshift/annotations.js';
import type { UpstreamClient } from '../nshift/client.js';
import type { FunctionId } from '../functions.js';
import { batchItems, batchOutputShape, rowWrite, runBatch } from '../batch.js';
import { formatUnknownError } from '../errors.js';
import { redactInScope } from '../nshift/policy.js';
import { checkConnection, connectionOutputShape } from '../nshift/connection.js';
import { fileOutputShape, shipmentLabels } from '../nshift/files.js';
import {
  AGENT_TYPES,
  createReceiver,
  findPickupPoints,
  getReceiver,
  listReceivers,
  listSenders,
  lookupZipcode,
  pickupPointsOutputShape,
  updateReceiver,
  zipcodeOutputShape,
  type ReceiverInput,
} from '../nshift/addresses.js';
import {
  addToConsolidatedShipment,
  alertsOutputShape,
  cancelOutputShape,
  cancelShipment,
  createdOutputShape,
  createReturnShipment,
  createShipment,
  createStoredShipment,
  deleteStoredShipment,
  findOrder,
  findOrderOutputShape,
  getShipment,
  getStoredShipment,
  HISTORY_DATE_TYPES,
  HISTORY_SEARCH_FIELDS,
  HISTORY_STATUSES,
  listAlerts,
  listRecentShipments,
  listStoredShipments,
  MAX_OVERVIEW_PAGES,
  MAX_PRICE_SERVICES,
  overviewOutputShape,
  priceHistory,
  priceHistoryOutputShape,
  pricesOutputShape,
  recentShipmentsOutputShape,
  searchShipments,
  sendStoredShipment,
  shipmentListOutputShape,
  shipmentOutputShape,
  shippingOverview,
  shippingPrices,
  STORED_STATUSES,
  storedListOutputShape,
  storedOutputShape,
  storedShipmentForm,
  updateStoredShipment,
  addonProblem,
  readServices,
} from '../nshift/shipments.js';
import {
  bookPickup,
  closeConsolidatedShipment,
  consolidatedOutputShape,
  getPickupBooking,
  getWaybill,
  listCarriers,
  listConsolidatedShipments,
  listManifests,
  listPrinters,
  listPrintJobs,
  listWaybills,
  printShipment,
  PRINT_JOB_STATUSES,
  removeConsolidatedParcels,
  type PickupInput,
} from '../nshift/operations.js';
import { MAX_SHIPMENTS_PER_CALL } from '../nshift/guards.js';
import {
  address,
  addressShape,
  code,
  countryCode,
  date,
  dateOrDateTime,
  labelMedia,
  numericId,
  page,
  shipmentBody,
  shipmentShape,
  text,
  time,
  timeZone,
  type ShipmentInput,
} from '../nshift/values.js';

type ToolAnnotations =
  | typeof READ_TOOL_ANNOTATIONS
  | typeof WRITE_TOOL_ANNOTATIONS
  | typeof APPEND_TOOL_ANNOTATIONS
  | typeof STATE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`nshift_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /** The fixed form of the tool's answer (MCP outputSchema), when it has one. */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /** True when the tool can read more than its name says. None of these tools does. */
  broad?: boolean;
  /** A batch tool (src/batch.ts). */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /** The business functions the tool carries out (src/functions.ts). */
  functions: readonly FunctionId[];
  /**
   * True for a change that can cost money: sending a shipment to a carrier (buys freight on the company's freight
   * agreement), booking a pickup (the carrier may charge a fee) and closing a consolidated shipment (sends it to the
   * carrier). Published as `movesMoney` and `requiresConfirmation` in the gateway catalog. No tool chooses who gets
   * money: the freight is bought on the agreement nShift has on the company's own sender.
   */
  movesMoney?: boolean;
  /** True when the answer is a file (a label or a document) and is exempt from the answer size limit. */
  fileAnswer?: boolean;
  /** Read-only tools receive a client view that refuses everything but GET (and the read-only POSTs). */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const read = (p: string): UpstreamOperation => ({ access: 'read', method: 'GET', path: p });
const readPost = (p: string): UpstreamOperation => ({ access: 'read', method: 'POST', path: p });
const write = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', p: string): UpstreamOperation => ({ access: 'write', method, path: p });

const CONFIRM = 'Requires write access on this instance; confirm with the user first.';
const COSTS =
  'Sends the shipment to the carrier and so buys freight on the freight agreement in nShift Delivery. The same call repeated within 10 minutes is refused unless allowDuplicate is true.';
const FEED =
  'nShift keeps the place in the feed with fetchId: leave it out (or give -1) to get the current place, then give the fetchId of the answer to get what came after. Call at most every few minutes; minDelayMs says how long nShift asks for.';

const allowDuplicate = z
  .literal(true)
  .optional()
  .describe('Do it even though the same was sent through this server less than 10 minutes ago. Only when the user wants a second one.');

const shipmentId = numericId.describe("nShift's id of the shipment (from search_shipments or find_order).");
const storedShipmentId = numericId.describe("nShift's id of the stored shipment (list_stored_shipments or find_order).");
const consolidatedId = numericId.describe("nShift's id of the consolidated shipment (list_consolidated_shipments).");
const fetchId = z.string().trim().regex(/^-?[0-9]{1,20}$/).optional().describe('Where to continue the feed; see the description.');
const dateFrom = dateOrDateTime.optional().describe('From this day (or time). Give it with dateTo.');
const dateTo = dateOrDateTime.optional().describe('To and including this day (or time). Give it with dateFrom.');

/** Every field of a shape made optional, for a tool that changes only the fields given. */
function optionalShape<T extends z.ZodRawShape>(shape: T): { [K in keyof T]: z.ZodOptional<T[K]> } {
  return Object.fromEntries(Object.entries(shape).map(([key, schema]) => [key, (schema as z.ZodType).optional()])) as unknown as { [K in keyof T]: z.ZodOptional<T[K]> };
}

const receiverFields = {
  quickId: text(30).optional().describe("The receiver's quick id in the address book, e.g. the customer number."),
  orgNo: text(30).optional().describe('Company registration number.'),
  vatNo: text(30).optional(),
  freeText1: text(100).optional(),
  freeText2: text(100).optional(),
};

const partialAddress = z.strictObject(optionalShape(addressShape));

export const MAX_STORED_BATCH = 50;

export const NSHIFT_TOOLS: ToolDefinition[] = [
  // --- Connection ----------------------------------------------------------------------------------------------------
  defineTool({
    name: 'nshift_check_connection',
    title: 'Check Connection (nShift)',
    description:
      'Check that the API key works and which nShift functions the account has: answers connected, and when something is missing, why (reason) and what to do (message).',
    inputShape: {},
    outputShape: connectionOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Connection checked.',
    upstream: [read('/stored-shipments'), read('/addresses/senders'), read('/shipments-history')],
    functions: [],
    handler: async client => checkConnection(client),
  }),

  // --- Finding shipments ---------------------------------------------------------------------------------------------
  defineTool({
    name: 'nshift_find_order',
    title: 'Find Order (nShift)',
    description:
      'Everything nShift Delivery has on one order, from an order number, a reference, a shipment number or a parcel (tracking) number: the printed shipments with their status and tracking numbers (up to six months back), and stored shipments that are not sent yet, with what is wrong with them. Start here when a customer or a colleague asks about an order.',
    inputShape: { query: text(60).describe('Order number, reference, shipment number or parcel number.') },
    outputShape: findOrderOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Found order.',
    upstream: [read('/shipments-history'), read('/stored-shipments')],
    functions: [],
    handler: async (client, input) => findOrder(client, input),
  }),
  defineTool({
    name: 'nshift_search_shipments',
    title: 'Search Shipments (nShift)',
    description:
      'Search printed shipments (up to six months back), newest first, 50 per page: by order number, reference, shipment number, shipment id or parcel number, by status and by a period. Answers status, tracking numbers, receiver and service of each.',
    inputShape: {
      searchField: z.enum(HISTORY_SEARCH_FIELDS).optional().describe('Field to search in. Give it with searchValue.'),
      searchValue: text(60).optional(),
      status: z.enum(HISTORY_STATUSES).optional(),
      dateType: z.enum(HISTORY_DATE_TYPES).optional().describe('Which date the period is on: printed (default), created or ship.'),
      dateFrom,
      dateTo,
      timeZone,
      page,
    },
    outputShape: shipmentListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Searched shipments.',
    upstream: [read('/shipments-history')],
    functions: [],
    handler: async (client, input) => searchShipments(client, input),
  }),
  defineTool({
    name: 'nshift_get_shipment',
    title: 'Get Shipment (nShift)',
    description: 'One printed shipment by its id: status, tracking numbers, sender, receiver, service and dates.',
    inputShape: { shipmentId },
    outputShape: shipmentOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched shipment.',
    upstream: [read('/shipments-history')],
    functions: [],
    handler: async (client, input) => getShipment(client, input),
  }),
  defineTool({
    name: 'nshift_list_recent_shipments',
    title: 'List Recent Shipments (nShift)',
    description: `The feed of shipments printed since the last call, at most 100 at a time. ${FEED}`,
    inputShape: { fetchId },
    outputShape: recentShipmentsOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed recent shipments.',
    upstream: [read('/shipments')],
    functions: [],
    handler: async (client, input) => listRecentShipments(client, input),
  }),
  defineTool({
    name: 'nshift_get_shipping_overview',
    title: 'Get Shipping Overview (nShift)',
    description: `Shipments in a period counted per service and carrier (shipments, parcels, returns, cancelled, delivered) and per status, from the history (six months back). Counts at most ${MAX_OVERVIEW_PAGES * 50} shipments; complete says whether all were counted.`,
    inputShape: {
      dateFrom: dateOrDateTime.describe('First day.'),
      dateTo: dateOrDateTime.describe('Last day, included.'),
      dateType: z.enum(HISTORY_DATE_TYPES).optional().describe('Which date the period is on: printed (default), created or ship.'),
      timeZone,
    },
    outputShape: overviewOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Shipping overview.',
    upstream: [read('/shipments-history'), read('/meta/lists/partners')],
    functions: [],
    handler: async (client, input) => shippingOverview(client, input),
  }),
  defineTool({
    name: 'nshift_list_alerts',
    title: 'List Alerts (nShift)',
    description: `Status events on shipments from the carriers (for example delivered, or a delivery problem), at most 100 at a time, with the order number and tracking numbers of each. ${FEED}`,
    inputShape: { fetchId },
    outputShape: alertsOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed alerts.',
    upstream: [read('/alerts')],
    functions: [],
    handler: async (client, input) => listAlerts(client, input),
  }),
  defineTool({
    name: 'nshift_get_shipment_labels',
    title: 'Get Shipment Labels (nShift)',
    description:
      "A printed shipment's documents (labels, waybill, customs papers) as PDF files attached to the answer, to save, print or send on. nShift keeps the documents for one hour after printing; after that it makes fresh copies, which changes nothing on the shipment.",
    inputShape: { shipmentId, labelMedia },
    outputShape: fileOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched labels.',
    upstream: [read('/shipments/{shipmentId}/pdfs'), readPost('/shipments/{shipmentId}/pdfs')],
    functions: [],
    fileAnswer: true,
    handler: async (client, input) => shipmentLabels(client, input),
  }),

  // --- Stored shipments (drafts) -------------------------------------------------------------------------------------
  defineTool({
    name: 'nshift_list_stored_shipments',
    title: 'List Stored Shipments (nShift)',
    description:
      'Stored shipments: shipments saved in nShift Delivery that are not sent to a carrier yet, with what nShift says is wrong with each (status invalid, failed or warned). At most 50; filter by order number, reference, status or the day they were made.',
    inputShape: {
      searchField: z.enum(['orderNo', 'reference', 'shipmentNo']).optional().describe('Give it with searchValue.'),
      searchValue: text(60).optional(),
      status: z.enum(STORED_STATUSES).optional(),
      dateFrom,
      dateTo,
      timeZone,
    },
    outputShape: storedListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed stored shipments.',
    upstream: [read('/stored-shipments')],
    functions: [],
    handler: async (client, input) => listStoredShipments(client, input),
  }),
  defineTool({
    name: 'nshift_get_stored_shipment',
    title: 'Get Stored Shipment (nShift)',
    description: 'One stored shipment with all its details (parties, service, addons, parcels), as nShift has it. Accounts and carrier credentials are left out.',
    inputShape: { storedShipmentId },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched stored shipment.',
    upstream: [read('/stored-shipments/{storedShipmentId}')],
    functions: [],
    handler: async (client, input) => getStoredShipment(client, input),
  }),
  defineTool({
    name: 'nshift_create_stored_shipment',
    title: 'Create Stored Shipment (nShift)',
    description: `Save a shipment in nShift Delivery without sending it: a draft that someone can check and send later (send_stored_shipment, or in nShift Delivery). Nothing is bought. The answer says whether nShift finds anything wrong with it. ${CONFIRM}`,
    inputShape: shipmentShape,
    outputShape: storedOutputShape,
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created stored shipment.',
    upstream: [read('/meta/lists/partners'), write('POST', '/stored-shipments')],
    // Saving a draft is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createStoredShipment(client, input as ShipmentInput),
  }),
  defineTool({
    name: 'nshift_create_stored_shipments',
    title: 'Create Stored Shipments (nShift)',
    description: `Save up to ${MAX_STORED_BATCH} shipments in nShift Delivery without sending them, for example a day's orders. One request per row; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been saved). Repeat only rows that failed. Nothing is bought. ${CONFIRM}`,
    inputShape: { items: batchItems(z.strictObject(shipmentShape), MAX_STORED_BATCH) },
    outputShape: batchOutputShape(),
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created stored shipments.',
    upstream: [read('/meta/lists/partners'), write('POST', '/stored-shipments')],
    batch: { maxItems: MAX_STORED_BATCH, itemLogFields: ['serviceId', 'senderQuickId'] },
    // Saving drafts is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const rows = input.items as ShipmentInput[];
      const keys = rows.map(row => JSON.stringify(row));
      // The services' addons are read once for the whole batch, and every row is checked against them before any is sent.
      const services = rows.some(row => row.addons?.length) ? await readServices(client) : [];
      return runBatch(rows, {
        check: (row, index) => {
          if (!row.receiver && !row.receiverQuickId) return 'give the receiver, or receiverQuickId for a receiver in the address book';
          const addons = addonProblem(services, row.serviceId, row.addons);
          if (addons) return addons;
          const first = keys.indexOf(keys[index]!);
          return first < index ? `the same shipment as row ${first + 1}; give each shipment once` : undefined;
        },
        describeError: error => redactInScope(formatUnknownError(error)),
        sendOne: async row => {
          const stored = storedShipmentForm(await rowWrite(client.post('/stored-shipments', shipmentBody(row))));
          return { storedShipmentId: stored.id, status: stored.status, problems: stored.problems.length };
        },
      });
    },
  }),
  defineTool({
    name: 'nshift_update_stored_shipment',
    title: 'Update Stored Shipment (nShift)',
    description: `Change a stored shipment that is not sent yet: give only the fields to change (receiver, service, addons, parcels, references, ship date and so on); the rest stays as it is. ${CONFIRM}`,
    inputShape: { storedShipmentId, changes: z.strictObject(optionalShape(shipmentShape)) },
    outputShape: storedOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated stored shipment.',
    upstream: [read('/meta/lists/partners'), read('/stored-shipments/{storedShipmentId}'), write('PUT', '/stored-shipments/{storedShipmentId}')],
    // Changing a draft is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateStoredShipment(client, input as never),
  }),
  defineTool({
    name: 'nshift_delete_stored_shipment',
    title: 'Delete Stored Shipment (nShift)',
    description: `Delete a stored shipment, a draft that has never been sent to a carrier. nShift is asked right before whether it is still a stored shipment; one that has been sent is a shipment and is not deleted (cancel it with cancel_shipment instead). ${CONFIRM}`,
    inputShape: { storedShipmentId },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Deleted stored shipment.',
    upstream: [read('/stored-shipments/{storedShipmentId}'), write('DELETE', '/stored-shipments/{storedShipmentId}')],
    // Deleting a draft is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => deleteStoredShipment(client, input),
  }),
  defineTool({
    name: 'nshift_send_stored_shipment',
    title: 'Send Stored Shipment (nShift)',
    description: `Send a stored shipment to the carrier: nShift prints it, and it becomes a shipment with tracking numbers. ${COSTS} ${CONFIRM}`,
    inputShape: { storedShipmentId, labelMedia, allowDuplicate },
    outputShape: createdOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Sent stored shipment.',
    upstream: [write('POST', '/stored-shipments/{storedShipmentId}/shipments')],
    // Buying freight is none of the business functions (src/functions.ts).
    functions: [],
    movesMoney: true,
    handler: async (client, input) => sendStoredShipment(client, input),
  }),

  // --- Shipments -----------------------------------------------------------------------------------------------------
  defineTool({
    name: 'nshift_create_shipment',
    title: 'Create Shipment (nShift)',
    description: `Create a shipment and send it to the carrier: the company's own sender (senderQuickId), the receiver, the service, addons and parcels. Ask get_shipping_prices first when the price matters. Fetch the labels afterwards with get_shipment_labels or print them with print_shipment. ${COSTS} ${CONFIRM}`,
    inputShape: { ...shipmentShape, labelMedia, allowDuplicate },
    outputShape: createdOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created shipment.',
    upstream: [read('/meta/lists/partners'), write('POST', '/shipments')],
    // Buying freight is none of the business functions (src/functions.ts).
    functions: [],
    movesMoney: true,
    handler: async (client, input) => createShipment(client, input as never),
  }),
  defineTool({
    name: 'nshift_create_return_shipment',
    title: 'Create Return Shipment (nShift)',
    description: `Create a return shipment for a customer: the parcel goes from the customer (receiver) back to the company's own sender (senderQuickId), never to another address. Use the carrier's return service; nShift refuses a service that takes no returns. The return label can be fetched with get_shipment_labels and sent to the customer. ${COSTS} ${CONFIRM}`,
    inputShape: { ...shipmentShape, labelMedia, allowDuplicate },
    outputShape: createdOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created return shipment.',
    upstream: [read('/meta/lists/partners'), write('POST', '/shipments')],
    // Buying freight is none of the business functions (src/functions.ts).
    functions: [],
    movesMoney: true,
    handler: async (client, input) => createReturnShipment(client, input as never),
  }),
  defineTool({
    name: 'nshift_cancel_shipment',
    title: 'Cancel Shipment (nShift)',
    description: `Cancel a printed shipment the carrier has not had yet. Its status is read right before: only a shipment with status printed, printed or shipped within the last 48 hours, is cancelled; one that is dispatching, on its way, delivered, returned, already cancelled or older is refused, because not every carrier reports statuses. nShift marks it cancelled and sends a cancel message to carriers that take one; labels already printed must not be used. ${CONFIRM}`,
    inputShape: { shipmentId },
    outputShape: cancelOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Cancelled shipment.',
    upstream: [read('/shipments-history'), write('DELETE', '/shipments/{shipmentId}')],
    // Cancelling a shipment is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => cancelShipment(client, input),
  }),
  defineTool({
    name: 'nshift_print_shipment',
    title: 'Print Shipment (nShift)',
    description: `Send a printed shipment's labels and documents to a printer connected through nShift Print (list_printers). Uses the documents from the last hour, or fresh copies. ${CONFIRM}`,
    inputShape: {
      shipmentId,
      printerId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).describe('The printer, from list_printers.'),
      labelMedia,
      copies: z.number().int().min(1).max(5).optional().describe('Copies of each document, each sent as its own print job. Default 1.'),
    },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Sent to printer.',
    upstream: [
      read('/shipments/{shipmentId}/prints'),
      write('POST', '/shipments/{shipmentId}/prints'),
      write('POST', '/print/shipments/{shipmentId}/prints/{printId}/printjobs'),
    ],
    // Printing is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => printShipment(client, input),
  }),

  // --- Prices --------------------------------------------------------------------------------------------------------
  defineTool({
    name: 'nshift_get_shipping_prices',
    title: 'Get Shipping Prices (nShift)',
    description: `The price of a shipment on the company's freight agreement, for one service or compared across up to ${MAX_PRICE_SERVICES} services. A price lookup only: nothing is booked.`,
    inputShape: {
      ...shipmentShape,
      compareServiceIds: z.array(code(20)).max(MAX_PRICE_SERVICES - 1).optional().describe('More services to price the same shipment with.'),
    },
    outputShape: pricesOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Priced shipment.',
    upstream: [readPost('/prices')],
    functions: [],
    handler: async (client, input) => shippingPrices(client, input as never),
  }),
  defineTool({
    name: 'nshift_get_price_history',
    title: 'Get Price History (nShift)',
    description: `What printed shipments cost: the price nShift calculated for each, with order number, service and carrier, at most 100 at a time. ${FEED}`,
    inputShape: { fetchId },
    outputShape: priceHistoryOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Price history.',
    upstream: [readPost('/prices/history')],
    functions: [],
    handler: async (client, input) => priceHistory(client, input),
  }),

  // --- Addresses -----------------------------------------------------------------------------------------------------
  defineTool({
    name: 'nshift_find_pickup_points',
    title: 'Find Pickup Points (nShift)',
    description: 'Pickup points (parcel shops and lockers) of a carrier near an address, or one by its id. Give the id as pickupPoint when creating the shipment.',
    inputShape: {
      type: z.enum(AGENT_TYPES).describe("The carrier's network in nShift, e.g. POSTNORD, GLSDKAPI, BRING, DHLSP."),
      country: countryCode,
      zipcode: text(20).optional().describe("The receiver's zip code. Give this or id."),
      street: text(80).optional().describe("The receiver's street and number, for the nearest points."),
      id: text(30).optional().describe('One pickup point by its id.'),
    },
    outputShape: pickupPointsOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Found pickup points.',
    upstream: [read('/addresses/agents')],
    functions: [],
    handler: async (client, input) => findPickupPoints(client, input),
  }),
  defineTool({
    name: 'nshift_lookup_zipcode',
    title: 'Look Up Zip Code (nShift)',
    description: 'Check a zip code: whether it is valid in the country, and its city. nShift does not check Swedish zip codes.',
    inputShape: { zipcode: text(20), country: countryCode },
    outputShape: zipcodeOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Looked up zip code.',
    upstream: [read('/addresses/zipcodes')],
    functions: [],
    handler: async (client, input) => lookupZipcode(client, input),
  }),
  defineTool({
    name: 'nshift_list_senders',
    title: 'List Senders (nShift)',
    description: "The company's senders in nShift Delivery (its own addresses, with the quick id used as senderQuickId), 50 per page, or one by quick id. Accounts and carrier credentials are left out.",
    inputShape: { quickId: text(30).optional(), page },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed senders.',
    upstream: [read('/addresses/senders')],
    functions: [],
    handler: async (client, input) => listSenders(client, input),
  }),
  defineTool({
    name: 'nshift_list_receivers',
    title: 'List Receivers (nShift)',
    description: "Receivers in nShift Delivery's address book, 50 per page, optionally only those changed since a day. Accounts are left out.",
    inputShape: { changedSince: date.optional().describe('Only receivers changed since this day.'), page },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed receivers.',
    upstream: [read('/addresses/receivers')],
    functions: [],
    handler: async (client, input) => listReceivers(client, input),
  }),
  defineTool({
    name: 'nshift_get_receiver',
    title: 'Get Receiver (nShift)',
    description: 'One receiver in the address book, by its id or its quick id. Accounts are left out.',
    inputShape: { receiverId: numericId.optional(), quickId: text(30).optional() },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched receiver.',
    upstream: [read('/addresses/receivers')],
    functions: [],
    handler: async (client, input) => getReceiver(client, input),
  }),
  defineTool({
    name: 'nshift_create_receiver',
    title: 'Create Receiver (nShift)',
    description: `Add a receiver (a customer) to nShift Delivery's address book: the postal address, optionally a separate delivery address, the quick id to find it by, and company numbers. No account can be given. ${CONFIRM}`,
    inputShape: { address: address.describe('Postal address.'), deliveryAddress: address.optional(), ...receiverFields },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created receiver.',
    upstream: [write('POST', '/addresses/receivers')],
    // Adding a customer address is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createReceiver(client, input as ReceiverInput),
  }),
  defineTool({
    name: 'nshift_update_receiver',
    title: 'Update Receiver (nShift)',
    description: `Change a receiver in the address book: only the fields given change. No account can be given. ${CONFIRM}`,
    inputShape: {
      receiverId: numericId.describe('The receiver, from list_receivers or get_receiver.'),
      changes: z.strictObject({ address: partialAddress.optional(), deliveryAddress: partialAddress.optional(), ...receiverFields }),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated receiver.',
    upstream: [write('PATCH', '/addresses/receivers/{receiverId}')],
    // Changing a customer address is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => updateReceiver(client, input as never),
  }),

  // --- Carriers ------------------------------------------------------------------------------------------------------
  defineTool({
    name: 'nshift_list_carriers',
    title: 'List Carriers (nShift)',
    description: 'The carriers and services the account can use, with the addons of each service (codes and the values they take). Narrow to one carrier with its partner code (e.g. PLAB for PostNord).',
    inputShape: {
      carrier: code(20).optional().describe("nShift's partner code, e.g. PLAB."),
      language: z.enum(['da', 'sv', 'no', 'fi', 'en']).optional().describe('Language of the names. Default en.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed carriers.',
    upstream: [read('/meta/lists/partners')],
    functions: [],
    handler: async (client, input) => listCarriers(client, input),
  }),

  // --- Consolidated shipments, waybills, manifests -------------------------------------------------------------------
  defineTool({
    name: 'nshift_list_consolidated_shipments',
    title: 'List Consolidated Shipments (nShift)',
    description: 'Open consolidated shipments (parcels gathered to one receiver before they go), at most 50, optionally by order number, reference or the day they were made.',
    inputShape: {
      searchField: z.enum(['orderNo', 'reference', 'shipmentNo']).optional(),
      searchValue: text(60).optional(),
      dateFrom,
      dateTo,
      timeZone,
    },
    outputShape: consolidatedOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed consolidated shipments.',
    upstream: [read('/consolidated-shipments')],
    functions: [],
    handler: async (client, input) => listConsolidatedShipments(client, input),
  }),
  defineTool({
    name: 'nshift_add_to_consolidated_shipment',
    title: 'Add To Consolidated Shipment (nShift)',
    description: `Add parcels to a consolidated shipment: nShift puts them on the open consolidated shipment with the same sender, receiver and service, or opens a new one, and nothing goes to the carrier until close_consolidated_shipment. When the service cannot be consolidated, nShift makes an ordinary shipment instead, which is sent to the carrier and buys freight; the answer says so. Give each parcel group a partOrderNo to remove or close it apart later. The same call repeated within 10 minutes is refused unless allowDuplicate is true. ${CONFIRM}`,
    inputShape: { ...shipmentShape, labelMedia, allowDuplicate },
    outputShape: { ...createdOutputShape },
    annotations: APPEND_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Added to consolidated shipment.',
    upstream: [read('/meta/lists/partners'), write('POST', '/consolidated-shipments')],
    // Gathering parcels is none of the business functions (src/functions.ts).
    functions: [],
    movesMoney: true,
    handler: async (client, input) => addToConsolidatedShipment(client, input as never),
  }),
  defineTool({
    name: 'nshift_remove_from_consolidated_shipment',
    title: 'Remove From Consolidated Shipment (nShift)',
    description: `Remove one parcel group (by its part order number) from an open consolidated shipment, before it is closed. ${CONFIRM}`,
    inputShape: { consolidatedId, partOrderNo: text(60).describe('The part order number of the parcel group.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Removed from consolidated shipment.',
    upstream: [write('DELETE', '/consolidated-shipments/{consolidatedId}/parcel/{partOrderNo}')],
    // Removing parcels from an open consolidation is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => removeConsolidatedParcels(client, input),
  }),
  defineTool({
    name: 'nshift_close_consolidated_shipment',
    title: 'Close Consolidated Shipment (nShift)',
    description: `Close an open consolidated shipment: nShift makes its documents and sends it to the carrier (EDI), which buys the freight. Give partOrderNos to close with only those parcel groups. The same call repeated within 10 minutes is refused unless allowDuplicate is true. ${CONFIRM}`,
    inputShape: {
      consolidatedId,
      partOrderNos: z.array(text(60)).min(1).max(200).optional(),
      labelMedia,
      allowDuplicate,
    },
    outputShape: createdOutputShape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Closed consolidated shipment.',
    upstream: [write('POST', '/consolidated-shipments/{consolidatedId}/shipments'), write('POST', '/consolidated-shipments/{consolidatedId}/shipments/manifest')],
    // Buying freight is none of the business functions (src/functions.ts).
    functions: [],
    movesMoney: true,
    handler: async (client, input) => closeConsolidatedShipment(client, input),
  }),
  defineTool({
    name: 'nshift_list_waybills',
    title: 'List Waybills (nShift)',
    description: 'Waybills (master shipments that gather many shipments, e.g. UPS WorldEase or PostNord Denmark), 50 per page: open (STD, the default), printed, cancelled or all.',
    inputShape: { status: z.enum(['ALL', 'STD', 'PRINTED', 'CANCELLED']).optional(), dateFrom, dateTo, timeZone, page },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed waybills.',
    upstream: [read('/shipment-waybills')],
    functions: [],
    handler: async (client, input) => listWaybills(client, input),
  }),
  defineTool({
    name: 'nshift_get_waybill',
    title: 'Get Waybill (nShift)',
    description: 'One waybill with the shipments on it.',
    inputShape: { waybillId: numericId },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched waybill.',
    upstream: [read('/shipment-waybills/{waybillId}')],
    functions: [],
    handler: async (client, input) => getWaybill(client, input),
  }),
  defineTool({
    name: 'nshift_list_manifests',
    title: 'List Manifests (nShift)',
    description: "Manifests (a carrier's list of the shipments handed over) of one type, e.g. SBTL for DB Schenker or FREE, 50 per page, with the shipments on each.",
    inputShape: {
      manifestType: code(20).describe('The manifest type, e.g. SBTL or FREE.'),
      dateFrom: date.optional(),
      dateTo: date.optional(),
      page,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed manifests.',
    upstream: [read('/shipment-manifests/{manifestType}/manifests')],
    functions: [],
    handler: async (client, input) => listManifests(client, input),
  }),

  // --- Printers and pickups ------------------------------------------------------------------------------------------
  defineTool({
    name: 'nshift_list_printers',
    title: 'List Printers (nShift)',
    description: 'Printers connected through nShift Print, 50 per page, with the media each takes. Give the printerId to print_shipment.',
    inputShape: { page },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed printers.',
    upstream: [read('/print/printers')],
    functions: [],
    handler: async (client, input) => listPrinters(client, input),
  }),
  defineTool({
    name: 'nshift_list_print_jobs',
    title: 'List Print Jobs (nShift)',
    description: 'Print jobs sent to nShift Print, 50 per page, by status and period: to see whether labels were printed or failed.',
    inputShape: { status: z.enum(PRINT_JOB_STATUSES).optional(), dateFrom: date.optional(), dateTo: date.optional(), page },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed print jobs.',
    upstream: [read('/print/printjobs')],
    functions: [],
    handler: async (client, input) => listPrintJobs(client, input),
  }),
  defineTool({
    name: 'nshift_get_pickup_booking',
    title: 'Get Pickup Booking (nShift)',
    description: 'One pickup booking with its status (CONFIRMED, SUBMITTED, FAILED or CANCELLED), booking number and shipments.',
    inputShape: { bookingId: numericId },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched pickup booking.',
    upstream: [read('/pickup-bookings/{bookingId}')],
    functions: [],
    handler: async (client, input) => getPickupBooking(client, input),
  }),
  defineTool({
    name: 'nshift_book_pickup',
    title: 'Book Pickup (nShift)',
    description: `Book a carrier pickup of printed shipments (at most ${MAX_SHIPMENTS_PER_CALL}) at the shipments' dispatch or sender address, on a day and between two times. Some carriers need location and contact (PostNord). The carrier may charge a fee, on the carrier customer number nShift has on the sender; the call cannot name another. The same pickup repeated within 10 minutes is refused unless allowDuplicate is true. ${CONFIRM}`,
    inputShape: {
      shipmentIds: z.array(numericId).min(1).max(MAX_SHIPMENTS_PER_CALL),
      pickupDate: date.optional(),
      pickupTimeFrom: time.optional(),
      pickupTimeTo: time.optional(),
      location: text(100).optional().describe('Where at the address, e.g. "Loading dock 3".'),
      instructions: text(200).optional(),
      contact: z.strictObject({ name: text(80).optional(), phone: text(30).optional(), email: z.string().trim().email().max(200).optional() }).optional(),
      allowDuplicate,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Booked pickup.',
    upstream: [write('POST', '/pickup-bookings')],
    // Booking a pickup is none of the business functions (src/functions.ts).
    functions: [],
    movesMoney: true,
    handler: async (client, input) => bookPickup(client, input as PickupInput),
  }),
];
