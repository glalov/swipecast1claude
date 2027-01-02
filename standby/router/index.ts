// Router for the standby's function runner (Supabase's open-source edge-runtime).
// /functions/v1/<name> arrives here as /<name>; each function runs in its own worker,
// with the same environment Supabase gives it. Functions that Supabase guarded with
// "verify JWT" are guarded the same way here.
const VERIFY_JWT = new Set((Deno.env.get("VERIFY_JWT_FUNCTIONS") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const JWT_SECRET = Deno.env.get("JWT_SECRET") ?? "";

async function validJwt(token: string): Promise<boolean> {
  const parts = token.split(".");
  if (parts.length !== 3 || !JWT_SECRET) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const sig = Uint8Array.from(atob(parts[2].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[2].length / 4) * 4, "=")), (c) => c.charCodeAt(0));
  const ok = await crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return false;
  try {
    const p = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
    return !p.exp || p.exp > Date.now() / 1000;
  } catch { return false; }
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const name = url.pathname.split("/")[1];
  if (!name || !/^[a-z0-9-]+$/.test(name)) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  if (VERIFY_JWT.has(name) && req.method !== "OPTIONS") {
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!(await validJwt(token))) return new Response(JSON.stringify({ msg: "Invalid JWT" }), { status: 401, headers: { "content-type": "application/json" } });
  }
  const envVars = Object.entries(Deno.env.toObject());
  try {
    const worker = await EdgeRuntime.userWorkers.create({
      servicePath: `/home/deno/functions/${name}`,
      // Each function is pre-built into one file (tools/bundle-functions.mjs), so nothing is fetched at start.
      memoryLimitMb: 256,
      workerTimeoutMs: 150_000,
      // The runner's own default stops a function after about 2 s of work, which cut off the noon emails.
      cpuTimeSoftLimitMs: 30_000,
      cpuTimeHardLimitMs: 60_000,
      noModuleCache: false,
      importMapPath: null,
      envVars,
    });
    return await worker.fetch(req);
  } catch (e) {
    const msg = String(e?.message ?? e);
    const status = /not found|No such file|does not exist/i.test(msg) ? 404 : 500;
    return new Response(JSON.stringify({ error: msg.slice(0, 300) }), { status, headers: { "content-type": "application/json" } });
  }
});
