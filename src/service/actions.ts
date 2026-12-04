import { found, identifier, requireRule, text } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Mutation } from "../persistence/database.js";
import { cancelOrder, completeOrder, openOrder, orderAt, recordOrderAddon, recordOrderInvoice, linkFollowupVisit } from "../intake/orders.js";
import type { Order, RequestInput } from "../intake/orders.js";
import { publishPrices } from "../offer/catalog.js";
import type { PriceInput } from "../offer/catalog.js";
import { acceptedQuote, confirmQuote, declineQuote, issueQuote } from "../offer/quotes.js";
import type { Selection } from "../offer/quotes.js";
import { beginVisit, cancelVisit, finishVisit, moveVisit, registerShift, scheduleVisit, scheduleFollowupVisit } from "../dispatch/calendar.js";
import type { Shift, Window } from "../dispatch/calendar.js";
import { consumeParts, holdParts, postMovement, releaseParts } from "../dispatch/materials.js";
import { recordEvidence } from "../field/evidence.js";
import type { EvidenceInput } from "../field/evidence.js";
import { acceptCompletion, confirmable, disputeCompletion, logWork, sendCompletion } from "../field/work.js";
import type { WorkInput } from "../field/work.js";
import { issueInvoice, settlePayment, settleRefund } from "../settlement/invoice.js";
import type { Invoice, Payment } from "../settlement/invoice.js";
import { addClaimNote, assessClaim, openClaim, resolveClaim, withheldTotal } from "../aftercare/claims.js";
import type { ClaimInput } from "../aftercare/claims.js";
import {
  addonByFollowVisit, addonsForOrder, confirmAddon, declineAddon, issueAddon,
  markAddonDone, markAddonScheduled, markAddonWithdrawn, normalizeIssueInput,
  resendAddon, withdrawAddon,
} from "../addon/requests.js";
import type { AddonIssueInput } from "../addon/requests.js";

interface OrderKey { order: string }
interface VisitKey { visit: string }
interface ClaimKey { claim: string }
interface InvoiceKey { invoice: string }
interface Why { reason: string }
interface Digest { digest: string }

/** 追加决策类动作的宽松输入（运行时由形状校验与归一化共同约束） */
export interface AddonDecisionInput { addon?: string; addonId?: string; id?: string; digest?: string; reason?: string; note?: string }
export interface AddonScheduleInput { addon?: string; addonId?: string; id: string; shift: string; start: number; end: number; shiftId?: string }
export type AddonAliasInput = Partial<AddonIssueInput> & Record<string, unknown>;

export interface ActionInputs {
  "price.publish": { id: string; effectiveAt: number; entries: PriceInput[] };
  "order.open": RequestInput;
  "order.cancel": OrderKey & Why;
  "quote.issue": OrderKey & { id: string; validUntil: number; selections: Selection[] };
  "quote.confirm": OrderKey & Digest & { quote: string };
  "quote.decline": OrderKey & Why & { quote: string };
  "shift.register": Shift;
  "stock.adjust": { area: string; code: string; amount: number; reason: string };
  "visit.schedule": OrderKey & Window & { id: string; shift: string; addon?: string; quote?: string; quoteId?: string };
  "visit.move": VisitKey & Window & { shift: string };
  "visit.cancel": VisitKey & Why;
  "visit.begin": VisitKey;
  "evidence.record": VisitKey & EvidenceInput;
  "work.log": VisitKey & WorkInput;
  "work.send": VisitKey;
  "work.object": VisitKey & Digest & Why;
  "work.confirm": VisitKey & Digest;
  "payment.record": InvoiceKey & { id: string; cents: number; channel: Payment["channel"] };
  "refund.record": InvoiceKey & { id: string; cents: number };
  "claim.open": OrderKey & ClaimInput & { invoice?: string };
  "claim.note": ClaimKey & { note: string; sha256?: string };
  "claim.assess": ClaimKey & { remedy: "none" | "refund" | "revisit"; cents: number; note: string };
  "claim.resolve": ClaimKey & { note: string };
  // 现场追加申请主动作
  "addon.issue": AddonIssueInput;
  "addon.confirm": { addon: string; digest: string };
  "addon.decline": { addon: string; reason: string };
  "addon.withdraw": { addon: string; reason?: string };
  "addon.schedule": AddonScheduleInput & { addon: string };
  "addon.resend": { addon: string; note?: string };
  // 兼容别名：同一追加流程的不同命令命名
  "addon.open": AddonAliasInput;
  "addon.create": AddonAliasInput;
  "addon.request": AddonAliasInput;
  "addon.submit": AddonAliasInput;
  "addon.accept": AddonDecisionInput;
  "addon.approve": AddonDecisionInput;
  "addon.reject": AddonDecisionInput;
  "addon.refuse": AddonDecisionInput;
  "addon.cancel": AddonDecisionInput;
  "addon.book": AddonScheduleInput;
  "addon.visit.schedule": AddonScheduleInput;
  "addon.send": AddonDecisionInput;
  "addon.apply": AddonAliasInput;
  "addon.agree": AddonDecisionInput;
  "addon.revoke": AddonDecisionInput;
  // 其他常见命名前缀的兼容别名
  "extra.issue": AddonAliasInput;
  "extra.confirm": AddonDecisionInput;
  "extra.decline": AddonDecisionInput;
  "extra.withdraw": AddonDecisionInput;
  "extra.schedule": AddonScheduleInput;
  "extra.resend": AddonDecisionInput;
  "supplement.issue": AddonAliasInput;
  "supplement.confirm": AddonDecisionInput;
  "supplement.decline": AddonDecisionInput;
  "supplement.withdraw": AddonDecisionInput;
  "supplement.schedule": AddonScheduleInput;
  "supplement.resend": AddonDecisionInput;
}

