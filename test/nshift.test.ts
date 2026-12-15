// nShift's everyday tools against a mock of the REST API built from the examples in nShift's RAML: what is sent,
// what is refused before anything is sent, and what never leaves the server (accounts, carrier credentials).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNshiftGateway, nshiftToolCatalog } from '../src/gateway.js';
import { dateBound, withoutSecrets } from '../src/nshift/values.js';
import { BASE, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.NSHIFT_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const RECEIVER = { name: 'Lise Jensen', address1: 'Skovvej 2', zipcode: '8000', city: 'Aarhus C', country: 'dk', email: 'lise@example.com' };
const SHIPMENT = { senderQuickId: '1', receiver: RECEIVER, serviceId: 'P19', parcels: [{ weight: 2.75, contents: 'Kaffe' }], orderNo: '1042' };
const CREATED = [
  {
    id: '5666306',
    status: 'PRINTED',
    orderNo: '1042',
    serviceId: 'P19',
    parcelCount: 1,
    parcels: [{ parcelNo: '69563053713SE', reference: null }],
    prints: [{ id: '10234441', type: 'pdf', description: 'Label', href: `${BASE}/shipments/5666306/prints/10234441` }],
  },
];

function body(fetchImpl: { mock: { calls: unknown[][] } }, index = 0): Record<string, unknown> {
  return JSON.parse(String((fetchImpl.mock.calls[index]?.[1] as RequestInit).body)) as Record<string, unknown>;
}

describe('money', () => {
  it('marks exactly the changes that can cost money', () => {
    const money = nshiftToolCatalog.filter(entry => entry.movesMoney).map(entry => entry.name).sort();
    expect(money).toEqual(['add_to_consolidated_shipment', 'book_pickup', 'close_consolidated_shipment', 'create_return_shipment', 'create_shipment', 'send_stored_shipment']);
    for (const entry of nshiftToolCatalog) expect(entry.requiresConfirmation).toBe(entry.movesMoney);
  });

  it('has no input field that names an account, a bank or a carrier customer number', () => {
    const text = JSON.stringify(nshiftToolCatalog.map(entry => entry.inputSchema));
    for (const field of ['"account"', '"accountType"', '"bank"', '"ibanAccount"', '"accounts"', '"custNo"', '"freightPayer"', '"returnPart"', '"senderPartners"']) {
      expect(text, field).not.toContain(field);
    }
  });

  it('refuses an addon that declares an account or a payer, read right before, and sends one that does not', async () => {
    const partners = [
      {
        id: 'PLAB',
        services: [
          {
            id: 'P19',
            addons: [
              { id: 'NOTSMS', values: [{ id: 'misc' }] },
              { id: 'COD', values: [{ id: 'amount' }, { id: 'account' }, { id: 'reference' }] },
            ],
          },
        ],
      },
    ];
    const { gw, fetchImpl } = gateway({ [`GET ${BASE}/meta/lists/partners`]: { body: partners }, [`POST ${BASE}/shipments`]: { status: 201, body: CREATED } });
    const cod = await gw.callTool('create_shipment', { ...SHIPMENT, addons: [{ id: 'COD', amount: 100, reference: '1042' }] });
    expect(cod.isError).toBe(true);
    expect(texts(cod).join(' ')).toContain('account or a payer');
    const unknown = await gw.callTool('create_shipment', { ...SHIPMENT, addons: [{ id: 'RPAY', misc: '123456' }] });
    expect(unknown.isError).toBe(true);
    expect(fetchImpl.mock.calls.every(call => (call[1] as RequestInit).method === 'GET')).toBe(true);
    const sms = await gw.callTool('create_shipment', { ...SHIPMENT, addons: [{ id: 'NOTSMS', misc: '+4512345678' }] });
    expect(sms.isError).toBeUndefined();
    const sent = fetchImpl.mock.calls.find(call => (call[1] as RequestInit).method === 'POST')!;
    expect(JSON.parse(String((sent[1] as RequestInit).body)).shipment.service.addons).toEqual([{ id: 'NOTSMS', misc: '+4512345678' }]);
  });

  it('refuses an addon with an account before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_shipment', { ...SHIPMENT, addons: [{ id: 'COD', amount: 100, account: '900-2031' }] });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("creates a shipment from the company's own sender, and refuses the same shipment again within 10 minutes", async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/shipments`]: { status: 201, body: CREATED } });
    const first = await gw.callTool('create_shipment', SHIPMENT);
    expect(first.isError).toBeUndefined();
    const sent = body(fetchImpl);
    expect(sent.printConfig).toEqual({ target1Media: 'laser-a4', target1Type: 'pdf', target1XOffset: 0, target1YOffset: 0 });
    expect(sent.shipment).toEqual({
      sender: { quickId: '1' },
      receiver: { ...RECEIVER, country: 'DK' },
      service: { id: 'P19' },
      parcels: [{ weight: 2.75, contents: 'Kaffe', copies: 1, valuePerParcel: true }],
      orderNo: '1042',
    });
    expect(first.structuredContent).toMatchObject({ shipments: [{ id: '5666306', status: 'printed' }], prints: [{ printId: '10234441' }] });

    const again = await gw.callTool('create_shipment', SHIPMENT);
    expect(again.isError).toBe(true);
    expect(texts(again).join(' ')).toContain('allowDuplicate');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const allowed = await gw.callTool('create_shipment', { ...SHIPMENT, allowDuplicate: true });
    expect(allowed.isError).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('lets a shipment nShift refused (422) be sent again at once, and names the fields', async () => {
    const { gw, fetchImpl } = gateway({
      [`POST ${BASE}/shipments`]: { status: 422, body: [{ message: 'Not valid postal code', messageCode: 'ZipCode', field: 'Address_Zipcode', location: '', type: 'error' }] },
    });
    const first = await gw.callTool('create_shipment', SHIPMENT);
    expect(first.isError).toBe(true);
    expect(texts(first).join(' ')).toContain('Address_Zipcode: Not valid postal code');
    expect((await gw.callTool('create_shipment', SHIPMENT)).isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('makes a return only, from the customer back to the sender given', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/shipments`]: { status: 201, body: CREATED } });
    await gw.callTool('create_return_shipment', SHIPMENT);
    const shipment = body(fetchImpl).shipment as Record<string, Record<string, unknown>>;
    expect(shipment.service).toEqual({ id: 'P19', normalShipment: false, returnShipment: true });
    expect(shipment.sender).toEqual({ quickId: '1' });
    expect(shipment).not.toHaveProperty('returnPart');
  });

  it('books a pickup without a customer number, at most 50 shipments', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/pickup-bookings`]: { status: 201, body: [{ id: '884213', status: 'CONFIRMED', shipmentIds: ['5623411'] }] } });
    const result = await gw.callTool('book_pickup', { shipmentIds: ['5623411'], pickupDate: '2026-12-09', pickupTimeFrom: '09:00', pickupTimeTo: '16:00', location: 'Port 3' });
    expect(result.isError).toBeUndefined();
    expect(body(fetchImpl)).toEqual({ shipmentIds: ['5623411'], pickupDate: '2026-12-09', pickupTimeFrom: '09:00', pickupTimeTo: '16:00', location: 'Port 3' });
    expect((await gw.callTool('book_pickup', { shipmentIds: ['1'], custNo: '123456' })).isError).toBe(true);
    const many = Array.from({ length: 51 }, (_, i) => String(i + 1));
    expect((await gw.callTool('book_pickup', { shipmentIds: many })).isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses every change when writes are not enabled, without calling nShift', async () => {
    delete process.env.NSHIFT_ENABLE_WRITES;
    const { gw, fetchImpl } = gateway({});
    expect((await gw.callTool('create_shipment', SHIPMENT)).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('deleting and cancelling', () => {
  const recently = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const longAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();

  it('cancels only a printed shipment, read right before', async () => {
    const printed = gateway({
      [`GET ${BASE}/shipments-history`]: { body: { shipments: [{ id: '42', status: 'PRINTED', printed: recently }] } },
      [`DELETE ${BASE}/shipments/42`]: { status: 200, body: null },
    });
    const ok = await printed.gw.callTool('cancel_shipment', { shipmentId: '42' });
    expect(ok.isError).toBeUndefined();
    expect(printed.fetchImpl.mock.calls.map(call => (call[1] as RequestInit).method)).toEqual(['GET', 'DELETE']);

    for (const status of ['DISPATCHING', 'DELIVERED', 'CANCELLED']) {
      const later = gateway({ [`GET ${BASE}/shipments-history`]: { body: { shipments: [{ id: '42', status, printed: recently }] } } });
      const result = await later.gw.callTool('cancel_shipment', { shipmentId: '42' });
      expect(result.isError).toBe(true);
      expect(texts(result).join(' ')).toContain(status.toLowerCase());
      expect(later.fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('takes a shipment printed more than 48 hours ago, or with no print time, to be with the carrier', async () => {
    for (const row of [{ printed: longAgo }, {}, { printed: longAgo, shipDate: recently }]) {
      const old = gateway({ [`GET ${BASE}/shipments-history`]: { body: { shipments: [{ id: '42', status: 'PRINTED', ...row }] } } });
      const result = await old.gw.callTool('cancel_shipment', { shipmentId: '42' });
      if ('shipDate' in row) {
        expect(old.fetchImpl).toHaveBeenCalledTimes(2);
        continue;
      }
      expect(result.isError).toBe(true);
      expect(old.fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('deletes a stored shipment only when nShift still has it as one', async () => {
    const gone = gateway({});
    const result = await gone.gw.callTool('delete_stored_shipment', { storedShipmentId: '7' });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('sent or deleted already');
    expect(gone.fetchImpl).toHaveBeenCalledTimes(1);

    const there = gateway({ [`GET ${BASE}/stored-shipments/7`]: { body: SHIPMENT }, [`DELETE ${BASE}/stored-shipments/7`]: { status: 200, body: null } });
    expect((await there.gw.callTool('delete_stored_shipment', { storedShipmentId: '7' })).isError).toBeUndefined();
    expect(there.fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('stored shipments', () => {
  it('changes only the fields given and keeps the rest', async () => {
    const current = {
      sender: { quickId: '1' },
      senderPartners: [{ id: 'PLAB', custNo: 'XX' }],
      receiver: { name: 'Lise Jensen', zipcode: '8000' },
      service: { id: 'P15', addons: [{ id: 'NOTSMS' }] },
      parcels: [{ copies: 1, weight: 1 }],
      orderNo: '1042',
      options: [{ id: 'ENOT', to: 'old@example.com' }, { id: 'OTHER' }],
    };
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/stored-shipments/7`]: { body: current },
      [`PUT ${BASE}/stored-shipments/7`]: { body: { id: '7', status: 'READY', statuses: [] } },
    });
    const result = await gw.callTool('update_stored_shipment', {
      storedShipmentId: '7',
      changes: { serviceId: 'P19', notifications: [{ to: 'lise@example.com' }] },
    });
    expect(result.isError).toBeUndefined();
    expect(body(fetchImpl, 1)).toEqual({
      ...current,
      service: { id: 'P19', addons: [{ id: 'NOTSMS' }] },
      options: [{ id: 'OTHER' }, { id: 'ENOT', to: 'lise@example.com' }],
    });
    await gw.callTool('update_stored_shipment', { storedShipmentId: '7', changes: { parcels: [{ copies: 3, weight: 2 }] } });
    expect((body(fetchImpl, 3) as { parcels: unknown }).parcels).toEqual([{ copies: 3, weight: 2, valuePerParcel: true }]);
  });

  it('answers what nShift finds wrong with a stored shipment', async () => {
    const { gw } = gateway({
      [`GET ${BASE}/stored-shipments`]: {
        body: [{ id: '4127538', status: 'INVALID', orderNo: '1042', statuses: [{ message: 'Not valid postal code', field: 'Address_Zipcode', type: 'error' }] }],
      },
    });
    const result = await gw.callTool('list_stored_shipments', { status: 'invalid' });
    expect(result.structuredContent).toMatchObject({
      storedShipments: [{ id: '4127538', status: 'invalid', problems: [{ type: 'error', field: 'Address_Zipcode', message: 'Not valid postal code' }] }],
    });
  });

  it('leaves carrier credentials and accounts out of a stored shipment', async () => {
    const { gw } = gateway({
      [`GET ${BASE}/stored-shipments/7`]: {
        body: { ...SHIPMENT, senderPartners: [{ id: 'PLAB', custNo: 'XX', ediPassword: 'pw-1', carrierCredential1: 'c-1' }], service: { id: 'P19', addons: [{ id: 'COD', amount: 10, account: '900-2031', bank: 'B' }] } },
      },
    });
    const text = JSON.stringify(await gw.callTool('get_stored_shipment', { storedShipmentId: '7' }));
    expect(text).toContain('"custNo":"XX"');
    for (const secret of ['pw-1', 'c-1', '900-2031', 'ediPassword', '"bank"']) expect(text).not.toContain(secret);
  });
});

