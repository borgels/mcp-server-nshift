import { z } from 'zod/v4';
import { nestedFailuresAsStatus } from '../errors.js';

/**
 * Input shapes and answer helpers shared by the nShift tools. Inputs are strict and small: only the fields the
 * everyday work needs, and never a field that names who gets money (a bank or giro account, an IBAN) or a carrier
 * credential. Answers are mapped into fixed forms where the tool declares one; elsewhere the vendor's data goes on
 * with those fields removed (withoutSecrets).
 */

// ---------------------------------------------------------------------------------------------------------------------
// Inputs

/** An id nShift gives (shipments, stored shipments, receivers, bookings): digits only. */
export const numericId = z.string().trim().regex(/^[0-9]{1,18}$/, 'an id is digits only');

/** A short code as nShift writes them (service, addon, partner, agent type): letters, digits, `_` and `-`. */
export const code = (max = 30) => z.string().trim().regex(new RegExp(`^[A-Za-z0-9_-]{1,${max}}$`), 'a code of letters and digits');

/** A free text of at most `max` characters. */
export const text = (max: number) => z.string().trim().min(1).max(max);

export const countryCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/, 'a two-letter ISO 3166-1 country code')
  .transform(value => value.toUpperCase());

/** A date (YYYY-MM-DD) or a date and time with an offset (ISO 8601). */
export const dateOrDateTime = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/,
    'a date (2026-12-01) or an ISO 8601 date and time with an offset',
  );

export const date = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date, e.g. 2026-12-01');

export const time = z.string().trim().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'a time of day, e.g. 09:00');

/** Page from 1, as the tools count; nShift counts from 0. */
export const page = z.number().int().min(1).max(10_000).optional().describe('Page number, from 1. Default 1. A page has at most 50 rows.');

/** The IANA time zone a plain date is read in. */
export const timeZone = z
  .string()
  .trim()
  .regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/, 'an IANA time zone such as Europe/Copenhagen')
  .optional()
  .describe('Time zone a plain date is read in. Default Europe/Copenhagen.');

/** A party's address as the tools take it. */
export const addressShape = {
  name: text(80).describe('Company or person.'),
  address1: text(80).describe('Street and number.'),
  address2: text(80).optional(),
  careOf: text(80).optional(),
  zipcode: text(20),
  city: text(60),
  state: text(40).optional(),
  country: countryCode.describe('Two-letter country code, e.g. DK.'),
  contact: text(80).optional().describe('Contact person.'),
  phone: text(30).optional(),
  mobile: text(30).optional().describe('Mobile number, used by carriers for text notifications.'),
  email: z.string().trim().email().max(200).optional().describe('E-mail, used by carriers for notifications.'),
  doorCode: text(30).optional(),
  residential: z.boolean().optional().describe('True for a private address.'),
};

export const address = z.strictObject(addressShape);
export type AddressInput = z.infer<typeof address>;

/**
 * An addon (additional service) on a shipment: its code and the values it needs. There is no field for an account,
 * an account type, a bank or a carrier customer number. The free value fields (misc, text1-4) carry what the addon
 * declares, e.g. the mobile number of NOTSMS in misc; an addon that declares a payment or payer value is refused
 * before anything is sent (checkAddons in shipments.ts), so no tool can name who is paid or who pays.
 */
export const addon = z.strictObject({
  id: code(20).describe("The addon's code from list_carriers, e.g. NOTSMS, NOTEMAIL, PUPOPT, INSU. An addon that takes an account or a payer (such as cash on delivery to an account) is refused; add it in nShift Delivery."),
  amount: z.number().min(0).max(10_000_000).optional().describe('Amount the addon needs, e.g. an insurance value.'),
  currencyCode: z.string().trim().regex(/^[A-Z]{3}$/).optional().describe('ISO 4217 currency of the amount.'),
  reference: text(60).optional().describe('The reference the addon asks for.'),
  misc: text(200).optional().describe('The value the addon names misc, e.g. the mobile number of NOTSMS, the e-mail of NOTEMAIL or the age of AGECHK.'),
  email: z.string().trim().email().max(200).optional(),
  phone: text(30).optional(),
  sms: text(30).optional(),
  text1: text(100).optional(),
  text2: text(100).optional(),
  text3: text(100).optional(),
  text4: text(100).optional(),
  date: date.optional(),
  timeFrom: time.optional(),
  timeTo: time.optional(),
  quantity: z.number().int().min(0).max(100_000).optional(),
});