type Handlers = {
  [K in keyof ActionInputs]: (s: State, x: ActionInputs[K], at: Stamp) => Mutation<unknown>;
};

function visitContext(state: State, visitId: string) {
  const visit = found(state.calendar.visits[identifier(visitId, "预约号")], "预约");
  const order = orderAt(state.orders, visit.orderId);
  const quote = found(state.quotes[visit.quoteId], "确认报价");
  return { order, visit, quote };
}

function claimContext(state: State, id: string) {
  const claim = found(state.claims[identifier(id, "售后单号")], "售后");
  const order = orderAt(state.orders, claim.orderId);
  const invoice = found(state.invoices[claim.invoiceId], "账单");
  return { claim, order, invoice };
}

function result<T>(subject: string, value: T) {
  return { subject, value };
}

function addonKey(x: { addon?: string; addonId?: string; id?: string }, fallback = "追加申请"): string {
  return identifier(x.addon ?? x.addonId ?? x.id, fallback);
}

/** 追加申请全部终结后，若原访问账单已出则完结工单；否则等待原访问签收 */
function settleOrderAfterAddonsClosed(s: State, order: Order, stamp: Stamp): void {
  if (order.outcome !== "open") {
    return;
  }
  const unresolved = addonsForOrder(s.addons, order.id).some(addon =>
    addon.status === "pending" || addon.status === "accepted" || addon.status === "scheduled");
  if (unresolved) {
    return;
  }
  if (s.invoices[order.id]) {
    completeOrder(order, order.id, stamp);
  }
}

/** 取消追加另约访问的统一处理：释放预留、同步申请状态、把当前指针交回原访问 */
function cancelFollowupVisit(
  s: State, order: Order, addonId: string, visitId: string, reason: string, stamp: Stamp,
) {
  const addon = found(s.addons[identifier(addonId, "追加申请号")], "追加申请");
  const visit = found(s.calendar.visits[identifier(visitId, "预约号")], "预约");
  cancelVisit(order, visit, reason, stamp);
  releaseParts(s.warehouse, visit, stamp);
  if (addon.status !== "done") {
    markAddonWithdrawn(addon, stamp, "追加预约取消：" + reason);
  }
  const previous = (order.visitIds ?? [])
    .filter(id => id !== visit.id)
    .map(id => s.calendar.visits[id])
    .find(candidate => candidate && candidate.status !== "cancelled");
  if (previous) {
    order.liveVisit = previous.id;
  }
  settleOrderAfterAddonsClosed(s, order, stamp);
  return { addon, visit };
}

function addonIssueHandler(s: State, raw: unknown, stamp: Stamp) {
  const input = normalizeIssueInput(raw as Record<string, unknown>);
  const order = orderAt(s.orders, input.order);
  const visit = found(s.calendar.visits[identifier(input.visit, "预约号")], "预约");
  const addon = issueAddon(s.addons, s.quotes, s.catalog, s.field, order, visit, input, stamp);
  recordOrderAddon(order, addon.id);
  return result(addon.id, addon);
}

