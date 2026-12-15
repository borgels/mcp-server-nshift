// nShift's batch tool through the gateway (src/batch.ts, src/tools/nshift-table.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nshiftToolCatalog, MAX_BATCH_ITEMS } from '../src/gateway.js';
import { BASE, gateway, texts } from './helpers.js';

const row = (order: string) => ({ senderQuickId: '1', serviceId: 'P19', receiverQuickId: order, orderNo: order, parcels: [{ weight: 1 }] });

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.NSHIFT_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('batch tools through the gateway', () => {
  it('exports the limit', () => {
    expect(MAX_BATCH_ITEMS).toBe(200);
  });

  it('publishes the batch in the catalog, with the fields a host may log per row', () => {
    const batch = nshiftToolCatalog.find(entry => entry.name === 'create_stored_shipments');
    expect(batch?.batch).toEqual({ itemsField: 'items', maxItems: 50, itemLogFields: ['serviceId', 'senderQuickId'] });
    expect(nshiftToolCatalog.find(entry => entry.name === 'create_receiver')?.batch).toBeUndefined();
    for (const entry of nshiftToolCatalog.filter(e => e.batch)) {
      for (const field of entry.batch!.itemLogFields) {
        const items = (entry.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown> } }>).items;
        expect(items?.items.properties, `${entry.name}.${field}`).toHaveProperty(field);
      }
    }
  });

  it('refuses a bad row before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_stored_shipments', { items: [row('A'), { ...row('B'), serviceId: 'P 19' }] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('items[1].serviceId');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a row without a receiver before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const { receiverQuickId: _none, ...noReceiver } = row('A');
    const result = await gw.callTool('create_stored_shipments', { items: [row('B'), noReceiver] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('give the receiver');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses duplicate rows before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_stored_shipments', { items: [row('A'), row('A')] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('the same shipment as row 1');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('creates each row on its own and answers per row', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/stored-shipments`]: { status: 201, body: { id: '41', status: 'READY', statuses: [] } } });
    const result = await gw.callTool('create_stored_shipments', { items: [row('A'), row('B'), row('C')] });
    expect(result.isError).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({ total: 3, ok: 3, failed: 0, unknown: 0 });
    expect(texts(result)[0]).toContain('All 3 rows were carried out.');
  });

  it('is an error, with the outcome per row, only when every row failed', async () => {
    const { gw } = gateway({ [`POST ${BASE}/stored-shipments`]: { status: 422, body: [{ field: 'Address_Zipcode', message: 'Not valid postal code', type: 'error' }] } });
    const result = await gw.callTool('create_stored_shipments', { items: [row('A'), row('B')] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 2, unknown: 0 });
    expect(texts(result)[0]).toContain('changed nothing');
  });

  it('is not an error when the system answered with a 5xx: the rows may have been carried out', async () => {
    const { gw } = gateway({ [`POST ${BASE}/stored-shipments`]: { status: 500, body: {} } });
    const result = await gw.callTool('create_stored_shipments', { items: [row('A')] });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 0, unknown: 1 });
    expect(texts(result)[0]).not.toContain('changed nothing');
  });
});
