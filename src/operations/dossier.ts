import { fingerprint, found, requireRule } from "../domain/shared.js";
import type { Actor } from "../domain/shared.js";
import { orderAt } from "../intake/orders.js";
import { acceptedQuote } from "../offer/quotes.js";
import { evidenceForVisit } from "../field/evidence.js";
import { claimsForOrder } from "../aftercare/claims.js";
import { addonsForOrder } from "../addon/requests.js";
import type { Ledger } from "../persistence/database.js";

export function finalDossier(ledger: Ledger, id: string, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  requireRule(
    actor.role === "desk" || actor.role === "reviewer" ||
      (actor.role === "customer" && actor.id === order.customer),
    "ROLE", "当前身份不能读取服务凭据包", 403,
  );
  requireRule(order.outcome === "completed" && order.invoice && order.liveVisit,
    "DOSSIER_OPEN", "完工并出账后才能生成服务凭据包");
  const primaryInvoice = found(state.invoices[order.id] ?? state.invoices[order.invoice], "完工账单");
  const primaryVisitId = primaryInvoice.visitId ?? order.liveVisit;
  const visit = found(state.calendar.visits[primaryVisitId], "完工预约");
  const quote = acceptedQuote(state.quotes, order);
  const confirmations = state.field.completion[visit.id] ?? [];
  const confirmed = found(confirmations.find(item => item.digest === primaryInvoice.completionDigest), "完工确认单");
  requireRule(confirmed.accepted, "DOSSIER_INCOMPLETE", "缺少客户完工确认");
  const addons = addonsForOrder(state.addons, order.id).map(addon => ({
    ...addon,
    quote: state.quotes[addon.quoteId] ?? undefined,
  }));
  const invoiceIds = order.invoiceIds?.length
    ? order.invoiceIds
    : Object.values(state.invoices).filter(invoice => invoice.orderId === order.id).map(invoice => invoice.id);
  const phases = invoiceIds.map(invoiceId => {
    const invoice = found(state.invoices[invoiceId], "阶段账单");
    const phaseVisit = found(state.calendar.visits[invoice.visitId], "阶段预约");
    const versions = state.field.completion[phaseVisit.id] ?? [];
    const completion = found(versions.find(item => item.digest === invoice.completionDigest), "阶段完工确认单");
    return {
      invoice: {
        id: invoice.id, phase: invoice.phase, quoteId: invoice.quoteId,
        billed: invoice.billed, lines: invoice.lines, originalCents: invoice.originalCents,
      },
      visit: {
        id: phaseVisit.id, scheduled: phaseVisit.scheduled, started: phaseVisit.started,
        finished: phaseVisit.finished, moves: phaseVisit.moves,
      },
      completion: {
        digest: completion.digest, accepted: completion.accepted, lines: completion.lines,
      },
      evidence: evidenceForVisit(state.evidence, phaseVisit.id),
    };
  });
  const termSections = {
    order: {
      id: order.id,
      asset: order.asset,
      category: order.category,
      issue: order.issue,
      opened: order.opened,
    },
    quote: {
      id: quote.id,
      sheet: quote.sheetId,
      version: quote.version,
      digest: quote.digest,
      accepted: quote.accepted,
      lines: quote.lines,
    },
    visit: {
      id: visit.id,
      scheduled: visit.scheduled,
      started: visit.started,
      finished: visit.finished,
      moves: visit.moves,
    },
    completion: {
      digest: confirmed.digest,
      accepted: confirmed.accepted,
      lines: confirmed.lines,
      oldConfirmations: confirmations.filter(item => item.digest !== confirmed.digest),
      evidence: evidenceForVisit(state.evidence, visit.id),
    },
    initialInvoice: {
      id: primaryInvoice.id,
      billed: primaryInvoice.billed,
      lines: primaryInvoice.lines,
      originalCents: primaryInvoice.originalCents,
    },
    addons,
    phases,
  };
  const allInvoices = Object.values(state.invoices).filter(invoice => invoice.orderId === order.id);
  return {
    revision,
    serviceDigest: fingerprint(termSections),
    ...termSections,
    aftercare: claimsForOrder(state.claims, order.id),
    settlement: {
      payments: allInvoices.flatMap(invoice => invoice.payments.map(payment => ({ ...payment, invoiceId: invoice.id }))),
      refunds: allInvoices.flatMap(invoice => invoice.refunds.map(refund => ({ ...refund, invoiceId: invoice.id }))),
      credits: allInvoices.flatMap(invoice => invoice.credits.map(credit => ({ ...credit, invoiceId: invoice.id }))),
    },
  };
}
