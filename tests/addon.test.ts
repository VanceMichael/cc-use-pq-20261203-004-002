import test from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { repairServer } from "../src/http/server.js";
import { Ledger } from "../src/persistence/database.js";
import { handlers } from "../src/service/actions.js";
import { reconcile } from "../src/operations/reconcile.js";
import { cashStatement } from "../src/service/queries.js";
import { scenario, desk, owner, outsider, tech, finance, start, slot, hour, digest } from "./scenario.js";
import type { EvidenceKind } from "../src/field/evidence.js";
import type { AddonRequest } from "../src/addon/requests.js";

/** 在基础价目之外发布含追加工序与材料的价目版本（原编号同价保留） */
function publishExtendedSheet(s: ReturnType<typeof scenario>) {
  const base = s.db.read().value.catalog.p1!;
  const entries = [
    ...Object.values(base.prices).map(price => ({
      code: price.code, label: price.label, category: price.category, kind: price.kind,
      cents: price.cents, minutes: price.minutes, minQuantity: price.minQuantity,
      maxQuantity: price.maxQuantity, warrantyDays: price.warrantyDays,
    })),
    { code: "seal", label: "加装密封工序", category: "pipe", kind: "labor" as const,
      cents: 6000, minutes: 40, minQuantity: 1, maxQuantity: 2, warrantyDays: 30 },
    { code: "ring", label: "密封环", category: "pipe", kind: "part" as const,
      cents: 1200, minutes: 0, minQuantity: 1, maxQuantity: 4, warrantyDays: 90 },
  ];
  s.act("price.publish", desk, { id: "p2", effectiveAt: start + 60_000, entries });
}

function recordEvidence(
  s: ReturnType<typeof scenario>, visit: string, lineId: string,
  kinds: readonly EvidenceKind[], prefix: string,
): string[] {
  return kinds.map(kind => {
    const id = prefix + lineId + "-" + kind;
    s.act("evidence.record", tech, { id, visit, lineId, kind, sha256: digest, note: "现场凭证 " + id });
    return id;
  });
}

function logLine(
  s: ReturnType<typeof scenario>, visit: string, lineId: string, quantity: number,
  kinds: readonly EvidenceKind[], outcome: string, prefix: string,
): void {
  const evidenceIds = quantity > 0 ? recordEvidence(s, visit, lineId, kinds, prefix) : [];
  s.act("work.log", tech, { visit, lineId, quantity, evidenceIds, outcome });
}

function issueSealAddon(s: ReturnType<typeof scenario>, id = "a1", blocks: string[] = ["part"]): AddonRequest {
  return s.act("addon.issue", desk, {
    id, order: "repair", visit: "v1",
    reason: "打开检修口发现接口需增加密封工序，原适配阀门安装以后置工序为前置",
    selections: [
      { code: "seal", quantity: 1, scope: "检修口接口" },
      { code: "ring", quantity: 1, scope: "检修口接口" },
    ],
    blocks,
  }).value as AddonRequest;
}

/** 原访问 v1 完成独立人工与上门费，被冻结的材料行登记零数量延后 */
function finishPrimaryPartial(s: ReturnType<typeof scenario>) {
  logLine(s, "v1", "fit", 1, ["before", "after"], "已完成厨房龙头更换并试水", "v1-");
  logLine(s, "v1", "trip", 1, [], "已上门", "v1-");
  logLine(s, "v1", "part", 0, [], "密封前置未完成，本轮保留原阀不安装", "v1-");
  const sent = s.act("work.send", tech, { visit: "v1" }).value as { digest: string };
  return s.act("work.confirm", owner, { visit: "v1", digest: sent.digest }).value as { id: string; originalCents: number };
}

