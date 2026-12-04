import { fingerprint, found, identifier, requireRule, role, text } from "../domain/shared.js";
import type { Actor, Stamp } from "../domain/shared.js";
import type { Catalog } from "../offer/catalog.js";
import { issueAddonQuote } from "../offer/quotes.js";
import type { Quote, QuoteBook, Selection } from "../offer/quotes.js";
import type { Order } from "../intake/orders.js";
import { authorizeCustomer } from "../intake/orders.js";
import { assigned } from "../dispatch/calendar.js";
import type { Visit } from "../dispatch/calendar.js";
import { stockBalance } from "../dispatch/materials.js";
import type { Warehouse } from "../dispatch/materials.js";
import type { FieldBook } from "../field/work.js";

export type AddonStatus =
  | "pending"   // 已发出，等待客户答复
  | "accepted"  // 客户已同意，尚未另约追加上门
  | "declined"  // 客户拒绝
  | "withdrawn" // 客户或柜台在追加范围开始前撤回
  | "scheduled" // 已另约追加访问
  | "done";     // 追加访问已完工签收并出账

export interface AddonDecision {
  kind: "confirm" | "decline" | "withdraw";
  stamp: Stamp;
  digest?: string;
  reason?: string;
}

export interface AddonResend {
  stamp: Stamp;
  by: Actor;
  note?: string;
}

export interface AddonRequest {
  id: string;
  orderId: string;
  /** 现场发现追加时所在的原访问 */
  visitId: string;
  /** 原已确认报价：原访问已做工作的承诺依据，永不被追加条款改写 */
  baseQuoteId: string;
  /** 追加报价（独立条款快照）编号，与申请同 id */
  quoteId: string;
  quoteDigest: string;
  /** 原报价中以本追加为前置、尚未开始的工序明细号 */
  blocks: string[];
  reason: string;
  totalCents: number;
  durationMinutes: number;
  validUntil: number;
  status: AddonStatus;
  opened: Stamp;
  decision?: AddonDecision;
  followVisitId?: string;
  scheduled?: Stamp;
  completed?: Stamp;
  resends: AddonResend[];
  digest: string;
}

export type AddonBook = Record<string, AddonRequest>;

export interface AddonIssueInput {
  id: string;
  order: string;
  visit: string;
  reason: string;
  selections: Selection[];
  validUntil?: number;
  blocks?: string[];
  quote?: string;
}

const DAY = 86_400_000;

function digestPayload(a: {
  id: string; orderId: string; visitId: string; baseQuoteId: string;
  quoteId: string; quoteDigest: string; blocks: string[]; reason: string;
  totalCents: number; durationMinutes: number; validUntil: number;
}): unknown {
  return {
    addon: a.id,
    order: a.orderId,
    visit: a.visitId,
    baseQuote: a.baseQuoteId,
    quote: a.quoteId,
    quoteDigest: a.quoteDigest,
    blocks: [...a.blocks].sort(),
    reason: a.reason,
    totalCents: a.totalCents,
    durationMinutes: a.durationMinutes,
    validUntil: a.validUntil,
  };
}

export function addonDigest(a: AddonRequest): string {
  return fingerprint(digestPayload(a));
}

/**
 * 发出现场追加申请。申请携带明确的增量项目、总价、用料与工时，
 * 并可冻结原报价中依赖追加才能施工的未开始工序。
 */
