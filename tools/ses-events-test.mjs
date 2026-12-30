// Checks supabase/functions/ses-events with a pretend database. Run: node --experimental-strip-types tools/ses-events-test.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { pathToFileURL } from "node:url";
const src = fs.readFileSync(new URL("../supabase/functions/ses-events/index.ts", import.meta.url), "utf8")
  .replace(/import \{ createClient \}.*\n/, "const createClient = () => globalThis.__db;\n");
globalThis.Deno = { env: { get: () => "x" } };
const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ses-")), "fn.ts"); fs.writeFileSync(f, src);
let calls = [], down = false;
globalThis.__db = {
  rpc: async (fn, a) => { calls.push([fn, a]); return { error: down ? { message: "busy" } : null }; },
  from: (t) => ({ upsert: async (r) => { calls.push(["upsert " + t, r]); return {}; }, update: () => ({ eq: () => ({ eq: async () => ({}) }) }) }),
};
const { handleEvent } = await import(pathToFileURL(f).href);
const mail = { messageId: "m1", destination: ["A@x.test"], timestamp: "2026-12-21T22:00:00Z", source: "s@x.test", tags: { campaign: ["premium_upsell"], slot: ["pm"] }, commonHeaders: { subject: "Hi", from: ["s@x.test"] } };
let bad = 0; const ok = (n, c) => { console.log((c ? "ok   " : "FAIL ") + n); if (!c) bad++; };
await Promise.all(Array.from({ length: 40 }, (_, i) => handleEvent({ eventType: "Delivery", mail, delivery: { timestamp: mail.timestamp } }, "d" + i)));
ok("40 delivery reports = 1 request", calls.length === 1 && calls[0][1].p_events.length === 40);
ok("delivery is logged, not counted as activity", calls[0][1].p_events[0].log.p_status === "delivered" && calls[0][1].p_events[0].eng === null);
calls = []; await handleEvent({ eventType: "Open", mail, open: { timestamp: "2026-12-21T22:05:00Z", userAgent: "ua" } }, "o1");
let e = calls[0][1].p_events[0];
ok("open keeps id, log and activity", e.id === "o1" && e.log.p_status === "opened" && e.log.p_kind === "premium_upsell" && e.eng[0].p_email === "a@x.test" && e.eng[0].p_slot === "pm" && e.eng[0].p_occurred === "2026-12-21T22:05:00Z");
calls = []; await handleEvent({ eventType: "Click", mail, click: { timestamp: mail.timestamp, link: "https://x.test/a" } }, "c1");
ok("click keeps its link", calls[0][1].p_events[0].eng[0].p_url === "https://x.test/a");
calls = []; await handleEvent({ eventType: "Bounce", mail, bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: "A@x.test" }], timestamp: mail.timestamp } }, "b1");
ok("hard bounce: do-not-email first, then logged", calls[0][0] === "upsert email_unsubscribes" && calls[0][1].email === "a@x.test" && calls[1][1].p_events[0].log.p_status === "bounced");
calls = []; await handleEvent({ eventType: "Bounce", mail, bounce: { bounceType: "Transient" } }, "b2");
ok("soft bounce: logged only", calls.length === 1 && calls[0][1].p_events[0].log.p_status === "delivery_delayed");
calls = []; await handleEvent({ eventType: "Complaint", mail, complaint: { complainedRecipients: [{ emailAddress: "a@x.test" }] } }, "k1");
ok("complaint: do-not-email first, then logged", calls[0][1].reason === "complaint" && calls[1][1].p_events[0].log.p_status === "complained");
calls = []; ok("unknown report ignored", (await handleEvent({ eventType: "Other", mail }, "u")).ignored === "Other" && !calls.length);
down = true; let threw = false; try { await handleEvent({ eventType: "Delivery", mail }, "x"); } catch { threw = true; }
ok("database busy: refused, so Amazon sends it again", threw);
process.exit(bad ? 1 : 0);