test("待答复期间独立工作继续；被追加冻结的旧工序不能按旧范围报完工，拒绝后解冻", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  publishExtendedSheet(s);
  s.arrival();
  s.setTime(slot + 30 * 60_000);
  logLine(s, "v1", "fit", 1, ["before", "after"], "独立的更换工序先完成", "v1-");
  logLine(s, "v1", "trip", 1, [], "已上门", "v1-");
  const addon = issueSealAddon(s);
  assert.equal(addon.status, "pending");
  assert.equal(addon.totalCents, 7200);
  assert.equal(addon.durationMinutes, 40);
  // 冻结行的正数量完工被拦截
  assert.throws(() => logLine(s, "v1", "part", 1, ["before", "after", "serial"], "抢在追加前装阀", "v1b-"),
    { code: "ADDON_BLOCKED" });
  // 零数量（本轮不施工）允许登记
  logLine(s, "v1", "part", 0, [], "等待追加结论", "v1-");
  // 客户拒绝追加后冻结解除，原范围照常施工并出账
  s.act("addon.decline", owner, { addon: "a1", reason: "先按原报价完成" });
  assert.equal(s.db.read().value.addons.a1!.status, "declined");
  logLine(s, "v1", "part", 1, ["before", "after", "serial"], "拒绝追加后安装适配阀门", "v1-full-");
  const sent = s.act("work.send", tech, { visit: "v1" }).value as { digest: string };
  const invoice = s.act("work.confirm", owner, { visit: "v1", digest: sent.digest }).value as { originalCents: number };
  assert.equal(invoice.originalCents, 11700);
  const state = s.db.read().value;
  assert.equal(state.orders.repair!.outcome, "completed");
  assert.equal(state.addons.a1!.status, "declined");
  assert.deepEqual(reconcile(state), []);
});

test("同意追加后、另约前客户撤回：已完成原项目仍可签收结算且无追加占用", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  publishExtendedSheet(s);
  s.arrival();
  s.setTime(slot + 20 * 60_000);
  s.act("stock.adjust", desk, { area: "north", code: "ring", amount: 2, reason: "密封环备货" });
  const addon = issueSealAddon(s);
  s.act("addon.confirm", owner, { addon: "a1", digest: addon.digest });
  assert.equal(s.db.read().value.addons.a1!.status, "accepted");
  // 另约前撤回
  s.act("addon.withdraw", owner, { addon: "a1", reason: "客户决定暂不追加" });
  assert.equal(s.db.read().value.addons.a1!.status, "withdrawn");
  const invoice = finishPrimaryPartial(s);
  assert.equal(invoice.id, "repair");
  assert.equal(invoice.originalCents, 8200);
  const state = s.db.read().value;
  assert.equal(state.orders.repair!.outcome, "completed");
  assert.equal(state.orders.repair!.invoice, "repair");
  assert.equal(state.calendar.visits.v2, undefined);
  assert.equal(state.warehouse.holds.a1, undefined);
  assert.equal(state.warehouse.holds.v1?.state, "consumed");
  assert.equal(state.warehouse.holds.v1?.items.find(i => i.code === "part")?.used, 0);
  assert.deepEqual(reconcile(state), []);
  // 原账单仍可收款，现金报表只含原阶段
  s.act("payment.record", finance, { invoice: "repair", id: "pay-1", cents: 8200, channel: "counter" });
  const report = cashStatement(s.db, start, start + 10 * hour * 24, finance);
  assert.equal(report.totals.billed, 8200);
  assert.equal(report.totals.cash, 8200);
});

