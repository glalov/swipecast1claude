// Stand-in for Node's "fs" inside the Cloudflare Worker (wrangler.jsonc "alias": fs -> this file).
//
// The page functions in api/ were written for Vercel, where index.html etc. sit on disk next to them
// and are read with fs.readFileSync(). A Worker has no such disk. Before a page function runs,
// worker/node-adapter.js loads the HTML shells it needs from the site's own static files and puts
// them here; readFileSync() then answers by file name. Anything not loaded throws ENOENT, which every
// caller already handles (they try a few paths, then fall back).
const files = new Map();

export function _putFile(name, text) {
  files.set(name, text);
}

export function _hasFile(name) {
  return files.has(name);
}

export function readFileSync(p) {
  const name = String(p).split("/").pop();
  if (files.has(name)) return files.get(name);
  const e = new Error("ENOENT: no such file, open '" + p + "'");
  e.code = "ENOENT";
  throw e;
}

export function existsSync(p) {
  return files.has(String(p).split("/").pop());
}

export default { readFileSync, existsSync };
