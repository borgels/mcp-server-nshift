import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { NshiftClient, type NshiftClientOptions } from './nshift/client.js';
import { registerTools } from './tools/nshift.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: NshiftClient;
  clientOptions?: NshiftClientOptions;
}

let defaultClient: NshiftClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): NshiftClient {
  defaultClient ??= new NshiftClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'nshift',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new NshiftClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