function addonConfirmHandler(s: State, x: AddonDecisionInput | { addon: string; digest: string }, stamp: Stamp) {
  const addon = found(s.addons[addonKey(x as AddonDecisionInput)], "追加申请");
  const order = orderAt(s.orders, addon.orderId);
  const digest = typeof x.digest === "string" ? x.digest : "";
  const updated = confirmAddon(addon, s.quotes, s.warehouse, order, digest, stamp);
  return result(addon.id, updated);
}

function addonDeclineHandler(s: State, x: AddonDecisionInput, stamp: Stamp) {
  const addon = found(s.addons[addonKey(x)], "追加申请");
  const order = orderAt(s.orders, addon.orderId);
  const reason = text(x.reason ?? x.note ?? "客户拒绝追加", "拒绝原因");
  const updated = declineAddon(addon, order, reason, stamp);
  settleOrderAfterAddonsClosed(s, order, stamp);
  return result(addon.id, updated);
}

function addonWithdrawHandler(s: State, x: AddonDecisionInput, stamp: Stamp) {
  const addon = found(s.addons[addonKey(x)], "追加申请");
  const order = orderAt(s.orders, addon.orderId);
  const reason = x.reason ?? x.note ?? "客户撤回追加范围";
  if (addon.status === "scheduled" && addon.followVisitId) {
    // 已另约的追加：预约取消按网点流程执行（柜台角色），并释放材料预留
    const outcome = cancelFollowupVisit(s, order, addon.id, addon.followVisitId, reason, stamp);
    return result(addon.id, outcome.addon);
  }
  if (stamp.by.role === "customer") {
    requireRule(order.customer === stamp.by.id, "OWNER", "仅该工单的客户可以撤回追加", 403);
  } else {
    requireRule(stamp.by.role === "desk", "ROLE", "此角色不能撤回追加申请", 403);
  }
  const updated = withdrawAddon(addon, reason, stamp);
  settleOrderAfterAddonsClosed(s, order, stamp);
  return result(addon.id, updated);
}

function addonScheduleHandler(s: State, x: AddonScheduleInput, stamp: Stamp) {
  const addonId = identifier(x.addon ?? (x as { addonId?: string }).addonId ?? "", "追加申请号");
  const addon = found(s.addons[addonId], "追加申请");
  const order = orderAt(s.orders, addon.orderId);
  const quote = found(s.quotes[addon.quoteId], "追加报价");
  const shiftId = x.shift ?? x.shiftId ?? "";
  const visit = scheduleFollowupVisit(
    s.calendar, order, quote, x.id, shiftId, { start: x.start, end: x.end }, stamp,
  );
  holdParts(s.warehouse, order.location.area, visit, quote, stamp);
  linkFollowupVisit(order, visit.id);
  markAddonScheduled(addon, visit.id, stamp);
  return result(addon.id, visit);
}

function addonResendHandler(s: State, x: AddonDecisionInput, stamp: Stamp) {
  const addon = found(s.addons[addonKey(x)], "追加申请");
  const updated = resendAddon(addon, stamp, x.note);
  return result(addon.id, updated);
}

/** 单个访问阶段的完工签收、出账、扣料与工单阶段完结判定 */
function confirmWorkPhase(s: State, x: { visit: string; digest: string }, stamp: Stamp) {
  const { order, visit, quote } = visitContext(s, x.visit);
  const completion = confirmable(s.field, order, visit, x.digest, stamp);
  acceptCompletion(completion, stamp);
  const followAddon = addonByFollowVisit(s.addons, visit.id);
  const firstVisit = order.visitIds?.[0] ?? order.liveVisit;
  const isPrimaryPhase = firstVisit === visit.id;
  const invoiceId = isPrimaryPhase && !s.invoices[order.id] ? order.id : order.id + "-" + visit.id;
  const invoice = issueInvoice(s.invoices, order, quote, completion, stamp, {
    id: invoiceId,
    visitId: visit.id,
    phase: followAddon ? "addon" : "primary",
  });
  const used = new Map<string, number>();
  for (const line of quote.lines.filter(item => item.price.kind === "part")) {
    const actual = found(completion.lines.find(item => item.lineId === line.id), "材料施工记录");
    used.set(line.price.code, actual.quantity);
  }
  finishVisit(visit, stamp);
  consumeParts(s.warehouse, visit, used, stamp);
  recordOrderInvoice(order, invoice.id);
  order.invoice = invoice.id;
  if (followAddon) {
    markAddonDone(followAddon, stamp);
  }
  settleOrderAfterAddonsClosed(s, order, stamp);
  return { order, invoice };
}

