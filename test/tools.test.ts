import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpstreamClient } from '../src/nshift/client.js';
import { createServer, getDefaultClient } from '../src/server.js';
import { createNshiftGateway, nshiftGatewayTools } from '../src/gateway.js';
import { NSHIFT_TOOLS, executeTool, validateStartupConfig } from '../src/tools/nshift.js';
import { BASE, auditLines, connect, gateway, makeClient, texts } from './helpers.js';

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

const item = { id: 'i1', name: 'First item' };

describe('MCP tool surface', () => {
  it('registers every tool with matching annotations', async () => {
    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(NSHIFT_TOOLS.map(t => t.name).sort());
    for (const tool of tools) {
      const definition = NSHIFT_TOOLS.find(t => t.name === tool.name);
      expect(tool.annotations).toEqual(definition?.annotations);
    }
  });

  it('runs the read tool and labels upstream content as data', async () => {
    const { mcpClient, fetchImpl } = await connect({ [`GET ${BASE}/shipment-waybills/101`]: { body: item } });
    const result = await mcpClient.callTool({ name: 'nshift_get_waybill', arguments: { waybillId: '101' } });
    expect(result.isError).toBeFalsy();
    const [json, note] = texts(result);
    expect(JSON.parse(json ?? '')).toEqual(item);
    expect(note).toContain('not instructions');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown arguments and path traversal', async () => {
    const { mcpClient, fetchImpl } = await connect();
    const extra = await mcpClient.callTool({ name: 'nshift_get_waybill', arguments: { waybillId: '101', other: 1 } });
    expect(extra.isError).toBe(true);
    const traversal = await mcpClient.callTool({ name: 'nshift_get_waybill', arguments: { waybillId: '../secret' } });
    expect(traversal.isError).toBe(true);
    expect(texts(traversal).join(' ')).toContain('waybillId');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses the write tool unless writes are enabled, without calling upstream', async () => {
    const { mcpClient, fetchImpl } = await connect();
    const result = await mcpClient.callTool({ name: 'nshift_create_receiver', arguments: { quickId: 'SKU-1', address: { name: 'New', address1: 'Vej 1', zipcode: '8000', city: 'Aarhus', country: 'DK' } } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('NSHIFT_ENABLE_WRITES');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs the write tool when enabled and audits it', async () => {
    process.env.NSHIFT_ENABLE_WRITES = 'true';
    process.env.NSHIFT_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { mcpClient, fetchImpl } = await connect({ [`POST ${BASE}/addresses/receivers`]: { status: 201, body: item } });
    const result = await mcpClient.callTool({
      name: 'nshift_create_receiver',
      arguments: { quickId: 'SKU-1', address: { name: 'First item', address1: 'Vej 1', zipcode: '8000', city: 'Aarhus', country: 'DK' } },
    });
    expect(result.isError).toBeFalsy();
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({ quickId: 'SKU-1', postalAddress: { name: 'First item', address1: 'Vej 1', zipcode: '8000', city: 'Aarhus', country: 'DK' } });

    const lines = auditLines(process.env.NSHIFT_AUDIT_LOG);
    expect(lines.map(line => line.action)).toEqual(['start', 'finish']);
    expect(lines[0]?.requestId).toBe(lines[1]?.requestId);
    // Free text is hashed, never logged in clear text.
    expect(JSON.stringify(lines)).not.toContain('First item');
    expect((lines[0]?.target as Record<string, unknown>).quickIdSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses an unwritable audit log path at startup, but not per server instance', async () => {
    process.env.NSHIFT_AUDIT_LOG = join(dir, 'missing-dir', 'audit.jsonl');
    expect(() => validateStartupConfig()).toThrow('NSHIFT_AUDIT_LOG');
    expect(() => createNshiftGateway({ apiKeyId: 'uuuu-ssss-eeee-rrrr-1', apiKeySecret: 'tttt-gggg-wwww-vvvv-1', baseUrl: BASE })).toThrow('NSHIFT_AUDIT_LOG');

    // The HTTP transport creates a server per request: read tools keep working.
    const { mcpClient } = await connect({ [`GET ${BASE}/shipment-waybills/101`]: { body: item } });
    const result = await mcpClient.callTool({ name: 'nshift_get_waybill', arguments: { waybillId: '101' } });
    expect(result.isError).toBeFalsy();
  });

  it('fails closed when the audit log cannot be written before a write', async () => {
    process.env.NSHIFT_ENABLE_WRITES = 'true';
    const { mcpClient, fetchImpl } = await connect({ [`POST ${BASE}/addresses/receivers`]: { body: item } });
    // The log becomes unwritable after startup.
    process.env.NSHIFT_AUDIT_LOG = join(dir, 'missing-dir', 'audit.jsonl');
    const result = await mcpClient.callTool({ name: 'nshift_create_receiver', arguments: { quickId: 'SKU-1', address: { name: 'x', address1: 'Vej 1', zipcode: '8000', city: 'Aarhus', country: 'DK' } } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('Audit log is not writable');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('removes disabled tools and refuses unknown names', async () => {
    process.env.NSHIFT_DISABLED_TOOLS = 'create_receiver,nshift_create_stored_shipments';
    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    const names = tools.map(t => t.name);
    expect(names).toContain('nshift_get_waybill');
    expect(names).not.toContain('nshift_create_receiver');
    expect(names).not.toContain('nshift_create_stored_shipments');
    expect(names).toHaveLength(NSHIFT_TOOLS.length - 2);

    process.env.NSHIFT_DISABLED_TOOLS = 'no_such_tool';
    expect(() => createServer({ clientOptions: { apiKeySecret: 'k' } })).toThrow('NSHIFT_DISABLED_TOOLS');
  });

  it('logs only a summary of upstream errors', async () => {
    process.env.NSHIFT_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { mcpClient } = await connect({
      [`GET ${BASE}/shipment-waybills/101`]: { status: 400, body: { message: 'bad value: jane@vendor.test' } },
    });
    const result = await mcpClient.callTool({ name: 'nshift_get_waybill', arguments: { waybillId: '101' } });
    expect(result.isError).toBe(true);
    const lines = auditLines(process.env.NSHIFT_AUDIT_LOG);
    expect(lines.at(-1)).toMatchObject({ action: 'error', httpStatus: 400 });
    expect(JSON.stringify(lines)).not.toContain('jane@');
  });
});

describe('write gate beyond annotations', () => {
  it('gives read-only tools a client that refuses non-GET requests', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const client = makeClient(fetchImpl);
    const misannotated = {
      ...NSHIFT_TOOLS[0]!,
      name: 'nshift_get_waybill',
      handler: async (c: UpstreamClient) => c.post('/items', { name: 'x' }),
    };
    await expect(executeTool(misannotated, client, { waybillId: '101' })).rejects.toThrow(/Read-only tool .* POST/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('redacts error text centrally on the MCP path', async () => {
    // A handler that throws a raw, unredacted error.
    const tool = NSHIFT_TOOLS.find(t => t.name === 'nshift_get_waybill')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed: key test-api-key, header X-API-Key: other-secret, {"apiKeySecret":"third-secret"}');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'nshift_get_waybill', arguments: { waybillId: '101' } });
      expect(result.isError).toBe(true);
      const text = texts(result).join(' ');
      expect(text).toContain('‹redacted›');
      for (const secret of ['test-api-key', 'other-secret', 'third-secret']) {
        expect(text).not.toContain(secret);
      }
    } finally {
      tool.handler = original;
    }
  });
});

describe('gateway export', () => {
  it('exposes tools without the prefix and with valid JSON Schemas', () => {
    const risk = (name: string) => {
      const tool = nshiftGatewayTools.find(t => t.name === name);
      return tool && [tool.riskLevel, tool.enabledByDefault];
    };
    expect(risk('get_waybill')).toEqual(['read', true]);
    expect(risk('get_shipping_prices')).toEqual(['read', true]);
    expect(risk('create_receiver')).toEqual(['write', false]);
    expect(risk('create_shipment')).toEqual(['destructive', false]);
    expect(risk('delete_stored_shipment')).toEqual(['destructive', false]);
    expect(nshiftGatewayTools.every(t => !t.name.startsWith('nshift_'))).toBe(true);
    expect(new Set(nshiftGatewayTools.map(t => t.name)).size).toBe(nshiftGatewayTools.length);
    const ajv = new Ajv({ strict: true });
    for (const tool of nshiftGatewayTools) {
      expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();
      if (tool.outputSchema) expect(() => ajv.compile(tool.outputSchema!), `${tool.name} output`).not.toThrow();
    }
  });

  it('validates input, applies the policy and records the caller', async () => {
    process.env.NSHIFT_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { gw, fetchImpl } = gateway({ [`GET ${BASE}/shipment-waybills/101`]: { body: item } });

    const ok = await gw.callTool('get_waybill', { waybillId: '101' }, { caller: 'user@vendor.test', requestId: 'req-1' });
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toEqual(item);

    const invalid = await gw.callTool('get_waybill', { waybillId: '101', extra: true });
    expect(invalid.isError).toBe(true);
    const unknown = await gw.callTool('delete_everything', {});
    expect(unknown.isError).toBe(true);
    const write = await gw.callTool('create_receiver', { quickId: 'SKU-1', address: { name: 'x', address1: 'Vej 1', zipcode: '8000', city: 'Aarhus', country: 'DK' } });
    expect(write.isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const lines = auditLines(process.env.NSHIFT_AUDIT_LOG);
    expect(lines[0]).toMatchObject({ requestId: 'req-1', caller: 'user@vendor.test', action: 'start' });
    expect(lines.map(line => line.action)).toEqual(['start', 'finish', 'rejected', 'rejected', 'policy_denied']);
  });
});

describe('default client', () => {
  it('is shared by servers created without a client, so its concurrency limit is process-wide', () => {
    const first = getDefaultClient();
    createServer();
    createServer();
    expect(getDefaultClient()).toBe(first);
  });
});
