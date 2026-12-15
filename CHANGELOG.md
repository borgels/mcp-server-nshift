# Changelog

## 0.1.0

First version, for nShift Delivery's REST API (`rs-extapi/v1`), built from the
server template.

- 40 tools for the everyday work with shipments: finding an order, the
  shipment history and an overview per carrier, stored shipments (drafts)
  with their problems and batch creation, prices, shipments and returns,
  cancelling, labels as PDF files, printing through nShift Print, pickup
  points, the address book, consolidated shipments, waybills, manifests and
  pickup bookings.
- The changes that buy freight (`create_shipment`, `create_return_shipment`,
  `send_stored_shipment`, `add_to_consolidated_shipment`,
  `close_consolidated_shipment`, `book_pickup`) are
  `movesMoney`, refuse the same change within 10 minutes unless
  `allowDuplicate`, and take no account, payer or return address other than
  the company's own sender.
- Accounts, IBANs and carrier credentials are removed from every answer.
- `cancel_shipment` cancels only a printed shipment printed or shipped within
  the last 48 hours, read right before.
- `check_connection` names the functions (license keys) the account lacks.