export function issueAddon(
  book: AddonBook,
  quotes: QuoteBook,
  catalog: Catalog,
  field: FieldBook,
  order: Order,
  visit: Visit,
  input: AddonIssueInput,
  stamp: Stamp,
): AddonRequest {
  role(stamp.by, "desk", "technician");
  if (stamp.by.role === "technician") {
    assigned(visit, stamp);
  }
  const id = identifier(input.id, "追加申请号");
  requireRule(!book[id], "ADDON_EXISTS", "追加申请号已使用");
  requireRule(visit.orderId === order.id && visit.status === "onsite",
    "ADDON_STAGE", "只有到场施工中的预约可以发起现场追加");
  const baseQuote = found(quotes[visit.quoteId], "原确认报价");
  requireRule(baseQuote.accepted && baseQuote.orderId === order.id,
    "ADDON_BASE_QUOTE", "原预约缺少已确认报价");
  const reason = text(input.reason, "追加原因", 800);
  const blocks = [...new Set((input.blocks ?? []).map(value => identifier(value, "冻结工序号")))];
  requireRule(blocks.length <= 40, "ADDON_BLOCKS", "冻结工序数量过多", 400);
  const records = field.actual[visit.id] ?? {};
  for (const lineId of blocks) {
    requireRule(baseQuote.lines.some(line => line.id === lineId),
      "ADDON_BLOCK_LINE", "冻结工序不属于原确认报价：" + lineId);
    const recorded = records[lineId];
    requireRule(!recorded || recorded.quantity === 0,
      "ADDON_BLOCK_STARTED", "工序 " + lineId + " 已有现场施工记录，其收费条款不能被追加改变");
  }
  const validUntil = input.validUntil === undefined
    ? stamp.at + DAY
    : (() => {
        const value = input.validUntil;
        requireRule(Number.isSafeInteger(value) && value > stamp.at && value <= stamp.at + 30 * DAY,
          "INPUT", "追加有效期应在当前时间之后 30 天内", 400);
        return value;
      })();
  const quoteId = input.quote ? identifier(input.quote, "追加报价号") : id;
  const quote = issueAddonQuote(
    quotes, catalog, order, quoteId, id, baseQuote.id, input.selections, stamp,
  );
  const addon: AddonRequest = {
    id,
    orderId: order.id,
    visitId: visit.id,
    baseQuoteId: baseQuote.id,
    quoteId: quote.id,
    quoteDigest: quote.digest,
    blocks,
    reason,
    totalCents: quote.totalCents,
    durationMinutes: quote.durationMinutes,
    validUntil,
    status: "pending",
    opened: stamp,
    resends: [],
    digest: "",
  };
  addon.digest = addonDigest(addon);
  book[id] = addon;
  return addon;
}

/** 客户同意追加：核对摘要与追加用料的当前可支配库存，登记同意但不占用时段 */
export function confirmAddon(
  addon: AddonRequest,
  quotes: QuoteBook,
  warehouse: Warehouse,
  order: Order,
  digest: string,
  stamp: Stamp,
): AddonRequest {
  authorizeCustomer(order, stamp.by);
  requireRule(addon.orderId === order.id, "ADDON_ORDER", "追加申请与工单不一致", 400);
  requireRule(addon.status === "pending", "ADDON_STAGE", "该追加申请已经答复或已撤回");
  requireRule(stamp.at < addon.validUntil, "ADDON_EXPIRED", "追加申请已超过答复有效期");
  requireRule(typeof digest === "string" && digest === addon.digest,
    "ADDON_DIGEST", "确认的追加摘要与客户收到的内容不一致");
  const quote = found(quotes[addon.quoteId], "追加报价");
  for (const line of quote.lines.filter(item => item.price.kind === "part")) {
    const balance = stockBalance(warehouse, order.location.area, line.price.code);
    requireRule(balance.available >= line.quantity,
      "STOCK_SHORT", "同意追加时区域库存不足：" + line.price.code);
  }
  addon.status = "accepted";
  addon.decision = { kind: "confirm", stamp, digest };
  return addon;
}

/** 客户拒绝尚在答复期的追加申请 */
export function declineAddon(
  addon: AddonRequest, order: Order, reason: string, stamp: Stamp,
): AddonRequest {
  authorizeCustomer(order, stamp.by);
  requireRule(addon.orderId === order.id, "ADDON_ORDER", "追加申请与工单不一致", 400);
  requireRule(addon.status === "pending", "ADDON_STAGE", "该追加申请已经答复或已撤回");
  addon.status = "declined";
  addon.decision = { kind: "decline", stamp, reason: text(reason, "拒绝原因") };
  return addon;
}

/**
 * 撤回尚未开始的追加范围：pending（收回申请）或 accepted（同意后、另约前）。
 * 已进入 scheduled/履约的追加须先走预约取消，已开始的追加不能撤回。
 */
export function withdrawAddon(addon: AddonRequest, reason: string | undefined, stamp: Stamp): AddonRequest {
  requireRule(
    addon.status === "pending" || addon.status === "accepted",
    "ADDON_STAGE", "追加范围已经另约或开始施工，不能撤回",
  );
  addon.status = "withdrawn";
  addon.decision = {
    kind: "withdraw", stamp,
    reason: reason === undefined ? "客户撤回追加范围" : text(reason, "撤回原因"),
  };
  return addon;
}

export function resendAddon(addon: AddonRequest, stamp: Stamp, note?: string): AddonRequest {
  role(stamp.by, "desk", "technician");
  requireRule(addon.status === "pending" || addon.status === "accepted",
    "ADDON_STAGE", "已终结的追加申请不能重新发送");
  addon.resends.push({
    stamp,
    by: stamp.by,
    note: note === undefined ? undefined : text(note, "重发说明", 400),
  });
  return addon;
}