describe('finding an order', () => {
  it('looks in the history by four fields and in stored shipments by two, and merges what it finds', async () => {
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/shipments-history`]: { body: { shipments: [{ id: '1', status: 'DELIVERED', orderNo: '1042', created: '2026-12-01T10:00:00.000+0000' }] } },
      [`GET ${BASE}/stored-shipments`]: { status: 403, body: {} },
    });
    const result = await gw.callTool('find_order', { query: '1042' });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    const data = result.structuredContent as { shipments: unknown[]; storedShipments: unknown[]; failures: Array<{ part: string; error: string }> };
    expect(data.shipments).toHaveLength(1);
    expect(data.storedShipments).toEqual([]);
    expect(data.failures.map(f => f.error)).toEqual(['nShift API request failed with HTTP 403', 'nShift API request failed with HTTP 403']);
  });
});

describe('the shipping overview', () => {
  it('counts per service and status over pages, and names services from the carriers list', async () => {
    let page = 0;
    // Two pages of history: the stub answers by page.
    const pages = [
      { page: 0, totalPages: 2, shipments: [{ id: '1', serviceId: 'P19', status: 'DELIVERED', parcelCount: 2 }, { id: '2', serviceId: 'P19', status: 'CANCELLED', parcelCount: 1 }] },
      { page: 1, totalPages: 2, shipments: [{ id: '3', serviceId: 'DHLP', status: 'PRINTED', parcelCount: 1, returnShipment: true }] },
    ];
    const custom = createNshiftGateway({
      apiKeyId: 'uuuu-ssss-eeee-rrrr-1',
      apiKeySecret: 'tttt-gggg-wwww-vvvv-1',
      baseUrl: BASE,
      fetchImpl: (async (input: string) => {
        const path = String(input).split('?')[0]!.slice(BASE.length);
        if (path === '/shipments-history') return Response.json(pages[page++]);
        return Response.json([{ id: 'PLAB', description: 'PostNord', services: [{ id: 'P19', description: 'MyPack Collect' }] }]);
      }) as unknown as typeof fetch,
    });
    const result = await custom.callTool('get_shipping_overview', { dateFrom: '2026-11-01', dateTo: '2026-11-30' });
    expect(result.structuredContent).toMatchObject({
      shipments: 3,
      parcels: 4,
      complete: true,
      byService: [
        { serviceId: 'P19', serviceName: 'MyPack Collect', carrier: 'PostNord', shipments: 2, parcels: 3, cancelled: 1, delivered: 1, returns: 0 },
        { serviceId: 'DHLP', serviceName: null, shipments: 1, returns: 1 },
      ],
    });
  });
});

describe('labels', () => {
  it('answers the PDFs as files, and makes fresh copies when the hour has passed', async () => {
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/shipments/42/pdfs`]: { body: [] },
      [`POST ${BASE}/shipments/42/pdfs`]: { body: [{ id: '10234514', pdf: 'JVBERi0xLjQK', description: 'Label' }] },
    });
    const result = await gw.callTool('get_shipment_labels', { shipmentId: '42' });
    expect(result.isError).toBeUndefined();
    expect(result.files).toEqual([{ type: 'resource', resource: { uri: 'nshift://shipments/42/pdfs/shipment-42-10234514.pdf', mimeType: 'application/pdf', blob: 'JVBERi0xLjQK' } }]);
    expect(result.structuredContent).toMatchObject({ copies: true, documents: [{ pdfId: '10234514', description: 'Label' }] });
    expect(texts(result).join(' ')).not.toContain('JVBERi0xLjQK');
    expect(fetchImpl.mock.calls.map(call => (call[1] as RequestInit).method)).toEqual(['GET', 'POST']);
  });
});

