import { fingerprint, requireRule, total } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Order } from "../intake/orders.js";
import type { Visit } from "../dispatch/calendar.js";
import { intersects } from "../domain/shared.js";
import { stockBalance } from "../dispatch/materials.js";
import type { Invoice } from "../settlement/invoice.js";
import { addonDigest } from "../addon/requests.js";
import type { AddonRequest } from "../addon/requests.js";

export interface Finding {
  code: string;
  subject: string;
  message: string;
}

function finding(out: Finding[], ok: unknown, code: string, subject: string, message: string): void {
  if (!ok) {
    out.push({ code, subject, message });
  }
}

function checkOrder(state: State, order: Order, out: Finding[]): void {
  const quote = order.acceptedQuote ? state.quotes[order.acceptedQuote] : undefined;
  const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
  const orderVisits = Object.values(state.calendar.visits).filter(item => item.orderId === order.id);
  if (order.acceptedQuote) {
    finding(out, quote?.accepted && quote.orderId === order.id,
      "ORDER_QUOTE", order.id, "工单确认报价缺失或属于另一工单");
  }
  for (const linkedId of order.visitIds ?? []) {
    const linked = state.calendar.visits[linkedId];
    finding(out, linked && linked.orderId === order.id,
      "ORDER_VISIT", order.id, "工单记录的预约缺失或属于另一工单");
  }
  if (order.liveVisit) {
    finding(out, visit && visit.orderId === order.id && visit.status !== "cancelled",
      "ORDER_VISIT", order.id, "工单当前预约缺失或已取消");
    const liveQuote = visit ? state.quotes[visit.quoteId] : undefined;
    const isBaseTerms = visit?.quoteId === quote?.id;
    const isAddonTerms = Boolean(liveQuote?.addonId
      && state.addons[liveQuote.addonId]?.orderId === order.id
      && ["accepted", "scheduled", "done"].includes(state.addons[liveQuote.addonId]!.status));
    finding(out, isBaseTerms || isAddonTerms,
      "ORDER_TERMS", order.id, "当前预约引用的报价与工单承诺不配套");
  }
  for (const invoiceId of order.invoiceIds ?? []) {
    finding(out, state.invoices[invoiceId]?.orderId === order.id,
      "ORDER_INVOICE", order.id, "工单阶段账单引用缺失或属于另一工单");
  }
  if (order.outcome === "completed") {
    finding(out, order.invoice && state.invoices[order.invoice]?.orderId === order.id
      && visit?.status === "finished", "COMPLETION", order.id, "完结工单缺少已完工预约或账单");
    finding(out, orderVisits.some(item => item.status === "finished"),
      "COMPLETION_VISIT", order.id, "完结工单没有任何已完工预约");
  }
  if (order.outcome === "cancelled") {
    finding(out, !order.liveVisit && !order.invoice, "CANCELLATION", order.id, "已取消工单仍有预约或账单");
  }
}