test("下一时段被占用时追加另约独立访问，两阶段实做与账单一致", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  publishExtendedSheet(s);
  s.arrival(); // part 库存 +2，v1 已到场，v1 预留 part 1
  const baseDigest = s.db.read().value.quotes.offer!.digest;
  s.setTime(slot + 40 * 60_000);
  s.act("stock.adjust", desk, { area: "north", code: "ring", amount: 2, reason: "密封环到货" });
  // 追加范围同时包含被冻结的原阀门工序（在追加阶段完成）
  const addon = s.act("addon.issue", desk, {
    id: "a1", order: "repair", visit: "v1",
    reason: "增加密封工序并顺带完成阀门安装",
    selections: [
      { code: "seal", quantity: 1, scope: "检修口" },
      { code: "ring", quantity: 1, scope: "检修口" },
      { code: "part", quantity: 1, scope: "厨房" },
    ],
    blocks: ["part"],
  }).value as AddonRequest;
  // 原访问只完成独立人工与上门，冻结材料零数量，先签收原阶段
  const primary = finishPrimaryPartial(s);
  assert.equal(primary.originalCents, 8200);
  assert.equal(s.db.read().value.orders.repair!.outcome, "open");
  s.act("addon.confirm", owner, { addon: "a1", digest: addon.digest });
  // 另一工单的预约锁住了 slot+1h..slot+2h（加长时段被占）
  s.order("second");
  const q2 = s.quote("second", "offer2", start + 10 * hour * 24);
  s.act("quote.confirm", owner, { order: "second", quote: q2.id, digest: q2.digest });
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 2, reason: "第二单备货" });
  s.book("v-peer", "second", slot + hour, slot + 2 * hour);
  // 尝试把追加访问塞进被占时段 -> 原子失败，不留预约/预留/状态变化
  const revBeforeConflict = s.db.read().revision;
  assert.throws(() => s.act("addon.schedule", desk, {
    addon: "a1", id: "v2", shift: "s1", start: slot + hour + 10 * 60_000, end: slot + hour + 50 * 60_000,
  }), { code: "WINDOW_OCCUPIED" });
  assert.equal(s.db.read().revision, revBeforeConflict);
  assert.equal(s.db.read().value.calendar.visits.v2, undefined);
  assert.equal(s.db.read().value.addons.a1!.status, "accepted");
  // 另约到更晚的独立时段，材料与工时一起核对并预留
  s.act("addon.schedule", desk, {
    addon: "a1", id: "v2", shift: "s1", start: slot + 2 * hour, end: slot + 2 * hour + 45 * 60_000,
  });
  const scheduled = s.db.read().value;
  assert.equal(scheduled.addons.a1!.status, "scheduled");
  assert.equal(scheduled.addons.a1!.followVisitId, "v2");
  assert.equal(scheduled.orders.repair!.liveVisit, "v2");
  assert.equal(scheduled.warehouse.holds.v2?.state, "held");
  assert.deepEqual(scheduled.warehouse.holds.v2?.items.map(i => i.code).sort(), ["part", "ring"]);
  // 追加访问到场并完成全部追加明细
  s.setTime(slot + 2 * hour + 5 * 60_000);
  s.act("visit.begin", tech, { visit: "v2" });
  logLine(s, "v2", "seal", 1, ["before", "after"], "加装密封工序并试压合格", "v2-");
  logLine(s, "v2", "ring", 1, ["before", "after", "serial"], "安装密封环", "v2-");
  logLine(s, "v2", "part", 1, ["before", "after", "serial"], "追加阶段完成适配阀门", "v2-");
  const sent2 = s.act("work.send", tech, { visit: "v2" }).value as { digest: string };
  const invoice2 = s.act("work.confirm", owner, { visit: "v2", digest: sent2.digest }).value as {
    id: string; originalCents: number; phase: string;
  };
  assert.equal(invoice2.id, "repair-v2");
  assert.equal(invoice2.phase, "addon");
  assert.equal(invoice2.originalCents, 6000 + 1200 + 3500);
  const state = s.db.read().value;
  assert.equal(state.addons.a1!.status, "done");
  assert.equal(state.orders.repair!.outcome, "completed");
  assert.equal(state.orders.repair!.invoice, "repair");
  assert.deepEqual(state.orders.repair!.invoiceIds, ["repair", "repair-v2"]);
  // 原报价条款与摘要始终未被追加改变
  assert.equal(state.quotes.offer!.digest, baseDigest);
  assert.equal(state.quotes.offer!.totalCents, 11700);
  assert.equal(state.quotes.a1!.parentQuoteId, "offer");
  assert.deepEqual(reconcile(state), []);
  const report = cashStatement(s.db, start, start + 10 * hour * 24, finance);
  assert.equal(report.totals.billed, 8200 + 10700);
});

