// dispute-radar: Stripe webhook for bank signals + the admin "Dispute Radar" page.
// verify_jwt=false, two separate doors:
//  - Stripe sends { id: "evt_…" }. Nothing in the body is trusted: the event is read back from
//    Stripe by id, so no signing secret is needed and a forged call can only replay a real event,
//    which is harmless (every action is idempotent).
//  - The admin page sends { action } with the signed-in super admin's token.
// Rules and limits live in ../_shared/dispute-radar.ts.
import Stripe from "npm:stripe@14";
import { createClient } from "npm:@supabase/supabase-js@2";
import { assess, byRisk, cancelLive, handleEvent, refundCharge, type Log, type Store } from "../_shared/dispute-radar.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const must = <T>(r: { data: T; error: any }): T => { if (r.error) throw new Error(r.error.message); return r.data; };

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, { apiVersion: "2024-11-20.acacia" as any });
  const store: Store = {
    watched: async (c) => must(await db.from("dispute_radar_watch").select("*").eq("customer_id", c).maybeSingle()) as any,
    listWatched: async () => must(await db.from("dispute_radar_watch").select("*").order("added_at")) as any,
    log: async (row: Log) => { must(await db.from("dispute_radar_log").upsert(row, { onConflict: "source_id,action", ignoreDuplicates: true })); },
    logs: async () => must(await db.from("dispute_radar_log").select("*").order("created_at", { ascending: false }).limit(50)) as any,
    account: async (u) => {
      if (!u) return { exists: false, last_sign_in_at: null };
      const { data, error } = await db.auth.admin.getUserById(u);
      if (error && (error as any).status !== 404) throw error;
      return { exists: !!data?.user, last_sign_in_at: data?.user?.last_sign_in_at ?? null };
    },
    billingMessages: async (u) => {
      if (!u) return 0;
      // Only messages written to an admin: "cancel" in a note to a casting director is not about billing.
      const admins = must(await db.from("profiles").select("id").in("user_type", ["admin", "super_admin"])) as { id: string }[];
      const { count, error } = await db.from("messages").select("id", { count: "exact", head: true }).eq("from_id", u).in("to_id", admins.map((a) => a.id)).or("body.ilike.%refund%,body.ilike.%charged%,body.ilike.%cancel%");
      if (error) throw new Error(error.message);
      return count || 0;
    },
  };

  if (typeof body?.id === "string" && !body.action) {
    if (!/^evt_[A-Za-z0-9]+$/.test(body.id)) return json({ error: "Bad event" }, 400);
    let event: any;
    try { event = await stripe.events.retrieve(body.id); }
    catch (e) { return (e as any)?.statusCode === 404 ? json({ error: "Unknown event" }, 400) : json({ error: "Stripe unavailable" }, 500); }
    try {
      const result = await handleEvent(stripe, store, event);
      console.log(`[dispute-radar] ${event.type} ${event.id}: ${result}`);
      return json({ result });
    } catch (e) {
      console.error(`[dispute-radar] ${event.type} ${event.id} failed:`, (e as Error).message);
      return json({ error: "Failed, please retry" }, 500);
    }
  }

  const { data: { user } } = await db.auth.getUser((req.headers.get("Authorization") || "").replace(/^Bearer /, ""));
  if (!user) return json({ error: "Unauthorized" }, 401);
  const { data: me } = await db.from("profiles").select("user_type").eq("id", user.id).maybeSingle();
  if (me?.user_type !== "super_admin") return json({ error: "Super admin only" }, 403);

  try {
    if (body.action === "list") {
      const watched = await store.listWatched();
      const now = Math.floor(Date.now() / 1000);
      const members = await Promise.all(watched.map((w) => assess(stripe, store, w, now)));
      return json({ members: members.sort(byRisk), logs: await store.logs() });
    }
    const w = await store.watched(String(body.customer_id || ""));
    if (!w) return json({ error: "This member is not on the radar." }, 404);
    if (body.action === "auto") {
      must(await db.from("dispute_radar_watch").update({ auto_refund: body.on === true }).eq("customer_id", w.customer_id));
      return json({ ok: true });
    }
    if (body.action === "cancel") {
      const ids = await cancelLive(stripe, w.customer_id);
      for (const id of ids) await store.log({ customer_id: w.customer_id, source_id: id, kind: "admin", action: "canceled", detail: "You cancelled the subscription." });
      return json({ ok: true, canceled: ids.length });
    }
    if (body.action === "refund") {
      const charge: any = await stripe.charges.retrieve(String(body.charge_id || ""));
      const owner = typeof charge.customer === "string" ? charge.customer : charge.customer?.id;
      if (owner !== w.customer_id) return json({ error: "That charge belongs to someone else." }, 400);
      if (charge.refunded) return json({ error: "That charge is already refunded." }, 409);
      if (charge.amount !== body.amount) return json({ error: "The amount changed. Refresh and try again." }, 409);
      await refundCharge(stripe, charge);
      await store.log({ customer_id: w.customer_id, charge_id: charge.id, source_id: charge.id, kind: "admin", action: "refunded", amount: charge.amount, detail: "You refunded this charge." });
      return json({ ok: true });
    }
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error("[dispute-radar] admin action failed:", (e as Error).message);
    return json({ error: (e as Error).message }, 500);
  }
});