function checkAddon(state: State, addon: AddonRequest, out: Finding[]): void {
  const order = state.orders[addon.orderId];
  const baseQuote = state.quotes[addon.baseQuoteId];
  const addonQuote = state.quotes[addon.quoteId];
  const baseVisit = state.calendar.visits[addon.visitId];
  finding(out, addon.digest === addonDigest(addon),
    "ADDON_DIGEST", addon.id, "追加申请摘要与条款内容不一致");
  finding(out, order?.id === addon.orderId, "ADDON_ORDER", addon.id, "追加申请缺少所属工单");
  finding(out, Boolean(baseQuote?.accepted && baseQuote.orderId === addon.orderId
    && baseQuote.id === order?.acceptedQuote),
    "ADDON_BASE", addon.id, "追加申请的原报价不是工单已确认报价");
  finding(out, Boolean(baseVisit?.orderId === addon.orderId && baseVisit.quoteId === addon.baseQuoteId),
    "ADDON_VISIT", addon.id, "追加申请的原预约与原报价不配套");
  finding(out, Boolean(addonQuote && addonQuote.addonId === addon.id
    && addonQuote.parentQuoteId === addon.baseQuoteId && addonQuote.orderId === addon.orderId
    && addonQuote.digest === addon.quoteDigest && addonQuote.totalCents === addon.totalCents
    && addonQuote.durationMinutes === addon.durationMinutes),
    "ADDON_QUOTE", addon.id, "追加报价快照与申请载明的总价或工时不一致");
  for (const lineId of addon.blocks) {
    finding(out, Boolean(baseQuote?.lines.some(line => line.id === lineId)),
      "ADDON_BLOCK", addon.id, "冻结工序不属于原报价：" + lineId);
  }
  if (addon.status === "scheduled" || addon.status === "done") {
    const follow = addon.followVisitId ? state.calendar.visits[addon.followVisitId] : undefined;
    finding(out, Boolean(follow && follow.orderId === addon.orderId && follow.quoteId === addon.quoteId),
      "ADDON_FOLLOW_VISIT", addon.id, "追加另约访问缺失或引用错了追加报价");
    finding(out, addon.scheduled !== undefined, "ADDON_SCHEDULED", addon.id, "已另约追加缺少预约记录");
  } else if (addon.status === "withdrawn" && addon.followVisitId) {
    // 同意并另约后又取消：保留 followVisitId 作为审计链路，但访问必须已取消
    const follow = state.calendar.visits[addon.followVisitId];
    finding(out, follow?.status === "cancelled",
      "ADDON_WITHDRAWN_VISIT", addon.id, "撤回的追加其另约访问必须已取消");
  } else {
    finding(out, !addon.followVisitId, "ADDON_NO_VISIT", addon.id, "尚未另约的追加不应有关联访问");
  }
  if (addon.status === "done") {
    const follow = addon.followVisitId ? state.calendar.visits[addon.followVisitId] : undefined;
    const invoice = Object.values(state.invoices)
      .find(item => item.quoteId === addon.quoteId && item.visitId === addon.followVisitId);
    const latest = follow ? state.field.completion[follow.id]?.at(-1) : undefined;
    finding(out, Boolean(follow?.status === "finished" && latest?.accepted),
      "ADDON_DONE_WORK", addon.id, "已完成追加缺少完工预约或客户确认");
    finding(out, Boolean(invoice && invoice.phase === "addon" && invoice.completionDigest === latest?.digest),
      "ADDON_DONE_BILL", addon.id, "已完成追加缺少配套追加账单");
  }
  if (addon.status === "declined" || addon.status === "withdrawn") {
    const expectedKind = addon.status === "declined" ? "decline" : "withdraw";
    finding(out, addon.decision?.kind === expectedKind,
      "ADDON_DECISION", addon.id, "终结的追加缺少对应客户决定记录");
  }
}

function checkVisit(state: State, visit: Visit, out: Finding[]): void {
  const { id } = visit;
  const quote = state.quotes[visit.quoteId];
  const shift = state.calendar.shifts[visit.shift];
  const order = state.orders[visit.orderId];
  const hold = state.warehouse.holds[id];
  finding(out, order && quote?.orderId === order.id, "VISIT_SOURCE", id, "预约未关联到本工单的报价");
  finding(out, shift?.employee === visit.employee && visit.start >= shift.start && visit.end <= shift.end
    && shift.area === order?.location.area && shift.categories.includes(order.category),
    "VISIT_SHIFT", id, "预约超出了技师班次承诺");
  const wanted = visit.status === "finished" ? "consumed" : visit.status === "cancelled" ? "released" : "held";
  finding(out, hold?.state === wanted && hold.quoteId === visit.quoteId, "VISIT_STOCK", id, "预约与库存预留状态不同步");
  if (hold && quote) {
    const requested = quote.lines.filter(x => x.price.kind === "part");
    finding(out, hold.items.length === requested.length && hold.items.every(item =>
      requested.some(q => q.price.code === item.code && q.quantity === item.quantity)),
    "HOLD_TERMS", id, "库存预留未覆盖报价材料与数量");
  }
  const versions = state.field.completion[id] ?? [];
  for (const [index, version] of versions.entries()) {
    const { visitId, quoteId, lines, sent } = version;
    finding(out, version.digest === fingerprint({ visitId, quoteId, lines, sent }),
      "COMPLETION_DIGEST", id, "完工确认单摘要与历史明细不一致");
    finding(out, visitId === id && quoteId === visit.quoteId,
      "COMPLETION_SCOPE", id, "完工单引用错了报价或预约");
    if (index < versions.length - 1) {
      finding(out, !version.accepted && version.objections.length > 0,
        "COMPLETION_HISTORY", id, "上一份完工确认单未被提出异议就已被替换");
    }
    for (const line of lines) {
      finding(out, line.evidenceIds.every(key => state.evidence[key]?.visitId === id &&
        state.evidence[key]?.lineId === line.lineId), "COMPLETION_EVIDENCE", id, "完工明细引用了其他工作凭证");
    }
  }
  if (visit.status === "finished") {
    const latest = versions.at(-1);
    finding(out, latest?.accepted, "FINISHED_CONSENT", id, "完工预约没有客户确认记录");
    finding(out, hold && latest && hold.items.every(item =>
      latest.lines.find(line => line.lineId === item.code)?.quantity === item.used),
    "HOLD_ACTUAL", id, "扣减材料的数量与客户确认的施工数量不同");
  }
}

