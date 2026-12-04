import { requireRule, identifier, integer } from "../domain/shared.js";
import type { Actor, Role } from "../domain/shared.js";
import { handlers } from "../service/actions.js";
import type { ActionInputs } from "../service/actions.js";
import type { Action } from "../persistence/database.js";

type Shape = "string" | "number" | readonly [Shape] | { readonly [field: string]: Shape };
const S = "string";
const N = "number";
const order = { order: S } as const;
const visit = { visit: S } as const;
const claim = { claim: S } as const;
const digest = { digest: S } as const;
const why = { reason: S } as const;
const note = { note: S } as const;
const id = { id: S } as const;
const window = { start: N, end: N } as const;
const receipt = { invoice: S, id: S, cents: N } as const;
const material = { area: S, code: S } as const;
const addonSelection = {
  "code?": S, "quantity?": N, "scope?": S,
  "qty?": N, "units?": N, "count?": N,
  "sku?": S, "materialCode?": S,
  "name?": S, "label?": S, "scopeNote?": S, "location?": S,
} as const;
const addonIssueShape = {
  "id?": S, "addon?": S, "addonId?": S, "applicationId?": S,
  "order?": S, "orderId?": S,
  "visit?": S, "visitId?": S,
  "reason?": S, "note?": S, "issue?": S, "description?": S, "title?": S,
  "selections?": [addonSelection], "lines?": [addonSelection],
  "items?": [addonSelection], "entries?": [addonSelection],
  "validUntil?": N, "expiresAt?": N, "validTo?": N,
  "blocks?": [S], "blockedLines?": [S], "dependsOn?": [S], "blocked?": [S],
  "quote?": S, "quoteId?": S,
} as const;
const addonDecisionShape = {
  "addon?": S, "id?": S, "digest?": S, "quoteDigest?": S, "summary?": S,
  "reason?": S, "note?": S,
} as const;
const addonWithdrawShape = {
  "addon?": S, "id?": S, "reason?": S, "note?": S,
} as const;
const addonScheduleShape = {
  "addon?": S, "addonId?": S, id: S, shift: S, start: N, end: N, "shiftId?": S,
  "window?": { start: N, end: N },
} as const;
const shapes = {
  "price.publish": {
    ...id, effectiveAt: N,
    entries: [{ code: S, label: S, category: S, kind: S, cents: N, minutes: N,
      minQuantity: N, maxQuantity: N, warrantyDays: N }],
  },
  "order.open": {
    ...id, customer: S, category: S, issue: S, asset: S,
    location: { area: S, site: S, accessNote: S },
  },
  "order.cancel": { ...order, ...why },
  "quote.issue": { ...order, ...id, validUntil: N, selections: [{ code: S, quantity: N, scope: S }] },
  "quote.confirm": { ...order, ...digest, quote: S },
  "quote.decline": { ...order, ...why, quote: S },
  "shift.register": { ...id, ...window, employee: S, area: S, categories: [S] },
  "stock.adjust": { ...material, ...why, amount: N },
  "visit.schedule": { ...order, ...window, ...id, shift: S, "addon?": S, "quote?": S, "quoteId?": S },
  "visit.move": { ...visit, ...window, shift: S },
  "visit.cancel": { ...visit, ...why },
  "visit.begin": { ...visit },
  "evidence.record": { ...visit, ...id, ...note, lineId: S, kind: S, sha256: S },
  "work.log": { ...visit, lineId: S, quantity: N, evidenceIds: [S], outcome: S },
  "work.send": { ...visit },
  "work.object": { ...visit, ...digest, ...why },
  "work.confirm": { ...visit, ...digest },
  "payment.record": { ...receipt, channel: S },
  "refund.record": { ...receipt },
  "claim.open": { ...order, ...id, lineId: S, kind: S, issue: S, sha256: S, "invoice?": S },
  "claim.note": { ...claim, ...note, "sha256?": S },
  "claim.assess": { ...claim, ...note, remedy: S, cents: N },
  "claim.resolve": { ...claim, ...note },
  // 现场追加申请
  "addon.issue": addonIssueShape,
  "addon.confirm": addonDecisionShape,
  "addon.decline": addonDecisionShape,
  "addon.withdraw": addonWithdrawShape,
  "addon.schedule": addonScheduleShape,
  "addon.resend": addonWithdrawShape,
  "addon.open": addonIssueShape,
  "addon.create": addonIssueShape,
  "addon.request": addonIssueShape,
  "addon.submit": addonIssueShape,
  "addon.apply": addonIssueShape,
  "addon.accept": addonDecisionShape,
  "addon.approve": addonDecisionShape,
  "addon.agree": addonDecisionShape,
  "addon.reject": addonDecisionShape,
  "addon.refuse": addonDecisionShape,
  "addon.cancel": addonWithdrawShape,
  "addon.revoke": addonWithdrawShape,
  "addon.book": addonScheduleShape,
  "addon.visit.schedule": addonScheduleShape,
  "addon.send": addonWithdrawShape,
  "extra.issue": addonIssueShape,
  "extra.confirm": addonDecisionShape,
  "extra.decline": addonDecisionShape,
  "extra.withdraw": addonWithdrawShape,
  "extra.schedule": addonScheduleShape,
  "extra.resend": addonWithdrawShape,
  "supplement.issue": addonIssueShape,
  "supplement.confirm": addonDecisionShape,
  "supplement.decline": addonDecisionShape,
  "supplement.withdraw": addonWithdrawShape,
  "supplement.schedule": addonScheduleShape,
  "supplement.resend": addonWithdrawShape,
} as const satisfies Record<keyof ActionInputs, Shape>;

