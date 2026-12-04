import type { Catalog } from "../offer/catalog.js";
import type { QuoteBook } from "../offer/quotes.js";
import type { OrderBook } from "../intake/orders.js";
import type { Calendar } from "../dispatch/calendar.js";
import type { Warehouse } from "../dispatch/materials.js";
import type { EvidenceBook } from "../field/evidence.js";
import type { FieldBook } from "../field/work.js";
import type { InvoiceBook } from "../settlement/invoice.js";
import type { ClaimBook } from "../aftercare/claims.js";
import type { AddonBook } from "../addon/requests.js";

export interface State {
  catalog: Catalog;
  orders: OrderBook;
  quotes: QuoteBook;
  addons: AddonBook;
  calendar: Calendar;
  warehouse: Warehouse;
  evidence: EvidenceBook;
  field: FieldBook;
  invoices: InvoiceBook;
  claims: ClaimBook;
}

export function emptyState(): State {
  return {
    catalog: {},
    orders: {},
    quotes: {},
    addons: {},
    calendar: { shifts: {}, visits: {} },
    warehouse: { counts: {}, holds: {}, movements: [] },
    evidence: {},
    field: { actual: {}, completion: {} },
    invoices: {},
    claims: {},
  };
}
