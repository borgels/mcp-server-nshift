// Answers in a fixed form (outputSchema): a tool that declares one maps nShift's response into it, lists it on the
// MCP server and in the gateway catalog, and returns its data as structuredContent in that form. An answer that does
// not fit is never refused: it goes on as text only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nshiftGatewayTools, nshiftToolCatalog } from '../src/gateway.js';
import { amountString, isoTime } from '../src/nshift/values.js';
import { NSHIFT_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/nshift.js';
import { BASE, connect, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('NSHIFT_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

// One shipment as in nShift's documentation (GET /shipments-history), with made-up parties.
const HISTORY_ROW = {
  href: `${BASE}/shipments/5666306`,
  id: '5666306',
  status: 'DELIVERED',
  shipmentNo: null,
  orderNo: '1042',
  route: null,
  routingCode: null,
  reference: 'Ordre 1042',
  serviceId: 'P19',
  parcelCount: 1,
  sndName: 'Demo Lager ApS',
  sndZipcode: '5000',
  sndCity: 'ODENSE C',
  sndCountry: 'DK',
  sndQuickId: '1',
  rcvName: 'Lise Jensen',
  rcvZipcode: '8000',
  rcvCity: 'AARHUS C',
  rcvCountry: 'DK',
  rcvQuickId: '',
  created: '2026-12-07T13:18:30.904+0000',
  changed: '2026-12-08T09:01:00.000+0000',
  shipDate: '2026-12-07T13:18:30.000+0000',
  printed: '2026-12-07T13:18:31.000+0000',
  returnShipment: false,
  normalShipment: false,
  consolidated: false,
  deliveryCode: '342345',
  profileGroup: 'Standard',
  parcels: [{ parcelNo: '00370730253564880051', returnParcelNo: null, reference: '', partOrderNo: '' }],
  pdfs: null,
  prints: null,
  addons: '[NOTSMS]',
  statuses: null,
};

const SHIPMENT_IN_FORM = {
  id: '5666306',
  status: 'delivered',
  shipmentNo: null,
  orderNo: '1042',
  reference: 'Ordre 1042',
  serviceId: 'P19',
  parcelCount: 1,
  parcels: [{ parcelNo: '00370730253564880051', returnParcelNo: null, reference: null, partOrderNo: null }],
  sender: { name: 'Demo Lager ApS', zipcode: '5000', city: 'ODENSE C', country: 'DK', quickId: '1' },
  receiver: { name: 'Lise Jensen', zipcode: '8000', city: 'AARHUS C', country: 'DK', quickId: null },
  returnShipment: false,
  consolidated: false,
  shipDate: '2026-12-07T13:18:30.000+00:00',
  printed: '2026-12-07T13:18:31.000+00:00',
  created: '2026-12-07T13:18:30.904+00:00',
  changed: '2026-12-08T09:01:00.000+00:00',
};

describe('the form', () => {
  it('is declared as an object schema on the tools that have one, without format or $schema', () => {
    const withForm = nshiftGatewayTools.filter(tool => tool.outputSchema);
    expect(withForm.map(tool => tool.name)).toEqual(expect.arrayContaining(['check_connection', 'find_order', 'get_shipment', 'search_shipments', 'get_shipping_prices']));
    for (const tool of withForm) {
      expect(tool.outputSchema!.type, tool.name).toBe('object');
      expect(JSON.stringify(tool.outputSchema)).not.toContain('"format"');
      expect(tool.outputSchema).not.toHaveProperty('$schema');
    }
    expect(nshiftToolCatalog.find(entry => entry.name === 'get_shipment')?.outputSchema).toEqual(nshiftGatewayTools.find(tool => tool.name === 'get_shipment')?.outputSchema);
  });

  it('writes amounts as decimal strings, never rounded', () => {
    expect(amountString(69)).toBe('69.00');
    expect(amountString(52.5)).toBe('52.50');
    expect(amountString(12.345)).toBe('12.345');
    expect(amountString('89')).toBe('89.00');
    expect(amountString(null)).toBeNull();
  });

  it("writes nShift's time stamps as ISO 8601", () => {
    expect(isoTime('2015-06-03T13:18:30.904+0000')).toBe('2015-06-03T13:18:30.904+00:00');
    expect(isoTime('2015-06-03T13:18:30+0100')).toBe('2015-06-03T13:18:30+01:00');
    expect(isoTime('2022-02-01 12:36:43.685')).toBe('2022-02-01 12:36:43.685');
    expect(isoTime('')).toBeNull();
  });
});

describe('the gateway', () => {
  it('returns a shipment in the form as structuredContent and as text', async () => {
    const { gw, fetchImpl } = gateway({ [`GET ${BASE}/shipments-history`]: { body: { page: 0, totalPages: 1, shipments: [HISTORY_ROW] } } });
    const result = await gw.callTool('get_shipment', { shipmentId: '5666306' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ found: true, shipment: SHIPMENT_IN_FORM });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(`${BASE}/shipments-history?page=0&searchField=shipmentId&searchValue=5666306`);
    const tool = NSHIFT_TOOLS.find(t => t.name === 'nshift_get_shipment')!;
    expect(tool.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
    expect(texts(result)[0]).toContain(JSON.stringify({ found: true, shipment: SHIPMENT_IN_FORM }));
  });

  it('keeps the form for a field nShift did not give: null, never left out', async () => {
    const { gw } = gateway({ [`GET ${BASE}/shipments-history`]: { body: { shipments: [{ id: '5' }] } } });
    const result = await gw.callTool('get_shipment', { shipmentId: '5' });
    const shipment = (result.structuredContent as { shipment: Record<string, unknown> }).shipment;
    expect(shipment.orderNo).toBeNull();
    expect(shipment.parcels).toEqual([]);
    expect(shipment.receiver).toEqual({ name: null, zipcode: null, city: null, country: null, quickId: null });
  });

  it('searches with pages from 1 and the period as the bounds of the days in the time zone', async () => {
    const { gw, fetchImpl } = gateway({ [`GET ${BASE}/shipments-history`]: { body: { page: 1, totalPages: 3, shipments: [HISTORY_ROW] } } });
    const result = await gw.callTool('search_shipments', { status: 'delivered', dateFrom: '2026-12-01', dateTo: '2026-12-07', page: 2 });
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.get('dateType')).toBe('printed');
    expect(url.searchParams.get('dateFrom')).toBe('2026-12-01T00:00:00+01:00');
    expect(url.searchParams.get('dateTo')).toBe('2026-12-07T23:59:59+01:00');
    expect(url.searchParams.get('status')).toBe('delivered');
    expect(result.structuredContent).toEqual({ page: 2, totalPages: 3, shipments: [SHIPMENT_IN_FORM] });
  });

  it('answers the connection check with the functions, and the reason when the key is refused', async () => {
    const ok = gateway({
      [`GET ${BASE}/stored-shipments`]: { body: [] },
      [`GET ${BASE}/addresses/senders`]: { status: 403, body: { code: 'FORBIDDEN', message: 'no license' } },
      [`GET ${BASE}/shipments-history`]: { body: { shipments: [] } },
    });
    const answer = (await ok.gw.callTool('check_connection', {})).structuredContent as Record<string, unknown>;
    expect(answer).toMatchObject({ connected: true, reason: 'functions_missing', missingFunctions: ['REST API AddressBook'] });
    expect(JSON.stringify(answer)).not.toContain('no license');

    const refused = gateway({
      [`GET ${BASE}/stored-shipments`]: { status: 401, body: {} },
      [`GET ${BASE}/addresses/senders`]: { status: 401, body: {} },
      [`GET ${BASE}/shipments-history`]: { status: 401, body: {} },
    });
    const result = await refused.gw.callTool('check_connection', {});
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ connected: false, reason: 'key_invalid' });
    expect((result.structuredContent as { message: string }).message).toContain('Maintenance > API keys');
  });
});

describe('the MCP server', () => {
  it('lists the form and returns structuredContent the SDK client checks against it', async () => {
    const { mcpClient } = await connect({ [`GET ${BASE}/shipments-history`]: { body: { page: 0, totalPages: 1, shipments: [HISTORY_ROW] } } });
    const { tools } = await mcpClient.listTools();
    expect(tools.find(t => t.name === 'nshift_get_shipment')?.outputSchema?.type).toBe('object');
    expect(tools.find(t => t.name === 'nshift_get_waybill')?.outputSchema).toBeUndefined();
    const result = await mcpClient.callTool({ name: 'nshift_get_shipment', arguments: { shipmentId: '5666306' } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ found: true, shipment: SHIPMENT_IN_FORM });
  });

  it('passes an answer that does not fit on as text only, never refused', () => {
    const tool = NSHIFT_TOOLS.find(t => t.name === 'nshift_get_shipment')!;
    const wrong = { found: 'yes', shipment: null };
    const result = mcpToolResult(tool, wrong);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(texts(result)[1]).toBe(JSON.stringify(wrong));
  });

  it('leaves a tool without a form as it was: text only', () => {
    const tool = NSHIFT_TOOLS.find(t => t.name === 'nshift_get_waybill')!;
    expect(mcpToolResult(tool, { id: 'i1' })).not.toHaveProperty('structuredContent');
  });
});
