// db-tasks: lets the owner's scheduled writing tasks (on their Mac) read and write the few tables
// they need. The request must be signed by the Mac's private key; only the public half is here.
// What the SQL may touch is decided in the database: standby/oracle/task-access.sql.
import { createClient } from "npm:@supabase/supabase-js@2";
const PUBLIC_KEY = "gdJiZj/CFX8P7fJ1BPep3vtCB1nKEvDGlT6tkU7AKpw=";
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const seen = new Set<string>();
Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "not found" }, 404);
  const raw = await req.text(), sig = req.headers.get("x-signature") ?? "";
  if (raw.length > 1_000_000) return json({ error: "too large" }, 413);
  let good = false;
  try {
    const key = await crypto.subtle.importKey("raw", bytes(PUBLIC_KEY), { name: "Ed25519" }, false, ["verify"]);
    good = await crypto.subtle.verify({ name: "Ed25519" }, key, bytes(sig), new TextEncoder().encode(raw));
  } catch { good = false; }
  if (!good) return json({ error: "unauthorized" }, 401);
  const b = JSON.parse(raw);
  if (Math.abs(Date.now() - Number(b.at)) > 120_000 || seen.has(sig)) return json({ error: "request expired" }, 401);
  seen.add(sig);
  if (typeof b.sql !== "string" || !b.sql.trim()) return json({ error: "no sql" }, 400);
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data, error } = await sb.rpc("task_sql", { q: b.sql, dry: b.dry === true });
  if (error) return json({ error: [error.message, error.details, error.hint].filter(Boolean).join(" | ") }, 400);
  return json(data);
});
