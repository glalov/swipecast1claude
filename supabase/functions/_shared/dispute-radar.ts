// Dispute Radar rules. No network or env access here, so the rules run in tests with a fake
// Stripe and a fake store (tools/dispute-radar-test.mjs).
//
// Only customers listed in public.dispute_radar_watch are ever touched (owner 2026-12-21).
// This repo is public: never write a member's name or Stripe id in it. Money moves by itself in ONE case: a bank signal
// (early fraud warning, or an inquiry before a dispute) on an unrefunded USD charge at or under
// AUTO_MAX_CENTS, with that member's auto_refund on. Everything else waits for the owner's click.
export const AUTO_MAX_CENTS = 2000;
export const DISPUTE_FEE_CENTS = 1500;
const DAY = 86400;
const LIVE = new Set(["active", "trialing", "past_due", "unpaid", "incomplete"]);
const RANK: Record<string, number> = { urgent: 3, high: 2, watch: 1, fine: 0 };

export type Watch = { customer_id: string; user_id: string | null; name: string; email: string | null; auto_refund: boolean };
export type Log = { customer_id: string; charge_id?: string | null; source_id: string; kind: string; action: string; amount?: number | null; detail?: string | null };
export interface Store {
  watched(customerId: string): Promise<Watch | null>;
  listWatched(): Promise<Watch[]>;
  log(row: Log): Promise<void>; // must ignore a repeat of (source_id, action)
  logs(): Promise<any[]>;
  account(userId: string | null): Promise<{ exists: boolean; last_sign_in_at: string | null }>;
  billingMessages(userId: string | null): Promise<number>;
}

const idOf = (x: any): string | null => (typeof x === "string" ? x : x?.id ?? null);

export async function cancelLive(stripe: any, customerId: string): Promise<string[]> {
  const list = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
  const done: string[] = [];
  for (const s of list.data) {
    if (!LIVE.has(s.status)) continue;
    await stripe.subscriptions.cancel(s.id, { prorate: false, invoice_now: false });
    done.push(s.id);
  }
  return done;
}

export async function refundCharge(stripe: any, charge: any) {
  // Same key for the same charge: even two calls at once make one refund.
  return await stripe.refunds.create({ charge: charge.id }, { idempotencyKey: `dispute-radar-refund-${charge.id}` });
}

// A Stripe event, already re-read from Stripe by id (so a forged POST can do nothing).
// Throws on a Stripe/DB failure: the caller answers 500 and Stripe delivers it again.
export async function handleEvent(stripe: any, store: Store, event: any): Promise<string> {
  let kind: string, sourceId: string, chargeId: string | null, tooLate = false;
  if (event.type === "radar.early_fraud_warning.created") {
    const w = await stripe.radar.earlyFraudWarnings.retrieve(event.data.object.id);
    kind = "fraud_warning"; sourceId = w.id; chargeId = idOf(w.charge);
  } else if (event.type === "charge.dispute.created") {
    const d = await stripe.disputes.retrieve(event.data.object.id);
    sourceId = d.id; chargeId = idOf(d.charge);
    kind = String(d.status).startsWith("warning_") ? "inquiry" : "dispute";
    tooLate = kind === "dispute";
  } else return "ignored";
  if (!chargeId) return "no_charge";

  const charge = await stripe.charges.retrieve(chargeId);
  const customerId = idOf(charge.customer);
  const w = customerId ? await store.watched(customerId) : null;
  if (!w || !customerId) return "not_watched";
  const base = { customer_id: customerId, charge_id: chargeId, source_id: sourceId, kind, amount: charge.amount };

  if (tooLate || (kind === "fraud_warning" && charge.disputed)) {
    await store.log({ ...base, action: "too_late", detail: "The dispute was already open, so a refund can no longer stop the fee." });
    return "too_late";
  }
  const small = charge.currency === "usd" && charge.amount <= AUTO_MAX_CENTS;
  if (!w.auto_refund || !small) {
    await store.log({ ...base, action: "needs_you", detail: small ? "Automatic refunds are off for this member." : "Over $20, so nothing was refunded automatically." });
    return "needs_you";
  }
  if (!charge.refunded) {
    await refundCharge(stripe, charge);
    await store.log({ ...base, action: "refunded", detail: "Refunded automatically after a bank signal." });
  }
  const canceled = await cancelLive(stripe, customerId);
  if (canceled.length) await store.log({ ...base, action: "canceled", detail: "Subscription cancelled after a bank signal." });
  return "refunded";
}

export async function assess(stripe: any, store: Store, w: Watch, nowSec: number) {
  const [subsR, chargesR, account, msgs] = await Promise.all([
    stripe.subscriptions.list({ customer: w.customer_id, status: "all", limit: 20 }),
    stripe.charges.list({ customer: w.customer_id, limit: 20 }),
    store.account(w.user_id),
    store.billingMessages(w.user_id),
  ]);
  const live = subsR.data.filter((s: any) => LIVE.has(s.status));
  const paid = chargesR.data.filter((c: any) => c.paid && c.status === "succeeded").sort((a: any, b: any) => b.created - a.created);
  const last = paid[0] || null;
  const recent = last && !last.refunded && !last.disputed && nowSec - last.created < 120 * DAY ? last : null;
  const signals: { level: string; text: string }[] = [];
  const add = (level: string, text: string) => signals.push({ level, text });

  if (last) {
    const ew = await stripe.radar.earlyFraudWarnings.list({ charge: last.id, limit: 1 });
    if (ew.data.length && !last.refunded) add("urgent", "The bank sent a fraud warning about the last charge.");
  }
  const disputed = paid.find((c: any) => c.disputed);
  if (disputed) add("urgent", "A charge already has a bank question or a dispute.");
  if (!account.exists && live.length) add("urgent", "Deleted their account, but the subscription is still running.");
  else if (!account.exists && recent) add("high", "Deleted their account after paying.");
  if (recent) {
    const ended = subsR.data.filter((s: any) => s.canceled_at);
    const after = ended.find((s: any) => s.canceled_at < recent.created && !live.some((l: any) => l.id !== s.id));
    if (after) add("urgent", "Charged after they had already cancelled.");
    else if (ended.some((s: any) => s.canceled_at >= recent.created && s.canceled_at - recent.created < 3 * DAY)) add("high", "Cancelled within 3 days of the last charge.");
    const signIn = account.last_sign_in_at ? Date.parse(account.last_sign_in_at) / 1000 : null;
    if (account.exists && (signIn === null || recent.created - signIn > 30 * DAY)) add("watch", "Charged after more than 30 days without signing in.");
  }
  const good = paid.filter((c: any) => !c.refunded && !c.disputed);
  if (recent && good[1] && recent.created - good[1].created < 3 * DAY) add("high", "Charged twice within 3 days.");
  if (live.length > 1) add("high", "Has two or more subscriptions running.");
  if (msgs) add("watch", "Mentioned a refund, a charge or cancelling in a message to you on the site.");
  signals.sort((a, b) => RANK[b.level] - RANK[a.level]);

  const sub = live[0] || null;
  return {
    customer_id: w.customer_id, name: w.name, email: w.email, auto_refund: w.auto_refund,
    level: signals[0]?.level || "fine", signals, account_exists: account.exists,
    last_charge: last && { id: last.id, amount: last.amount, created: last.created, brand: last.payment_method_details?.card?.brand || null, refunded: !!last.refunded, disputed: !!last.disputed },
    can_refund: !!recent,
    subscription: sub && { count: live.length, next_charge: sub.cancel_at_period_end ? null : sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null },
  };
}
export const byRisk = (a: any, b: any) => RANK[b.level] - RANK[a.level];
