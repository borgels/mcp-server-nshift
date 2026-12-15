# Tools

Every tool is named `nshift_<name>` on the MCP server and `<name>` in the gateway. Read tools work without
`NSHIFT_ENABLE_WRITES`; the others need it.

## Reading

| Tool | What it answers |
|---|---|
| `check_connection` | Whether the API key works and which nShift functions (license keys) the account has, with the reason and what to do when something is missing. |
| `find_order` | Everything on one order from an order number, reference, shipment number or parcel number: printed shipments (status, tracking numbers) and stored shipments not sent yet, with what is wrong with them. |
| `search_shipments` | Printed shipments (six months back), 50 per page: by order number, reference, shipment number, shipment id or parcel number, by status and period. |
| `get_shipment` | One printed shipment. |
| `list_recent_shipments` | The feed of newly printed shipments (`fetchId`). |
| `get_shipping_overview` | Shipments in a period per service and carrier (shipments, parcels, returns, cancelled, delivered) and per status, up to 1,000 shipments. |
| `list_alerts` | Status events from the carriers (`fetchId`). |
| `get_shipment_labels` | A shipment's documents as PDF files (fresh copies after the first hour). |
| `list_stored_shipments`, `get_stored_shipment` | Stored shipments (drafts) and their problems. |
| `get_shipping_prices` | The price of a shipment, for one service or compared across up to five. Nothing is booked. |
| `get_price_history` | What printed shipments cost (`fetchId`). |
| `find_pickup_points`, `lookup_zipcode` | Parcel shops and lockers near an address; whether a zip code is valid. |
| `list_senders`, `list_receivers`, `get_receiver` | The address book, without accounts. |
| `list_carriers` | Carriers, services and their addons. |
| `list_consolidated_shipments`, `list_waybills`, `get_waybill`, `list_manifests` | Consolidated shipments, waybills and manifests. |
| `list_printers`, `list_print_jobs`, `get_pickup_booking` | nShift Print and pickup bookings. |

## Changing

| Tool | What it does | Can cost money |
|---|---|---|
| `create_stored_shipment`, `create_stored_shipments` (batch, up to 50) | Save shipments without sending them. | no |
| `update_stored_shipment` | Change the fields given on a stored shipment. | no |
| `delete_stored_shipment` | Delete a stored shipment; checked right before that it is still one (never sent). | no |
| `send_stored_shipment` | Send a stored shipment to the carrier. | **yes** |
| `create_shipment` | Create a shipment and send it to the carrier. | **yes** |
| `create_return_shipment` | A return from the customer back to the company's own sender. | **yes** |
| `cancel_shipment` | Cancel a printed shipment the carrier has not had: status printed, printed or shipped within 48 hours; read right before. | no |
| `print_shipment` | Send a shipment's documents to a printer through nShift Print. | no |
| `create_receiver`, `update_receiver` | The address book, without accounts. | no |
| `add_to_consolidated_shipment` | Gather parcels to one receiver before they go. When the service cannot be consolidated, nShift sends an ordinary shipment instead. | **yes** |
| `remove_from_consolidated_shipment` | Take a parcel group (`partOrderNo`) out before it goes. | no |
| `close_consolidated_shipment` | Close it and send it to the carrier (EDI). | **yes** |
| `book_pickup` | Book a carrier pickup of printed shipments. | **yes** (a fee at some carriers) |

## Money

nShift holds no balance: sending a shipment buys freight on the company's own freight agreement with the carrier, and
counts as a transaction in nShift. The tools marked above are `movesMoney: true` in the gateway catalog. For them:

- **No one else gets paid, and no one else pays.** No input has a field for an account, a bank, an IBAN, a carrier
  customer number, a freight payer or a return address other than the company's own sender. Before a shipment with
  addons is sent, the service's addons are read from nShift: an addon it does not have is refused, and so is one that
  takes an account, a bank or a carrier customer number (cash on delivery to an account, say); such an addon is added
  in nShift Delivery. Inputs are strict, so such a field is refused before anything is sent.
  `list_carriers` does not show these addon values either.
- **No repeats by accident.** The same change within 10 minutes is refused unless the call says `allowDuplicate: true`;
  an account makes at most 50 such changes per 10 minutes through one process (`nshiftMoneyGuards`).
- **Drafts buy nothing.** A role can work with stored shipments only and leave sending to someone else, here or in nShift Delivery.

## Not included

On purpose, because they are settings or administration and stay in nShift Delivery: API keys, onboarding,
applications and terms, importing pickup points (`/agents`), serial numbers, delivery checkout configurations,
changing or deleting senders, and the delivery checkout widget. Creating and closing waybills (UPS WorldEase,
PostNord Denmark), customs declarations, parcel dimensions and volume, labels and printing for consolidated
shipments, printing manifests, deleting an open consolidated shipment and sending stored shipments in batch are not
in this version.

## Units and feeds

- Weight is in kg, as nShift's examples show. Length, width, height and volume are left out until their units are
  confirmed against a test account.
- `list_recent_shipments`, `list_alerts` and `get_price_history` are nShift's feeds: give the `fetchId` of the last
  answer to get what came after; `-1` (the default) starts from the current place, so the first call usually gives
  nothing but a `fetchId`: they answer "what is new since", not questions about the past. nShift asks for at most one call
  per few minutes (`minDelayMs`). The server keeps no cursor of its own.
- The shipment history goes six months back.