export const parcel = z.strictObject({
  copies: z.number().int().min(1).max(99).optional().describe('How many parcels of this kind. Default 1.'),
  weight: z.number().positive().max(100_000).optional().describe('Weight of one parcel in kg.'),
  contents: text(100).optional().describe('What is in it.'),
  packageCode: code(20).optional().describe("The carrier's package type code, when the service asks for one (list_carriers)."),
  reference: text(60).optional().describe('Reference printed on this parcel.'),
  marking: text(60).optional(),
  partOrderNo: text(60).optional().describe('Part order number of this parcel group, to remove or close it apart in a consolidated shipment.'),
});

/** An e-mail sent by nShift to the receiver when the shipment is printed (option ENOT). */
export const notification = z.strictObject({
  to: z.string().trim().email().max(200).describe("The receiver's e-mail."),
  message: text(500).optional().describe('Text in the e-mail.'),
  languageCode: z.enum(['da', 'sv', 'no', 'fi', 'en', 'de']).optional().describe('Language of the e-mail.'),
});

/** The shipment as the tools take it: the fields the everyday work needs, and nothing that chooses who pays or gets paid. */
export const shipmentShape = {
  senderQuickId: text(30).describe("The sender's quick id in nShift Delivery (Maintenance > Senders, list_senders), e.g. \"1\". The sender is always one of the company's own."),
  receiver: address.optional().describe('Who gets the shipment. Give this or receiverQuickId.'),
  receiverQuickId: text(30).optional().describe("A receiver from nShift Delivery's address book (list_receivers), instead of receiver."),
  pickupPoint: code(30).optional().describe('The pickup point (agent) id from find_pickup_points, for a service delivered to a pickup point.'),
  serviceId: code(20).describe('The service code, e.g. P19 (PostNord MyPack Collect); list_carriers lists them.'),
  addons: z.array(addon).max(15).optional().describe('Additional services, e.g. notification by text message.'),
  parcels: z.array(parcel).min(1).max(50).describe('The parcels, one row per kind.'),
  orderNo: text(60).optional().describe('Order number from the webshop or ERP.'),
  senderReference: text(60).optional(),
  receiverReference: text(60).optional(),
  goodsDescription: text(100).optional(),
  deliveryInstruction: text(200).optional().describe('Instruction to the driver.'),
  shipDate: date.optional().describe('Day it is handed to the carrier. Default today.'),
  notifications: z.array(notification).max(3).optional().describe('E-mails nShift sends to the receiver when the shipment is printed.'),
};

export type ShipmentInput = z.infer<z.ZodObject<typeof shipmentShape>>;

/** Drop undefined values. */
export function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

/** The body nShift takes for a shipment, a stored shipment and a price lookup. */
export function shipmentBody(input: ShipmentInput, options: { returnOnly?: boolean; consolidate?: boolean } = {}): Record<string, unknown> {
  if (!input.receiver && !input.receiverQuickId) {
    throw new ShipmentInputError('Give the receiver, or receiverQuickId for a receiver in the address book.');
  }
  const service: Record<string, unknown> = { id: input.serviceId };
  if (input.addons?.length) service.addons = input.addons.map(entry => compact({ ...entry }));
  if (options.returnOnly) {
    service.normalShipment = false;
    service.returnShipment = true;
  }
  const opts: Array<Record<string, unknown>> = (input.notifications ?? []).map(entry => compact({ id: 'ENOT', to: entry.to, message: entry.message, languageCode: entry.languageCode }));
  if (options.consolidate) opts.push({ id: 'CONSOLIDATE' });
  return compact({
    sender: { quickId: input.senderQuickId },
    receiver: input.receiver ? compact({ ...input.receiver }) : { quickId: input.receiverQuickId },
    agent: input.pickupPoint ? { quickId: input.pickupPoint } : undefined,
    service,
    // valuePerParcel: the weight given is that of one parcel, as the input says, not of all copies together.
    parcels: input.parcels.map(entry => compact({ ...entry, copies: entry.copies ?? 1, valuePerParcel: true })),
    orderNo: input.orderNo,
    senderReference: input.senderReference,
    receiverReference: input.receiverReference,
    goodsDescription: input.goodsDescription,
    deliveryInstruction: input.deliveryInstruction,
    shipDate: input.shipDate,
    options: opts.length ? opts : undefined,
  });
}