test("跨连接竞争最后一件追加材料：同意与调度失败均原子回滚，补货后一致收尾", t => {
  const dir = mkdtempSync(join(tmpdir(), "repair-addon-race-"));
  const file = join(dir, "repair.sqlite");
  const s = scenario(file);
  const peer = new Ledger(file, () => start + 600_000);
  t.after(() => { peer.close(); s.db.close(); rmSync(dir, { recursive: true, force: true }); });
  s.seed();
  publishExtendedSheet(s);
  s.arrival(); // 主工单 v1 到场
  s.act("stock.adjust", desk, { area: "north", code: "ring", amount: 1, reason: "最后一个密封环" });
  const addon = issueSealAddon(s); // seal 人工 + ring 1
  // 另一条数据库连接为第二单完成报价并预约，锁走最后一个 ring
  const peerAct = <K extends keyof typeof handlers>(kind: K, actor: typeof desk, input: unknown, token: string) =>
    peer.transact({ actor, token, kind: kind as string, input }, (state, at) =>
      handlers[kind](state, input as never, { at, by: actor }));
  peerAct("order.open", desk, {
    id: "second", customer: owner.id, category: "pipe", issue: "另一单也需要密封", asset: "sink2",
    location: { area: "north", site: "另一小区", accessNote: "联系住户" },
  }, "peer-order");
  peerAct("quote.issue", desk, {
    id: "offer2", order: "second", validUntil: start + 2 * hour,
    selections: [{ code: "fit", quantity: 1, scope: "厨房" }, { code: "ring", quantity: 1, scope: "厨房" }],
  }, "peer-quote");
  const peerQuote = peer.read().value.quotes.offer2!;
  peerAct("quote.confirm", owner, { order: "second", quote: "offer2", digest: peerQuote.digest }, "peer-confirm");
  peerAct("visit.schedule", desk, {
    id: "v-peer", order: "second", shift: "s1", start: slot + hour, end: slot + 2 * hour,
  }, "peer-book");
  assert.equal(peer.read().value.warehouse.holds["v-peer"]?.items.find(i => i.code === "ring")?.quantity, 1);
  // 客户同意时最后一件 ring 已被锁：同意的材料核对失败，申请保持 pending，版本不前进
  const revAtConfirm = s.db.read().revision;
  assert.throws(() => s.act("addon.confirm", owner, { addon: "a1", digest: addon.digest }),
    { code: "STOCK_SHORT" });
  assert.equal(s.db.read().revision, revAtConfirm);
  assert.equal(s.db.read().value.addons.a1!.status, "pending");
  // 补货后同意成功；调度点再次核对并预留
  s.act("stock.adjust", desk, { area: "north", code: "ring", amount: 2, reason: "密封环补到货" });
  s.act("addon.confirm", owner, { addon: "a1", digest: addon.digest });
  s.act("addon.schedule", desk, {
    addon: "a1", id: "v2", shift: "s1", start: slot + 2 * hour, end: slot + 2 * hour + 45 * 60_000,
  });
  const state = s.db.read().value;
  assert.equal(state.addons.a1!.status, "scheduled");
  assert.equal(state.warehouse.holds.v2?.state, "held");
  assert.equal(state.warehouse.holds.v2?.items.find(i => i.code === "ring")?.quantity, 1);
  assert.deepEqual(reconcile(state), []);
});

test("同一申请沿用 token 重发读回原回执，换 token 重复编号被拒绝", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  publishExtendedSheet(s);
  s.arrival();
  const input = {
    id: "a1", order: "repair", visit: "v1", reason: "重发一致性",
    selections: [{ code: "seal", quantity: 1, scope: "检修口" }],
  };
  const first = s.act("addon.issue", desk, input, { token: "addon-token-1" });
  const replay = s.act("addon.issue", desk, input, { token: "addon-token-1" });
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.deepEqual(replay.value, first.value);
  assert.throws(() => s.act("addon.issue", desk, { ...input, reason: "改成不同内容" }, { token: "addon-token-1" }),
    { code: "TOKEN_REUSED" });
  assert.throws(() => s.act("addon.issue", desk, input, { token: "addon-token-2" }),
    { code: "ADDON_EXISTS" });
  // 显式重发只追加审计记录，不产生第二份申请或报价
  const resent = s.act("addon.resend", desk, { addon: "a1", note: "请客户尽快答复" }).value as AddonRequest;
  assert.equal(resent.resends.length, 1);
  assert.equal(Object.keys(s.db.read().value.addons).length, 1);
  assert.equal(Object.keys(s.db.read().value.quotes).filter(id => id === "a1").length, 1);
});

