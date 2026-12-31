// Rehearsal guard. Loaded first in every server function, but does nothing unless the server
// was started with STANDBY_REHEARSAL=1 (standby/oracle/rehearsal.sh). Then:
//   - an email only leaves if EVERY address on it is Amazon's test mailbox
//     (@simulator.amazonses.com); any other email is answered "sent" here and goes nowhere;
//   - Stripe: reading, and making or expiring a checkout page, a test customer or a billing
//     page. Nothing that charges, refunds or cancels;
//   - files: only a photo sent through the phone upload (the test actor's; removed afterwards);
//   - reading public pages works; every other outside call is refused.
// deno-lint-ignore-file no-explicit-any
const g = globalThis as any;
export const TEST_MAILBOX = /@simulator\.amazonses\.com>?$/i;

export function verdict(method: string, url: URL, body: string): "pass" | "fake-email" | "block" {
  const h = url.hostname, read = method === "GET" || method === "HEAD";
  if (h === "gateway" || h === "localhost" || h === "127.0.0.1") return "pass";
  if (/^email\.[a-z0-9-]+\.amazonaws\.com$/.test(h)) {
    if (method !== "POST" || !/\/v2\/email\/outbound-emails\/?$/.test(url.pathname)) return "block";
    let d: any = null;
    try { d = JSON.parse(body)?.Destination; } catch { /* not readable: never send */ }
    const to = [...(d?.ToAddresses ?? []), ...(d?.CcAddresses ?? []), ...(d?.BccAddresses ?? [])];
    return to.length && to.every((a) => TEST_MAILBOX.test(String(a).trim())) ? "pass" : "fake-email";
  }
  if (h === "api.stripe.com") {
    if (read) return "pass";
    return method === "POST" && /^\/v1\/(customers|checkout\/sessions|checkout\/sessions\/[^/]+\/expire|billing_portal\/sessions)$/.test(url.pathname) ? "pass" : "block";
  }
  if (h.endsWith(".r2.cloudflarestorage.com")) return /^\/castslate-media\/talent-media\/[0-9a-f-]{36}\/phone-upload\//.test(url.pathname) ? "pass" : "block"; // the test actor's own photo, removed after the test
  if (h === "challenges.cloudflare.com") return "pass";
  if (/(indexnow\.org|googleapis\.com|sender\.net|twilio\.com|supabase\.co|resend\.com|api\.cloudflare\.com)$/.test(h)) return "block";
  return read ? "pass" : "block";
}

if (g.Deno?.env.get("STANDBY_REHEARSAL") === "1" && !g.__csGuard) {
  g.__csGuard = true;
  const real: typeof fetch = g.fetch.bind(g);
  g.fetch = async (input: any, init?: any): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    let body = "";
    if (/^email\./.test(url.hostname)) {
      try {
        const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : "");
        body = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      } catch { body = ""; }
    }
    const v = verdict(method, url, body);
    if (v === "pass") return real(input, init);
    if (v === "fake-email") {
      console.log("[rehearsal] email kept here");
      await new Promise((r) => setTimeout(r, 60));
      return new Response(JSON.stringify({ MessageId: "rehearsal-" + crypto.randomUUID() }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    console.log(`[rehearsal] blocked ${method} ${url.hostname}`);
    return new Response(JSON.stringify({ error: "blocked in rehearsal" }), { status: 403, headers: { "Content-Type": "application/json" } });
  };
}