/** Thrown when the input cannot make a shipment; nothing was sent. */
export class ShipmentInputError extends Error {
  constructor(message: string) {
    super(`Refused: ${message} Nothing was sent.`);
    this.name = 'ShipmentInputError';
  }
}

/** Printing: which media the documents are made for. */
export const labelMedia = z
  .string()
  .trim()
  .regex(/^(?:laser|thermo)-[a-z0-9]{1,12}$/, 'a media name such as laser-a4 or thermo-se')
  .optional()
  .describe('Media the labels are made for: laser-a4 (default, PDF for an office printer) or a thermal media such as thermo-se or thermo-250 (ZPL).');

/** The print configuration for one media: PDF for laser, ZPL for thermal. */
export function printConfig(media = 'laser-a4'): Record<string, unknown> {
  return { target1Media: media, target1Type: media.startsWith('thermo') ? 'zpl' : 'pdf', target1XOffset: 0, target1YOffset: 0 };
}

// ---------------------------------------------------------------------------------------------------------------------
// Answers

export const str = (value: unknown): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value !== '' ? value : null;
};

export const num = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) return Number(value);
  return null;
};

export const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : value === 'true' ? true : value === 'false' ? false : null);

export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * nShift's time stamps ("2015-06-03T13:18:30.904+0000") as ISO 8601 ("2015-06-03T13:18:30.904+00:00"). A value in
 * another form is given as it is; a missing one is null.
 */
export function isoTime(value: unknown): string | null {
  const raw = str(value);
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(\d{2})$/.exec(raw);
  return match ? `${match[1]}${match[2]}:${match[3]}` : raw;
}

/** A decimal string with two decimals for an amount nShift gives as a number; never rounded beyond what it gave. */
export function amountString(value: unknown): string | null {
  const n = num(value);
  if (n === null) return null;
  const text = String(n);
  const decimals = text.includes('.') ? text.split('.')[1]!.length : 0;
  return decimals <= 2 ? n.toFixed(2) : text;
}

/**
 * Field names that never leave this server: carrier credentials on partner data (EDI passwords, keys, price enquiry
 * passwords) and the accounts money is paid to (giro and bank accounts, IBAN). A tool does not need them, and the AI
 * should not see them.
 */
const SECRET_FIELDS = new Set([
  'ediuserid',
  'ediuserid2',
  'edipassword',
  'edipassword2',
  'edikey',
  'priceenquiry',
  'priceenquirypassword',
  'carriercredential1',
  'carriercredential2',
  'carriercredential3',
  'accounts',
  'ibanaccount',
  'account',
  'accounttype',
  'bank',
]);

/** The vendor's data without the fields in SECRET_FIELDS, at any depth. */
export function withoutSecrets(value: unknown, depth = 0): unknown {
  if (depth > 40) return '[nested too deep]';
  if (Array.isArray(value)) return value.map(entry => withoutSecrets(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELDS.has(key.toLowerCase())) continue;
      out[key] = withoutSecrets(entry, depth + 1);
    }
    return out;
  }
  return value;
}

/** The offset of a time zone at a moment, as "+01:00". */
function offsetAt(zone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(at);
  const name = parts.find(part => part.type === 'timeZoneName')?.value ?? 'GMT';
  const match = /GMT([+-]\d{2}):?(\d{2})?/.exec(name);
  return match ? `${match[1]}:${match[2] ?? '00'}` : '+00:00';
}

/** Thrown for a time zone the runtime does not know; nothing was read. */
export class TimeZoneError extends Error {
  constructor() {
    super('Refused: unknown time zone. Use an IANA name such as Europe/Copenhagen. Nothing was read.');
    this.name = 'TimeZoneError';
  }
}

/**
 * The bound nShift's date filters take (ISO 8601 with an offset): a plain date is the start or the end of that day in
 * the time zone; a date and time is given as it is.
 */
export function dateBound(value: string, end: boolean, zone = 'Europe/Copenhagen'): string {
  if (value.includes('T')) return value;
  try {
    const offset = offsetAt(zone, new Date(`${value}T12:00:00Z`));
    return `${value}T${end ? '23:59:59' : '00:00:00'}${offset}`;
  } catch {
    throw new TimeZoneError();
  }
}

/**
 * The vendor's data as a tool passes it on: without the fields in SECRET_FIELDS, and with any failure nShift reports
 * inside a successful body reduced to its status or a fixed text (nestedFailuresAsStatus).
 */
export function passthrough(value: unknown): unknown {
  return nestedFailuresAsStatus(withoutSecrets(value));
}