function checkOverlap(visits: Visit[], out: Finding[]): void {
  const byEmployee = new Map<string, Visit[]>();
  for (const visit of visits) {
    if (visit.status === "cancelled") {
      continue;
    }
    const rows = byEmployee.get(visit.employee) ?? [];
    rows.push(visit);
    byEmployee.set(visit.employee, rows);
  }
  for (const rows of byEmployee.values()) {
    rows.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    let prior: Visit | undefined;
    for (const next of rows) {
      if (prior) {
        finding(out, !intersects(prior.start, prior.end, next.start, next.end),
          "VISIT_OVERLAP", next.id, "技师预约与 " + prior.id + " 冲突");
      }
      if (!prior || next.end > prior.end) {
        prior = next;
      }
    }
  }
}

function checkWarehouse(state: State, out: Finding[]): void {
  const prefix = new Map<string, number>();
  const make = (area: string, code: string) => area + ":" + code;
  for (const movement of state.warehouse.movements) {
    const key = make(movement.area, movement.code);
    const after = (prefix.get(key) ?? 0) + movement.amount;
    finding(out, after === movement.after && after >= 0,
      "STOCK_MOVEMENT", movement.code, "库存流水的余额无法复算");
    prefix.set(key, after);
  }
  for (const row of Object.values(state.warehouse.counts)) {
    const current = stockBalance(state.warehouse, row.area, row.code);
    finding(out, current.onHand === prefix.get(make(row.area, row.code)),
      "STOCK_BALANCE", row.code, "库存当前余额与流水末项不同");
    finding(out, current.available >= 0, "STOCK_OVERSOLD", row.code, "有效预留超过实物库存");
  }
}

function checkInvoice(state: State, invoice: Invoice, seen: Set<string>, out: Finding[]): void {
  const { id, lines, credits, refunds, payments, originalCents } = invoice;
  const order = state.orders[invoice.orderId];
  const completionVisitId = invoice.visitId ?? order?.liveVisit;
  const versions = completionVisitId ? state.field.completion[completionVisitId] ?? [] : [];
  const completed = versions.find(x => x.digest === invoice.completionDigest);
  finding(out, completed?.accepted && completed.quoteId === invoice.quoteId,
    "BILL_SOURCE", id, "账单无法回溯到同一报价的已确认完工记录");
  finding(out, originalCents === total(lines.map(line => line.cents)), "BILL_TOTAL", id, "账单原始合计不符");
  for (const line of lines) {
    const quoteLine = state.quotes[invoice.quoteId]?.lines.find(x => x.id === line.id);
    const actual = completed?.lines.find(x => x.lineId === line.id);
    finding(out, quoteLine?.price.cents === line.centsPerUnit && actual?.quantity === line.units &&
      line.cents === line.centsPerUnit * line.units, "BILL_TERMS", id, "账单明细偏离确认单价或数量");
    finding(out, total(credits.filter(c => c.lineId === line.id).map(c => c.cents)) <= line.cents,
      "BILL_CREDIT", id, "项目冲减超过原始金额");
  }
  for (const credit of credits) {
    const resolution = state.claims[credit.disputeId];
    finding(out, resolution?.resolved && resolution.assessment?.cents === credit.cents &&
      resolution.invoiceId === id && resolution.lineId === credit.lineId,
    "CREDIT_CAUSE", id, "冲减未对应同一账单项目的已结案认定");
  }
  for (const item of [...payments, ...refunds]) {
    finding(out, !seen.has(item.id), "RECEIPT_DUPLICATE", id, "收退款凭单被多次使用");
    seen.add(item.id);
  }
  finding(out, total(refunds.map(x => x.cents)) <= total(payments.map(x => x.cents)),
    "REFUND_CASH", id, "累计实退超过实际收款");
}

export function reconcile(state: State): Finding[] {
  const findings: Finding[] = [];
  const orders = Object.values(state.orders);
  const visits = Object.values(state.calendar.visits);
  const receiptIds = new Set<string>();
  for (const order of orders) {
    checkOrder(state, order, findings);
  }
  for (const addon of Object.values(state.addons)) {
    checkAddon(state, addon, findings);
  }
  for (const visit of visits) {
    checkVisit(state, visit, findings);
  }
  checkOverlap(visits, findings);
  checkWarehouse(state, findings);
  for (const invoice of Object.values(state.invoices)) {
    checkInvoice(state, invoice, receiptIds, findings);
  }
  return findings;
}

export function enforceReconciled(state: State): void {
  const [first] = reconcile(state);
  requireRule(!first, "DATA_INTEGRITY", first ? first.subject + "：" + first.message : "", 500);
}