test("追加另约后取消访问会同步申请、释放材料并把指针交回原访问，原项目仍可结算", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  publishExtendedSheet(s);
  s.arrival();
  s.setTime(slot + 20 * 60_000);
  s.act("stock.adjust", desk, { area: "north", code: "ring", amount: 2, reason: "密封环备货" });
  const addon = issueSealAddon(s);
  s.act("addon.confirm", owner, { addon: "a1", digest: addon.digest });
  s.act("addon.schedule", desk, {
    addon: "a1", id: "v2", shift: "s1", start: slot + 2 * hour, end: slot + 2 * hour + 45 * 60_000,
  });
  assert.equal(s.db.read().value.orders.repair!.liveVisit, "v2");
  // 柜台取消追加访问：申请同步撤回、预留释放、当前指针回到 v1
  s.act("visit.cancel", desk, { visit: "v2", reason: "客户改期再议" });
  const afterCancel = s.db.read().value;
  assert.equal(afterCancel.calendar.visits.v2?.status, "cancelled");
  assert.equal(afterCancel.warehouse.holds.v2?.state, "released");
  assert.equal(afterCancel.addons.a1!.status, "withdrawn");
  assert.equal(afterCancel.orders.repair!.liveVisit, "v1");
  // 原访问完成独立范围并签收结算
  const invoice = finishPrimaryPartial(s);
  assert.equal(invoice.originalCents, 8200);
  const state = s.db.read().value;
  assert.equal(state.orders.repair!.outcome, "completed");
  assert.deepEqual(reconcile(state), []);
});

test("HTTP 接口接受追加命令、按身份返回申请并拒绝跨客户读取", async t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  publishExtendedSheet(s);
  s.arrival();
  s.act("stock.adjust", desk, { area: "north", code: "ring", amount: 2, reason: "密封环备货" });
  const server = repairServer(s.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const deskHeaders = { "x-repair-actor": desk.id, "x-repair-role": desk.role, "content-type": "application/json" };
  const issueRes = await fetch(root + "/actions", {
    method: "POST", headers: deskHeaders,
    body: JSON.stringify({
      kind: "addon.issue", token: "http-addon-1",
      input: {
        id: "a1", order: "repair", visit: "v1", reason: "HTTP 发起追加",
        selections: [{ code: "seal", quantity: 1, scope: "检修口" }, { code: "ring", quantity: 1, scope: "检修口" }],
      },
    }),
  });
  assert.equal(issueRes.status, 201);
  const issueBody = await issueRes.json();
  assert.equal(issueBody.value.id, "a1");
  assert.equal(issueBody.value.totalCents, 7200);
  const ownerHeaders = { "x-repair-actor": owner.id, "x-repair-role": owner.role, "content-type": "application/json" };
  const confirmRes = await fetch(root + "/actions", {
    method: "POST", headers: ownerHeaders,
    body: JSON.stringify({ kind: "addon.confirm", token: "http-addon-2",
      input: { addon: "a1", digest: issueBody.value.digest } }),
  });
  assert.equal(confirmRes.status, 201, await confirmRes.text());
  const detail = await fetch(root + "/addons/a1", { headers: ownerHeaders });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  assert.equal(detailBody.addon.status, "accepted");
  const orderView = await (await fetch(root + "/orders/repair", { headers: ownerHeaders })).json();
  assert.equal(orderView.addons[0]?.id, "a1");
  const listView = await (await fetch(root + "/orders/repair/addons", { headers: ownerHeaders })).json();
  assert.equal(listView.addons.length, 1);
  const foreign = await fetch(root + "/addons/a1", {
    headers: { "x-repair-actor": outsider.id, "x-repair-role": outsider.role },
  });
  assert.equal(foreign.status, 403);
  // 调度命令同样经过 HTTP 形状校验与事务处理
  const schedRes = await fetch(root + "/actions", {
    method: "POST", headers: deskHeaders,
    body: JSON.stringify({
      kind: "addon.schedule", token: "http-addon-3",
      input: { addon: "a1", id: "v2", shift: "s1", start: slot + 2 * hour, end: slot + 2 * hour + 45 * 60_000 },
    }),
  });
  if (schedRes.status !== 201) {
    assert.fail("addon.schedule HTTP 失败：" + await schedRes.text());
  }
  const schedBody = await schedRes.json();
  assert.equal(schedBody.value.id, "v2");
  const scheduledDetail = await (await fetch(root + "/addons/a1", { headers: ownerHeaders })).json();
  assert.equal(scheduledDetail.addon.status, "scheduled");
  const badShape = await fetch(root + "/actions", {
    method: "POST", headers: deskHeaders,
    body: JSON.stringify({ kind: "addon.issue", token: "http-addon-bad",
      input: { id: "a2", order: "repair", visit: "v1", selections: [{ code: "seal", quantity: 1, scope: "x" }], unknown: true } }),
  });
  assert.equal(badShape.status, 400);
});
