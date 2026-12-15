import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, NshiftClient } from '../src/nshift/client.js';
import { forgetChanges } from '../src/nshift/guards.js';
import { READ_ONLY_POSTS } from '../src/nshift/client.js';
import { createNshiftGateway, nshiftGatewayTools, nshiftToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { NSHIFT_TOOLS } from '../src/tools/nshift.js';
import { BASE, auditLines, connect, stubFetch, texts } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nshift-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('NSHIFT_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq';
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77';

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  it('requires apiKeyId and apiKeySecret, defaults baseUrl to the production API, and ignores the environment', () => {
    process.env.NSHIFT_API_KEY_SECRET = ENV_KEY;
    process.env.NSHIFT_API_KEY_ID = 'env-user-0123456789';
    process.env.NSHIFT_BASE_URL = BASE;

    expect(() => createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', baseUrl: BASE } as never)).toThrow(/requires options\.apiKeySecret/);
    expect(() => createNshiftGateway({ apiKeySecret: KEY_A, baseUrl: BASE } as never)).toThrow(/requires options\.apiKeyId/);
    expect(() => createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_A })).not.toThrow();
    expect(() => createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_A, baseUrl: '' })).toThrow(/requires options\.baseUrl/);
    expect(() => createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: '  ', baseUrl: BASE })).toThrow(/requires options\.apiKeySecret/);
    expect(() => createNshiftGateway(undefined as never)).toThrow(/requires options\.apiKeySecret/);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, NSHIFT_API_KEY_SECRET: ENV_KEY, NSHIFT_BASE_URL: BASE };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', baseUrl: BASE } as never)).toThrow(/requires options\.apiKeySecret/);

    const fetchImpl = stubFetch({ [`GET ${BASE}/shipment-waybills/101`]: { body: { id: 'i1' } } });
    const gw = createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('get_waybill', { waybillId: '101' });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(`Basic ${Buffer.from(`uuuu-ssss-eeee-rrrr-1:${KEY_A}`).toString('base64')}`);

    expect(reads.has('NSHIFT_API_KEY_SECRET')).toBe(false);
    expect(reads.has('NSHIFT_API_KEY_ID')).toBe(false);
    expect(reads.has('NSHIFT_BASE_URL')).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.NSHIFT_API_KEY_SECRET = ENV_KEY;
    process.env.NSHIFT_BASE_URL = BASE;
    const fetchImpl = vi.fn(async () => Response.json({})) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    await new NshiftClient({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', fetchImpl }).get('/shipment-waybills/100');
    expect(headersOf(fetchImpl.mock.calls[0]?.[1] as RequestInit)[API_KEY_HEADER]).toBe(`Basic ${Buffer.from(`uuuu-ssss-eeee-rrrr-1:${ENV_KEY}`).toString('base64')}`);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_waybill', { waybillId: '101' })).join(' ');
    const resultB = texts(await b.callTool('get_waybill', { waybillId: '101' })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = new NshiftClient({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_A, baseUrl: BASE, credentialEnv: {} });
    const b = new NshiftClient({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_B, baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: `short-lived-key-${index}`, baseUrl: BASE });
    }
    const fresh = new NshiftClient({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_A, baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
    // 200 gateways, each checking its key against the tool list: slow on a busy runner.
  }, 30_000);

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.NSHIFT_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_waybill', { waybillId: '101' }, { requestId: 'a' });
    await b.callTool('get_waybill', { waybillId: '101' }, { requestId: 'b' });

    const errors = auditLines(process.env.NSHIFT_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = NSHIFT_TOOLS.find(t => t.name === 'nshift_get_waybill')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'nshift_get_waybill', arguments: { waybillId: '101' } });
      expect(texts(result).join(' ')).not.toContain('test-api-key');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createNshiftGateway> | undefined = createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1',
      apiKeySecret: fakeKey('gcgone'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests. */
const RECEIVER: GatewayJsonObject = { name: 'Demo Kunde ApS', address1: 'Torvet 2', zipcode: '8000', city: 'Aarhus C', country: 'DK' };
const SHIPMENT: GatewayJsonObject = { senderQuickId: '1', receiver: RECEIVER, serviceId: 'P19', parcels: [{ weight: 1.5 }], orderNo: '1001' };
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  check_connection: {},
  find_order: { query: '1001' },
  search_shipments: { searchField: 'orderNo', searchValue: '1001', dateFrom: '2026-12-01', dateTo: '2026-12-07' },
  get_shipment: { shipmentId: '42' },
  list_recent_shipments: {},
  get_shipping_overview: { dateFrom: '2026-12-01', dateTo: '2026-12-07' },
  list_alerts: { fetchId: '12' },
  get_shipment_labels: { shipmentId: '42' },
  list_stored_shipments: { status: 'invalid' },
  get_stored_shipment: { storedShipmentId: '7' },
  create_stored_shipment: SHIPMENT,
  create_stored_shipments: { items: [SHIPMENT] },
  update_stored_shipment: { storedShipmentId: '7', changes: { serviceId: 'P15' } },
  delete_stored_shipment: { storedShipmentId: '7' },
  send_stored_shipment: { storedShipmentId: '7' },
  create_shipment: SHIPMENT,
  create_return_shipment: SHIPMENT,
  cancel_shipment: { shipmentId: '42' },
  print_shipment: { shipmentId: '42', printerId: 3 },
  get_shipping_prices: { ...SHIPMENT, compareServiceIds: ['P15'] },
  get_price_history: {},
  find_pickup_points: { type: 'POSTNORD', country: 'DK', zipcode: '8000' },
  lookup_zipcode: { zipcode: '8000', country: 'DK' },
  list_senders: {},
  list_receivers: { changedSince: '2026-12-01' },
  get_receiver: { quickId: 'K-1' },
  create_receiver: { address: RECEIVER, quickId: 'K-1' },
  update_receiver: { receiverId: '55', changes: { address: { city: 'Aarhus N' } } },
  list_carriers: { carrier: 'PLAB' },
  list_consolidated_shipments: {},
  add_to_consolidated_shipment: SHIPMENT,
  remove_from_consolidated_shipment: { consolidatedId: '8', partOrderNo: 'A1' },
  close_consolidated_shipment: { consolidatedId: '8' },
  list_waybills: {},
  get_waybill: { waybillId: '5' },
  list_manifests: { manifestType: 'SBTL' },
  list_printers: {},
  list_print_jobs: { status: 'FAILED' },
  get_pickup_booking: { bookingId: '9' },
  book_pickup: { shipmentIds: ['42'], pickupDate: '2026-12-09', pickupTimeFrom: '09:00', pickupTimeTo: '16:00' },
};

/** A plain nShift that answers what each tool needs to go through: a printed shipment, a print, a PDF. */
function nshiftLike() {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.slice(new URL(BASE).pathname.length);
    const method = init?.method ?? 'GET';
    if (path === '/shipments-history') return Response.json({ page: 0, totalPages: 1, shipments: [{ id: '42', status: 'PRINTED', printed: new Date().toISOString() }] });
    if (method === 'GET' && /^\/shipments\/[^/]+\/(pdfs|prints)$/.test(path)) return Response.json([{ id: '7', type: 'pdf', pdf: 'JVBERi0xLjQK' }]);
    if (/^\/stored-shipments$|^\/consolidated-shipments$|^\/meta\/lists\/partners$|^\/addresses\/agents$|^\/print\/printers$/.test(path) && method === 'GET') return Response.json([]);
    return Response.json({ id: '42', status: 'READY' });
  });
}

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(nshiftToolCatalog.map(entry => entry.name)).toEqual(nshiftGatewayTools.map(tool => tool.name));
    for (const entry of nshiftToolCatalog) {
      const { upstream, broad, movesMoney, requiresConfirmation, ...definition } = entry;
      expect(requiresConfirmation).toBe(movesMoney);
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(nshiftGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        // A read is a GET, or one of the POSTs that change nothing (a price, fresh copies of documents).
        const concrete = operation.path.replace(/\{\w+\}/g, '1');
        expect(operation.access === 'read' ? operation.method === 'GET' || READ_ONLY_POSTS.some(pattern => pattern.test(concrete)) : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      nshiftToolCatalog.map(entry => `nshift_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = nshiftToolCatalog.find(e => `nshift_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(nshiftToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(nshiftToolCatalog);
    expect(() => {
      (nshiftToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.NSHIFT_ENABLE_WRITES = 'true';
    for (const entry of nshiftToolCatalog) {
      // Each tool on its own: one sample's sending must not count as a repeat of another's.
      forgetChanges();
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      const fetchImpl = nshiftLike();
      const gw = createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await gw.callTool(entry.name, input!);
      expect(result.isError, texts(result).join(' ')).toBeUndefined();

      // A segment the input names must be the input's; one it does not (an id nShift answered) is any segment.
      const declared = entry.upstream.map(op => ({
        method: op.method,
        path: new RegExp(
          `^${op.path.replace(/\{(\w+)\}/g, (_, name: string) => {
            const row = Array.isArray(input!.items) ? (input!.items[0] as GatewayJsonObject) : {};
            const given = input![name] ?? row[name];
            return given === undefined ? '[^/]+' : encodeURIComponent(String(given));
          })}$`,
        ),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
        method: init?.method ?? 'GET',
        path: new URL(url).pathname.slice(new URL(BASE).pathname.length),
      }));
      expect(made.length, `${entry.name} made no request`).toBeGreaterThan(0);
      for (const request of made) {
        expect(
          declared.some(op => op.method === request.method && op.path.test(request.path)),
          `${entry.name} made ${request.method} ${request.path}`,
        ).toBe(true);
      }
    }
  });
});
