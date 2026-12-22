// node --experimental-strip-types tools/dispute-radar-test.mjs   (fake Stripe, no real money)
import assert from "node:assert/strict";
import { handleEvent, assess } from "../supabase/functions/_shared/dispute-radar.ts";
const NOW = 1797900000, DAY = 86400;
const world = (o = {}) => {
  const calls = [], logs = [];
  const charge = { id: "ch_1", amount: 999, currency: "usd", customer: "cus_M", paid: true, status: "succeeded", refunded: false, disputed: false, created: NOW - 1000, ...o.charge };
  const subs = o.subs || [{ id: "sub_1", status: "active", canceled_at: null, current_period_end: NOW + 30 * DAY }];
  let cancelFails = o.cancelFails || 0;
  const stripe = {
    charges: { retrieve: async () => charge, list: async () => ({ data: [charge] }) },
    disputes: { retrieve: async () => ({ id: "du_1", charge: "ch_1", status: o.dispute }) },
    radar: { earlyFraudWarnings: { retrieve: async () => ({ id: "issfr_1", charge: "ch_1" }), list: async () => ({ data: o.efw ? [{}] : [] }) } },
    refunds: { create: async (p, k) => { if (o.refundFails) throw new Error("stripe down"); calls.push(["refund", p.charge, k.idempotencyKey]); charge.refunded = true; } },
    subscriptions: { list: async () => ({ data: subs }), cancel: async (id) => { if (cancelFails-- > 0) throw new Error("stripe down"); calls.push(["cancel", id]); subs.find((s) => s.id === id).status = "canceled"; } },
  };
  const w = { customer_id: "cus_M", user_id: "u", name: "M", email: null, auto_refund: o.auto ?? true };
  const store = { watched: async (c) => (o.watched === false || c !== "cus_M" ? null : w), log: async (r) => { if (!logs.some((l) => l.source_id === r.source_id && l.action === r.action)) logs.push(r); }, account: async () => o.account || { exists: true, last_sign_in_at: new Date((NOW - DAY) * 1000).toISOString() }, billingMessages: async () => o.msgs || 0 };
  return { stripe, store, calls, logs, w };
};
const EFW = { type: "radar.early_fraud_warning.created", data: { object: { id: "issfr_1" } } };
const DSP = { type: "charge.dispute.created", data: { object: { id: "du_1" } } };
const kinds = (w) => w.calls.map((c) => c[0]).join();
const T = {
  "fraud warning refunds and cancels": async () => { const w = world(); assert.equal(await handleEvent(w.stripe, w.store, EFW), "refunded"); assert.equal(kinds(w), "refund,cancel"); },
  "same warning twice refunds once": async () => { const w = world(); await handleEvent(w.stripe, w.store, EFW); await handleEvent(w.stripe, w.store, EFW); assert.equal(kinds(w), "refund,cancel"); assert.equal(w.logs.length, 2); },
  "bank question refunds and cancels": async () => { const w = world({ dispute: "warning_needs_response" }); assert.equal(await handleEvent(w.stripe, w.store, DSP), "refunded"); assert.equal(kinds(w), "refund,cancel"); },
  "real dispute: no money moves": async () => { const w = world({ dispute: "needs_response" }); assert.equal(await handleEvent(w.stripe, w.store, DSP), "too_late"); assert.equal(w.calls.length, 0); },
  "member not on radar: untouched": async () => { const w = world({ watched: false }); assert.equal(await handleEvent(w.stripe, w.store, EFW), "not_watched"); assert.equal(w.calls.length + w.logs.length, 0); },
  "over $20 waits for owner": async () => { const w = world({ charge: { amount: 2001 } }); assert.equal(await handleEvent(w.stripe, w.store, EFW), "needs_you"); assert.equal(w.calls.length, 0); },
  "auto off waits for owner": async () => { const w = world({ auto: false }); assert.equal(await handleEvent(w.stripe, w.store, EFW), "needs_you"); assert.equal(w.calls.length, 0); },
  "other currency waits for owner": async () => { const w = world({ charge: { currency: "eur" } }); assert.equal(await handleEvent(w.stripe, w.store, EFW), "needs_you"); },
  "cancel fails, retry finishes, one refund": async () => { const w = world({ cancelFails: 1 }); await assert.rejects(handleEvent(w.stripe, w.store, EFW)); await handleEvent(w.stripe, w.store, EFW); assert.equal(kinds(w), "refund,cancel"); },
  "refund fails: nothing logged as refunded": async () => { const w = world({ refundFails: true }); await assert.rejects(handleEvent(w.stripe, w.store, EFW)); assert.equal(w.logs.length, 0); },
  "other events ignored": async () => { const w = world(); assert.equal(await handleEvent(w.stripe, w.store, { type: "charge.succeeded", data: { object: {} } }), "ignored"); },
  "deleted account, still billed = urgent": async () => { const w = world({ account: { exists: false, last_sign_in_at: null } }); const a = await assess(w.stripe, w.store, w.w, NOW); assert.equal(a.level, "urgent"); assert.match(a.signals[0].text, /Deleted/); assert.ok(a.can_refund && a.subscription.next_charge); },
  "charged after cancelling = urgent": async () => { const w = world({ subs: [{ id: "s", status: "canceled", canceled_at: NOW - 20 * DAY }] }); const a = await assess(w.stripe, w.store, w.w, NOW); assert.equal(a.level, "urgent"); assert.match(a.signals[0].text, /already cancelled/); assert.equal(a.subscription, null); },
  "re-subscribed member is not 'charged after cancelling'": async () => { const w = world({ subs: [{ id: "old", status: "canceled", canceled_at: NOW - 90 * DAY }, { id: "new", status: "active", canceled_at: null, current_period_end: NOW + DAY }] }); assert.equal((await assess(w.stripe, w.store, w.w, NOW)).level, "fine"); },
  "happy member = fine": async () => { const w = world(); assert.equal((await assess(w.stripe, w.store, w.w, NOW)).level, "fine"); },
  "refunded charge can't be refunded again": async () => { const w = world({ charge: { refunded: true } }); assert.equal((await assess(w.stripe, w.store, w.w, NOW)).can_refund, false); },
};
let bad = 0;
for (const [n, f] of Object.entries(T)) { try { await f(); console.log("ok  ", n); } catch (e) { bad++; console.log("FAIL", n, e.message); } }
console.log(bad ? `${bad} failed` : `all ${Object.keys(T).length} passed`); process.exit(bad ? 1 : 0);
