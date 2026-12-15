# mcp-server-nshift

A [Model Context Protocol](https://modelcontextprotocol.io) server for [nShift Delivery](https://nshift.com) (formerly Unifaun Online and Pacsoft Online), through its REST API. It lets Claude, or any other MCP-capable assistant, help a webshop, wholesaler or warehouse with its daily shipping: find an order and its parcels, see what is wrong with a shipment, compare freight prices, prepare and send shipments, returns, pickups and printing, through the company's own API key.

> This is an independent, unofficial project. It is not developed, endorsed or supported by nShift.

- **Read-only by default.** Changes run only when you turn them on.
- **Freight with guards.** Sending a shipment buys freight, so those tools are marked, the same one is not sent twice within 10 minutes, and no tool can name another account, payer or return address than the company's own.
- **Drafts first.** Stored shipments can be prepared in bulk and checked; nothing is bought until they are sent.
- **Built to be run for others.** The API key is kept out of errors, logs and the audit log; accounts and carrier credentials never leave the server; a host can embed the tools.

## What you can ask

The answers below are shortened. The shop, customers and numbers are made up.

**"Where is order 1042?"**
> Sent Monday with PostNord MyPack Collect, one parcel, 00370730253564880051. Its status is delivered. No stored shipments are waiting.

Uses `nshift_find_order`.

**"Which shipments are stuck as drafts, and why?"**
> 3 stored shipments are invalid: two have a postal code the carrier does not accept, one lacks the receiver's phone number for the pickup point notice.

Uses `nshift_list_stored_shipments`.

**"Prepare today's 18 orders as stored shipments to pickup points."**
> 18 stored shipments made; 17 are ready, 1 is missing a pickup point.

Uses `nshift_find_pickup_points` and `nshift_create_stored_shipments`.

**"What does a 12 kg parcel to Oslo cost with PostNord or Bring?"**
> PostNord 189.00, Bring 204.00 on your freight agreement. Nothing was booked.

Uses `nshift_get_shipping_prices`.

**"How many shipments did we send per carrier last month?"**
> 624 shipments: PostNord 306, GLS 215, DHL 76 and Bring 27. 19 returns, 3 cancelled.

Uses `nshift_get_shipping_overview`.

## Tools

| Area | What the assistant can do |
|---|---|
| Orders and shipments | Find an order with its shipments and drafts; search the shipment history; an overview per carrier and service; status events; labels as PDF files |
| Stored shipments | List and read them with their problems; create (also up to 50 at once), change and delete drafts that were never sent; send one to the carrier |
| Shipping | Prices (also compared across services), create shipments and returns, cancel a shipment the carrier has not had, book pickups, print through nShift Print |
| Addresses | Pickup points, zip code check, senders, and receivers in the address book |
| Consolidation | Consolidated shipments, waybills and manifests; add, remove and close |

Sending to a carrier buys freight; see [Money](docs/tools.md#money). Every tool, and what is not included, is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later and an API key from nShift Delivery: under *Maintenance > API keys*, make a key of type **Web Services (REST)**, optionally limited to a profile group. It has an id and a secret. Each part of the API is a function (license key) on the account; `nshift_check_connection` checks the main ones, and a tool that lacks one says so.

The server is not published on npm. Each release on GitHub carries the package as a tarball
(`mcp-server-nshift-X.Y.Z.tgz`); install that, or build from source:

```bash
# From a release (replace X.Y.Z with the release you want)
gh release download vX.Y.Z --repo borgels/mcp-server-nshift --pattern '*.tgz'
npm install --global ./mcp-server-nshift-X.Y.Z.tgz

# Or from source
git clone https://github.com/borgels/mcp-server-nshift.git
cd mcp-server-nshift
npm ci
npm run build
```

Claude Code, with the release installed (from source, use `node /path/to/mcp-server-nshift/dist/transports/stdio.js` as the command):

```bash
claude mcp add nshift \
  --env NSHIFT_API_KEY_ID=<key id> --env NSHIFT_API_KEY_SECRET=<key secret> \
  -- mcp-server-nshift
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "nshift": {
      "command": "mcp-server-nshift",
      "env": {
        "NSHIFT_API_KEY_ID": "<key id>",
        "NSHIFT_API_KEY_SECRET": "<key secret>"
      }
    }
  }
}
```

Add `NSHIFT_ENABLE_WRITES=true` to allow changes. A Docker image that serves HTTP is described in [docs/configuration.md](docs/configuration.md#docker-and-http).

## Configuration

All settings, the HTTP transport and Docker are in [docs/configuration.md](docs/configuration.md).

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP, with `createNshiftGateway({ apiKeyId, apiKeySecret })`. Credentials, policy, result format, files, batch changes and the tool catalog (`nshiftToolCatalog`, with `movesMoney` on the tools that can cost money) are described in [docs/embedding.md](docs/embedding.md). nShift Delivery's API cannot act for a user, so every call runs as the API key.

## Security model

- Every caller acts with the rights of one API key. Put per-user access control in a gateway in front of the server.
- The API key is sent only to nShift (`api.unifaun.com`), and is redacted from errors and the audit log.
- Answers from nShift are passed on and never stored; bank and giro accounts and carrier credentials are removed from them.
- Shipments contain names, addresses, phone numbers and e-mails, which reach the language model your client uses.

The full security model is in [docs/security.md](docs/security.md#security-model). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Threat model

What is and is not guaranteed about the API key: [docs/security.md](docs/security.md#threat-model).

## Similar servers and what we learned

- **nShift Track MCP** (nShift's own, announced October 2026) is read-only and covers nShift Track: one shipment and its events, carrier volumes and exception rates over up to 13 months, returns against outbound, and late parcels. Login is with an nShift Portal account; the announcement publishes no address or tool list. It cannot book, print, price or prepare shipments, which is the everyday work in nShift Delivery, so this server covers Delivery and leaves carrier tracking analytics to Track. Its questions led to `get_shipping_overview`, which counts up to 1,000 shipments over the six months the Delivery history keeps; for longer trends and exception rates, Track is the better tool.
- **Community servers:** none found for nShift Delivery, Unifaun or Pacsoft on GitHub, npm, PyPI, glama.ai or mcp.so (December 2026). Two non-MCP integrations and nShift's own documentation gave the rest: documents are kept for one hour (so labels are made again on demand), prices carry no currency, a booking that times out must not be retried blindly (hence the repeat guard, and `find_order` to look first), the feeds are paced by `minDelay`, and missing functions (license keys) are named in plain words by the connection check.

## Development

Commands, the conformance test and the project layout: [docs/development.md](docs/development.md). See also [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Releasing

How a version is tagged and its tarball attached to the GitHub release: [docs/development.md](docs/development.md#releasing).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