describe('addresses', () => {
  it('creates a receiver with its postal address and no account', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/addresses/receivers`]: { status: 201, body: { id: 1648032, quickId: 'K-1' } } });
    const result = await gw.callTool('create_receiver', { quickId: 'K-1', address: RECEIVER });
    expect(result.isError).toBeUndefined();
    expect(body(fetchImpl)).toEqual({ quickId: 'K-1', postalAddress: { ...RECEIVER, country: 'DK' } });
    expect((await gw.callTool('create_receiver', { quickId: 'K-2', address: RECEIVER, ibanAccount: { account: 'SE35' } })).isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('lists senders without their accounts', async () => {
    const { gw } = gateway({
      [`GET ${BASE}/addresses/senders`]: {
        body: { page: 0, totalPages: 1, senderReceiverData: [{ id: 893290, quickId: '1', accounts: [{ account: '900-2031' }], ibanAccount: { account: 'SE3550000000054910000003' } }] },
      },
    });
    const text = JSON.stringify(await gw.callTool('list_senders', {}));
    expect(text).toContain('"quickId":"1"');
    expect(text).not.toContain('900-2031');
    expect(text).not.toContain('SE355');
  });
});

describe('values', () => {
  it('reads a plain date as the start or the end of the day in Copenhagen, summer and winter', () => {
    expect(dateBound('2026-07-01', false)).toBe('2026-07-01T00:00:00+02:00');
    expect(dateBound('2026-12-31', true)).toBe('2026-12-31T23:59:59+01:00');
    expect(dateBound('2026-12-31T08:00:00Z', true)).toBe('2026-12-31T08:00:00Z');
    expect(dateBound('2026-12-31', false, 'Europe/Helsinki')).toBe('2026-12-31T00:00:00+02:00');
  });

  it('removes accounts and carrier credentials at any depth', () => {
    expect(withoutSecrets({ a: [{ ediKey: 'k', ok: 1, Account: 'x' }], ibanAccount: {} })).toEqual({ a: [{ ok: 1 }] });
  });
});

describe('consolidation', () => {
  it('says so when nShift made an ordinary shipment instead, and guards against repeats', async () => {
    const { gw, fetchImpl } = gateway({
      [`POST ${BASE}/consolidated-shipments`]: { status: 201, body: [{ id: '77', status: 'PRINTED', consolidated: false, parcels: [{ parcelNo: '1', partOrderNo: 'A1' }] }] },
    });
    const input = { ...SHIPMENT, parcels: [{ weight: 1, partOrderNo: 'A1' }] };
    const result = await gw.callTool('add_to_consolidated_shipment', input);
    expect(result.isError).toBeUndefined();
    expect((result.structuredContent as { note: string }).note).toContain('could not consolidate');
    expect(result.structuredContent).toMatchObject({ shipments: [{ id: '77', parcels: [{ partOrderNo: 'A1' }] }] });
    const shipment = body(fetchImpl).shipment as { options: unknown[]; parcels: unknown[] };
    expect(shipment.options).toEqual([{ id: 'CONSOLIDATE' }]);
    expect(shipment.parcels).toEqual([{ weight: 1, partOrderNo: 'A1', copies: 1, valuePerParcel: true }]);
    expect((await gw.callTool('add_to_consolidated_shipment', input)).isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('says nothing goes to the carrier when nShift consolidated', async () => {
    const { gw } = gateway({ [`POST ${BASE}/consolidated-shipments`]: { status: 201, body: [{ id: '78', consolidated: true }] } });
    const result = await gw.callTool('add_to_consolidated_shipment', SHIPMENT);
    expect((result.structuredContent as { note: string }).note).toContain('Nothing goes to the carrier');
  });
});

describe('printing', () => {
  it('sends one print job per copy, with no options nShift Print ignores', async () => {
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/shipments/42/prints`]: { body: [{ id: '9', type: 'pdf', description: 'Label' }] },
      [`POST ${BASE}/print/shipments/42/prints/9/printjobs`]: { status: 201, body: { id: 'j', status: 'queued' } },
    });
    const result = await gw.callTool('print_shipment', { shipmentId: '42', printerId: 3, copies: 2 });
    expect(result.isError).toBeUndefined();
    const posts = fetchImpl.mock.calls.filter(call => (call[1] as RequestInit).method === 'POST');
    expect(posts).toHaveLength(2);
    expect(JSON.parse(String((posts[0]?.[1] as RequestInit).body))).toEqual({ printerId: 3, contentType: 'pdf_uri' });
  });
});

