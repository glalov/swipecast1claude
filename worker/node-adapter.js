// Runs a Vercel-style page function from api/ (module.exports = async (req, res) => ...) inside the
// Cloudflare Worker, unchanged. The same api/*.js files keep working on Vercel, so both hosts serve
// identical pages while the site moves.
//
// req: method, url, headers (lower-case keys), query (URL query + the route's own values, like a
//      Vercel rewrite), body (parsed JSON for JSON posts).
// res: statusCode, setHeader/getHeader/removeHeader, status(), json(), send(), end().
import { _putFile, _hasFile } from "./fs-shim.js";

// The HTML shells each function reads with fs.readFileSync (vercel.json "includeFiles").
// File name -> the path that serves it from the static files (html_handling serves /x as x.html).
const SHELL_PATHS = {
  "index.html": "/",
  "classes.html": "/classes.html",
  "events.html": "/events.html",
  "news.html": "/news.html",
  "blog.html": "/blog.html",
};

async function loadShells(env, names) {
  await Promise.all(names.map(async (name) => {
    if (_hasFile(name)) return; // a new deploy starts new isolates, so this never goes stale
    // html_handling would answer /x.html with a redirect to /x, so ask for what it would serve.
    const path = SHELL_PATHS[name] === "/" ? "/" : SHELL_PATHS[name].replace(/\.html$/, "");
    const r = await env.ASSETS.fetch(new Request("https://assets.local" + path));
    if (r.ok && (r.headers.get("content-type") || "").includes("text/html")) _putFile(name, await r.text());
  }));
}

export async function runNode(handler, request, env, { query = {}, shells = [] } = {}) {
  if (shells.length) await loadShells(env, shells);
  const url = new URL(request.url);
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const q = {};
  url.searchParams.forEach((v, k) => { q[k] = v; });
  Object.assign(q, query);
  let body;
  if (request.method === "POST" || request.method === "PUT" || request.method === "PATCH") {
    const text = await request.text();
    body = text;
    if ((headers["content-type"] || "").includes("application/json")) {
      try { body = JSON.parse(text); } catch (_) { body = text; }
    }
  }
  const req = { method: request.method === "HEAD" ? "GET" : request.method, url: url.pathname + url.search, headers, query: q, body, cookies: {} };

  return new Promise((resolve) => {
    const out = new Headers();
    let done = false;
    const finish = (payload) => {
      if (done) return;
      done = true;
      const status = res.statusCode || 200;
      const noBody = request.method === "HEAD" || status === 204 || status === 304 || payload == null;
      resolve(new Response(noBody ? null : payload, { status, headers: out }));
    };
    const res = {
      statusCode: 200,
      headersSent: false,
      setHeader(k, v) { out.set(k, Array.isArray(v) ? v.join(", ") : String(v)); return res; },
      getHeader(k) { return out.get(k); },
      removeHeader(k) { out.delete(k); },
      status(code) { res.statusCode = code; return res; },
      json(obj) {
        if (!out.has("content-type")) out.set("content-type", "application/json; charset=utf-8");
        finish(JSON.stringify(obj));
        return res;
      },
      send(b) {
        if (b != null && typeof b === "object" && !(b instanceof Uint8Array) && !(b instanceof ArrayBuffer)) return res.json(b);
        if (typeof b === "string" && !out.has("content-type")) out.set("content-type", "text/html; charset=utf-8");
        finish(b);
        return res;
      },
      redirect(a, b) {
        const [code, loc] = typeof a === "number" ? [a, b] : [307, a];
        res.statusCode = code;
        out.set("Location", loc);
        finish(null);
        return res;
      },
      write() { throw new Error("streaming responses are not supported here"); },
      end(b) { finish(b == null ? null : b); return res; },
    };
    Promise.resolve()
      .then(() => handler(req, res))
      .then(() => { if (!done) finish(null); })
      .catch((e) => {
        console.error("[page function]", url.pathname, e && e.message);
        if (!done) {
          done = true;
          resolve(new Response("Something went wrong. Please try again.", { status: 500, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }));
        }
      });
  });
}