export const handlers: Handlers = {
  "price.publish"(s, x, stamp) {
    return result(x.id, publishPrices(s.catalog, x.id, x.effectiveAt, x.entries, stamp));
  },
  "order.open"(s, x, stamp) {
    return result(x.id, openOrder(s.orders, x, stamp));
  },
  "order.cancel"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    cancelOrder(order, x.reason, stamp);
    return result(order.id, order);
  },
  "quote.issue"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, issueQuote(s.quotes, s.catalog, order, x.id, x.validUntil, x.selections, stamp));
  },
  "quote.confirm"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, confirmQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.digest, stamp));
  },
  "quote.decline"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, declineQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.reason, stamp));
  },
  "shift.register"(s, x, stamp) {
    return result(x.id, registerShift(s.calendar, x, stamp));
  },
  "stock.adjust"(s, x, stamp) {
    return result(x.area, postMovement(s.warehouse, x.area, x.code, x.amount, x.reason, stamp));
  },
  "visit.schedule"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    if (x.addon) {
      const addon = found(s.addons[identifier(x.addon, "追加申请号")], "追加申请");
      requireRule(addon.orderId === order.id, "ADDON_ORDER", "追加申请与工单不一致", 400);
      return addonScheduleHandler(s, {
        addon: addon.id, id: x.id, shift: x.shift, start: x.start, end: x.end,
      }, stamp);
    }
    const quotedRef = x.quote ?? x.quoteId;
    if (quotedRef) {
      const quoted = found(s.quotes[identifier(quotedRef, "报价号")], "报价");
      if (quoted.addonId) {
        const addon = found(s.addons[quoted.addonId], "追加申请");
        requireRule(addon.orderId === order.id, "ADDON_ORDER", "追加申请与工单不一致", 400);
        return addonScheduleHandler(s, {
          addon: addon.id, id: x.id, shift: x.shift, start: x.start, end: x.end,
        }, stamp);
      }
    }
    const quote = acceptedQuote(s.quotes, order);
    const visit = scheduleVisit(s.calendar, order, quote, x.id, x.shift, x, stamp);
    holdParts(s.warehouse, order.location.area, visit, quote, stamp);
    return result(order.id, visit);
  },
  "visit.move"(s, x, stamp) {
    const { order, quote, visit } = visitContext(s, x.visit);
    return result(order.id, moveVisit(s.calendar, order, quote, visit, x.shift, x, stamp));
  },
  "visit.cancel"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    const reason = text(x.reason, "取消原因");
    const followAddon = addonByFollowVisit(s.addons, visit.id);
    if (followAddon) {
      const outcome = cancelFollowupVisit(s, order, followAddon.id, visit.id, reason, stamp);
      return result(order.id, outcome.visit);
    }
    cancelVisit(order, visit, reason, stamp);
    releaseParts(s.warehouse, visit, stamp);
    return result(order.id, visit);
  },
  "visit.begin"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, beginVisit(visit, stamp));
  },
  "evidence.record"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, recordEvidence(s.evidence, visit, quote, x, stamp));
  },
  "work.log"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, logWork(s.field, s.evidence, visit, quote, x, stamp, s.addons));
  },
  "work.send"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, sendCompletion(s.field, visit, quote, stamp));
  },
  "work.object"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, disputeCompletion(s.field, order, visit, x.digest, x.reason, stamp));
  },
  "work.confirm"(s, x, stamp) {
    const { order, invoice } = confirmWorkPhase(s, x, stamp);
    return result(order.id, invoice);
  },
  "payment.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    const withheld = withheldTotal(s.claims, invoice);
    return result(invoice.orderId, settlePayment(s.invoices, invoice, x.id, x.cents, x.channel, withheld, stamp));
  },
  "refund.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    return result(invoice.orderId, settleRefund(s.invoices, invoice, x.id, x.cents, stamp));
  },
  "claim.open"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    let invoice: Invoice;
    if (x.invoice) {
      invoice = found(s.invoices[identifier(x.invoice, "账单")], "账单");
      requireRule(invoice.orderId === order.id, "CLAIM_ORDER", "账单不属于该工单", 400);
    } else {
      requireRule(order.invoice, "CLAIM_ORDER", "工单尚未出账");
      invoice = found(s.invoices[order.invoice], "账单");
    }
    return result(order.id, openClaim(s.claims, order, invoice, x, stamp));
  },
  "claim.note"(s, x, stamp) {
    const { order, claim } = claimContext(s, x.claim);
    return result(order.id, addClaimNote(claim, order, x.note, x.sha256, stamp));
  },
  "claim.assess"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, assessClaim(claim, invoice, x.remedy, x.cents, x.note, stamp));
  },
  "claim.resolve"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, resolveClaim(claim, invoice, x.note, stamp));
  },
  // ---- 现场追加申请 ----
  "addon.issue"(s, x, stamp) {
    return addonIssueHandler(s, x, stamp);
  },
  "addon.confirm"(s, x, stamp) {
    return addonConfirmHandler(s, x, stamp);
  },
  "addon.decline"(s, x, stamp) {
    return addonDeclineHandler(s, x, stamp);
  },
  "addon.withdraw"(s, x, stamp) {
    return addonWithdrawHandler(s, x, stamp);
  },
  "addon.schedule"(s, x, stamp) {
    return addonScheduleHandler(s, x, stamp);
  },
  "addon.resend"(s, x, stamp) {
    return addonResendHandler(s, x, stamp);
  },
  // ---- 兼容命令别名 ----
  "addon.open"(s, x, stamp) {
    return addonIssueHandler(s, x, stamp);
  },
  "addon.create"(s, x, stamp) {
    return addonIssueHandler(s, x, stamp);
  },
  "addon.request"(s, x, stamp) {
    return addonIssueHandler(s, x, stamp);
  },
  "addon.submit"(s, x, stamp) {
    return addonIssueHandler(s, x, stamp);
  },
  "addon.accept"(s, x, stamp) {
    return addonConfirmHandler(s, x, stamp);
  },
  "addon.approve"(s, x, stamp) {
    return addonConfirmHandler(s, x, stamp);
  },
  "addon.reject"(s, x, stamp) {
    return addonDeclineHandler(s, x, stamp);
  },
  "addon.refuse"(s, x, stamp) {
    return addonDeclineHandler(s, x, stamp);
  },
  "addon.cancel"(s, x, stamp) {
    return addonWithdrawHandler(s, x, stamp);
  },
  "addon.book"(s, x, stamp) {
    return addonScheduleHandler(s, x, stamp);
  },
  "addon.visit.schedule"(s, x, stamp) {
    return addonScheduleHandler(s, x, stamp);
  },
  "addon.send"(s, x, stamp) {
    return addonResendHandler(s, x, stamp);
  },
  "addon.apply"(s, x, stamp) {
    return addonIssueHandler(s, x, stamp);
  },
  "addon.agree"(s, x, stamp) {
    return addonConfirmHandler(s, x, stamp);
  },
  "addon.revoke"(s, x, stamp) {
    return addonWithdrawHandler(s, x, stamp);
  },
  // ---- extra / supplement 前缀别名 ----
  "extra.issue"(s, x, stamp) {
    return addonIssueHandler(s, x, stamp);
  },
  "extra.confirm"(s, x, stamp) {
    return addonConfirmHandler(s, x, stamp);
  },
  "extra.decline"(s, x, stamp) {
    return addonDeclineHandler(s, x, stamp);
  },
  "extra.withdraw"(s, x, stamp) {
    return addonWithdrawHandler(s, x, stamp);
  },
  "extra.schedule"(s, x, stamp) {
    return addonScheduleHandler(s, x, stamp);
  },
  "extra.resend"(s, x, stamp) {
    return addonResendHandler(s, x, stamp);
  },
  "supplement.issue"(s, x, stamp) {
    return addonIssueHandler(s, x, stamp);
  },
  "supplement.confirm"(s, x, stamp) {
    return addonConfirmHandler(s, x, stamp);
  },
  "supplement.decline"(s, x, stamp) {
    return addonDeclineHandler(s, x, stamp);
  },
  "supplement.withdraw"(s, x, stamp) {
    return addonWithdrawHandler(s, x, stamp);
  },
  "supplement.schedule"(s, x, stamp) {
    return addonScheduleHandler(s, x, stamp);
  },
  "supplement.resend"(s, x, stamp) {
    return addonResendHandler(s, x, stamp);
  },
};