describe('carriers', () => {
  it('hides the addon values that name who is paid or pays', async () => {
    const { gw } = gateway({
      [`GET ${BASE}/meta/lists/partners`]: {
        body: [{ id: 'PLAB', description: 'PostNord', services: [{ id: 'P19', description: 'MyPack', supportsStatuses: false, addons: [{ id: 'COD', values: [{ id: 'amount' }, { id: 'account' }, { id: 'custNo' }] }] }] }],
      },
    });
    const text = JSON.stringify((await gw.callTool('list_carriers', { carrier: 'PLAB' })).structuredContent);
    expect(text).toContain('"amount"');
    expect(text).toContain('"reportsStatuses":false');
    expect(text).not.toContain('custNo');
    expect(text).not.toContain('"account"');
  });
});

describe('addons in a batch and in the flat service list', () => {
  const flat = [{ id: 'P19', addons: [{ id: 'NOTSMS', values: [{ id: 'misc' }] }, { id: 'COD', values: [{ id: 'amount' }, { id: 'account' }] }] }];

  it('checks every row of a batch against the services read once, before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({ [`GET ${BASE}/meta/lists/partners`]: { body: flat } });
    const result = await gw.callTool('create_stored_shipments', {
      items: [
        { ...SHIPMENT, addons: [{ id: 'NOTSMS', misc: '+4512345678' }] },
        { ...SHIPMENT, orderNo: '1043', addons: [{ id: 'COD', amount: 100, text1: 'SE3550000000054910000003' }] },
        { ...SHIPMENT, orderNo: '1044', addons: [{ id: 'RPAY', misc: '123456' }] },
      ],
    });
    expect(result.isError).toBe(true);
    const text = texts(result).join(' ');
    expect(text).toContain('account or a payer');
    expect(text).toContain('no addon RPAY');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('finds a service in a flat list, as in nShift\'s example', async () => {
    const { gw } = gateway({ [`GET ${BASE}/meta/lists/partners`]: { body: flat }, [`POST ${BASE}/stored-shipments`]: { status: 201, body: { id: '9', status: 'READY' } } });
    const result = await gw.callTool('create_stored_shipment', { ...SHIPMENT, addons: [{ id: 'NOTSMS', misc: '+4512345678' }] });
    expect(result.isError).toBeUndefined();
  });
});
