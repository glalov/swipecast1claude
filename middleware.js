// Runs ONLY for "/" (see matcher). On castslate.com, *.vercel.app and localhost it returns
// straight away and the request continues exactly as before (index.html). On a Premium
// member's own domain it hands "/" to api/member-site.js, which serves the same page with the
// actor's own link-preview tags. Any error: return nothing, so the normal page is served.
export const config = { matcher: "/" };

const OURS = /(^|\.)castslate\.com$|\.vercel\.app$|^localhost$|^127\.0\.0\.1$/;

export default function middleware(request) {
  try {
    const url = new URL(request.url);
    let host = String(request.headers.get("host") || url.hostname || "").toLowerCase().replace(/:\d+$/, "");
    if (OURS.test(host)) {
      // Testing hook, preview deployments only: ?cs_member_host=x.com acts like that member domain.
      const sim = url.searchParams.get("cs_member_host");
      if (!(sim && process.env.VERCEL_ENV === "preview")) return;
      host = sim.toLowerCase();
    }
    host = host.replace(/^www\./, "");
    if (!/^[a-z0-9.-]{3,253}$/.test(host)) return;
    const dest = new URL("/api/member-site", url);
    dest.searchParams.set("host", host);
    const ts = url.searchParams.get("test_slug");
    if (ts && process.env.VERCEL_ENV === "preview") dest.searchParams.set("test_slug", ts);
    return new Response(null, { headers: { "x-middleware-rewrite": dest.toString() } });
  } catch (_) {
    return;
  }
}