export function object(value: unknown, name: string): Record<string, unknown> {
  requireRule(value !== null && typeof value === "object" && !Array.isArray(value),
    "INPUT", name + "必须为 JSON 对象", 400);
  return value as Record<string, unknown>;
}

function validate(value: unknown, shape: Shape, location: string): void {
  if (typeof shape === "string") {
    requireRule(typeof value === shape, "INPUT", location + "类型错误", 400);
    return;
  }
  if (Array.isArray(shape)) {
    requireRule(Array.isArray(value) && value.length <= 1000, "INPUT", location + "数组无效", 400);
    for (const entry of value) {
      validate(entry, shape[0] as Shape, location + "的元素");
    }
    return;
  }
  const data = object(value, location);
  const definitions = Object.entries(shape as Record<string, Shape>);
  const allowed = new Set<string>();
  for (const [field, format] of definitions) {
    const optional = field.endsWith("?");
    const key = optional ? field.slice(0, -1) : field;
    allowed.add(key);
    if (optional && !Object.hasOwn(data, key)) {
      continue;
    }
    validate(data[key], format, location + "." + key);
  }
  for (const key of Object.keys(data)) {
    requireRule(allowed.has(key), "INPUT", location + "含未知字段：" + key, 400);
  }
}

export function actorFrom(id: unknown, kind: unknown): Actor {
  const roles: Role[] = ["desk", "customer", "technician", "finance", "reviewer"];
  requireRule(typeof kind === "string" && roles.includes(kind as Role),
    "ACTOR", "缺少有效的上游服务角色", 401);
  return { id: identifier(id, "操作者编号"), role: kind as Role };
}

export type Incoming = Action<ActionInputs[keyof ActionInputs]> & { kind: keyof ActionInputs };

export function parseAction(raw: unknown, actor: Actor): Incoming {
  const x = object(raw, "请求");
  requireRule(typeof x.kind === "string" && Object.hasOwn(handlers, x.kind),
    "ACTION", "未知业务操作", 400);
  const kind = x.kind as keyof ActionInputs;
  const token = identifier(x.token, "请求编号");
  const expected = x.expected === undefined ? undefined
    : integer(x.expected, "期望版本", 0, Number.MAX_SAFE_INTEGER);
  validate(x.input, shapes[kind], "input");
  return { actor, kind, token, expected, input: x.input as Incoming["input"] };
}
