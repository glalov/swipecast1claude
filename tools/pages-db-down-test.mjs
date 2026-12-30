// What Google gets from each server-made page when Supabase is fine, down, or has no such page.
// Run: node tools/pages-db-down-test.mjs   (reads the live public data; writes nothing)
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const real = globalThis.fetch; let mode = "ok";
globalThis.fetch = (u, o) => mode === "ok" ? real(u, o)
  : mode === "500" ? Promise.resolve(new Response('{"message":"x"}', { status: 500 }))
  : Promise.reject(new Error("no connection"));
console.error = () => {};
const H = Object.fromEntries(["blog", "lists", "landing", "casting-og", "sitemap"].map((n) => [n, require(`../api/${n}.js`)]));
const get = (h, query) => new Promise((done) => {
  const head = {}; const res = { statusCode: 200, setHeader(k, v) { head[k.toLowerCase()] = v; }, end(b) { done({ code: res.statusCode, head, body: b || "" }); } };
  H[h]({ query }, res);
});
let bad = 0; const ok = (n, c, x) => { console.log((c ? "ok   " : "FAIL ") + n + (c ? "" : "  " + JSON.stringify(x))); if (!c) bad++; };
const sm = await get("sitemap", {});
const urls = [...sm.body.matchAll(/<loc>https:\/\/www\.castslate\.com([^<]*)/g)].map((m) => m[1]);
const one = (p) => urls.find((u) => u.startsWith(p)).split("/")[2];
const P = [["blog", { slug: one("/blog/") }, `/blog/${one("/blog/")}`], ["lists", { kind: "classes", slug: one("/classes/") }, `/classes/${one("/classes/")}`],
  ["casting-og", { slug: one("/casting/") }, `/casting/${one("/casting/")}`], ["landing", { key: "film" }, "/casting-calls/film"],
  ["blog", {}, "/blog"], ["lists", { kind: "classes" }, "/classes"], ["lists", { kind: "events" }, "/events"], ["lists", { kind: "news" }, "/news"]];
ok(`sitemap lists ${urls.length} pages`, sm.code === 200 && urls.length > 60, sm.code);
await Promise.all(P.map(async ([h, q, url]) => { const r = await get(h, q); ok(`normal: ${url} 200, own address`, r.code === 200 && r.body.includes(`rel="canonical" href="https://www.castslate.com${url}"`) && /s-maxage=600/.test(r.head["cache-control"]), [r.code, r.head]); }));
for (const [h, q, to] of [["blog", { slug: "no-such-post-x" }, "/blog"], ["lists", { kind: "classes", slug: "no-such-class-x" }, "/classes"], ["landing", { key: "no-such-page-x" }, "/browse-castings"]]) {
  const r = await get(h, q); ok(`really missing: still sent to ${to}`, r.code === 301 && r.head.location === to, [r.code, r.head]); }
for (mode of ["500", "gone"]) {
  for (const [h, q, url] of [...P, ["landing", { key: "agent-made-page" }, "/casting-calls/agent-made-page"]]) {
    const r = await get(h, q);
    ok(`database ${mode}: ${url} says try later, page still loads, not stored`, r.code === 503 && !r.head.location && r.head["retry-after"] && r.head["cache-control"] === "no-store" && r.body.includes('<div id="root">') && /app\.js\?v=/.test(r.body), [r.code, r.head]);
  }
  const s = await get("sitemap", {}); ok(`database ${mode}: sitemap says try later`, s.code === 503 && !s.body.includes("<urlset"), s.code);
}
process.exit(bad ? 1 : 0);