export function markAddonScheduled(addon: AddonRequest, visitId: string, stamp: Stamp): void {
  requireRule(addon.status === "accepted", "ADDON_STAGE", "只有客户已同意的追加可以安排上门");
  addon.status = "scheduled";
  addon.followVisitId = visitId;
  addon.scheduled = stamp;
}

export function markAddonDone(addon: AddonRequest, stamp: Stamp): void {
  addon.status = "done";
  addon.completed = stamp;
}

export function markAddonWithdrawn(addon: AddonRequest, stamp: Stamp, reason: string): void {
  addon.status = "withdrawn";
  addon.decision = { kind: "withdraw", stamp, reason: text(reason, "撤回原因") };
}

/** 找到仍在冻结原工序的追加申请（待答复/已同意/已另约但追加未完工） */
export function blockingAddon(
  book: AddonBook, visitId: string, lineId: string,
): AddonRequest | undefined {
  return Object.values(book).find(addon =>
    addon.visitId === visitId
    && addon.blocks.includes(lineId)
    && (addon.status === "pending" || addon.status === "accepted" || addon.status === "scheduled"));
}

export function addonByFollowVisit(book: AddonBook, visitId: string): AddonRequest | undefined {
  return Object.values(book).find(addon => addon.followVisitId === visitId);
}

export function addonsForOrder(book: AddonBook, orderId: string): AddonRequest[] {
  return Object.values(book)
    .filter(addon => addon.orderId === orderId)
    .sort((a, b) => a.opened.at - b.opened.at || a.id.localeCompare(b.id));
}

/** 归一化可能使用别名的现场输入（HTTP 形状校验之外的防御性读取） */
export function normalizeIssueInput(raw: Record<string, unknown>): AddonIssueInput {
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) {
      if (raw[key] !== undefined) {
        return raw[key];
      }
    }
    return undefined;
  };
  const selectionsRaw = pick("selections", "lines", "items", "entries");
  requireRule(Array.isArray(selectionsRaw) && selectionsRaw.length > 0,
    "INPUT", "追加明细必须为非空数组", 400);
  const selections: Selection[] = (selectionsRaw as unknown[]).map((entry, index) => {
    const item = entry as Record<string, unknown>;
    const code = identifier(pickFrom(item, "code", "sku", "materialCode"), "价目编号");
    const quantity = Number(pickFrom(item, "quantity", "qty", "units", "count"));
    requireRule(Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= 1000,
      "INPUT", "追加数量超出整数范围", 400);
    const scope = text(pickFrom(item, "scope", "scopeNote", "location", "note"), "施工范围");
    return { code, quantity, scope };
  });
  const blocksRaw = pick("blocks", "blockedLines", "dependsOn", "blocked");
  const blocks = blocksRaw === undefined ? undefined
    : Array.isArray(blocksRaw) ? blocksRaw.map(value => identifier(value, "冻结工序号"))
    : undefined;
  const validUntilRaw = pick("validUntil", "expiresAt", "validTo");
  return {
    id: identifier(pick("id", "addon", "addonId", "applicationId"), "追加申请号"),
    order: identifier(pick("order", "orderId"), "工单号"),
    visit: identifier(pick("visit", "visitId"), "预约号"),
    reason: text(pick("reason", "note", "issue", "description", "title") ?? "现场发现追加项目", "追加原因", 800),
    selections,
    validUntil: validUntilRaw === undefined ? undefined : Number(validUntilRaw),
    blocks,
    quote: pick("quote", "quoteId") === undefined ? undefined : identifier(pick("quote", "quoteId"), "追加报价号"),
  };
}

function pickFrom(item: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (item[key] !== undefined) {
      return item[key];
    }
  }
  return undefined;
}

/** 金额合计辅助（供查询层复用） */
export function addonTotals(addon: AddonRequest, quote: Quote | undefined) {
  return {
    totalCents: addon.totalCents,
    durationMinutes: addon.durationMinutes,
    materials: (quote?.lines ?? []).filter(line => line.price.kind === "part")
      .map(line => ({ code: line.price.code, label: line.price.label, quantity: line.quantity, cents: line.totalCents })),
    labor: (quote?.lines ?? []).filter(line => line.price.kind === "labor")
      .map(line => ({ code: line.id, label: line.price.label, quantity: line.quantity, minutes: line.quantity * line.price.minutes })),
  };
}
