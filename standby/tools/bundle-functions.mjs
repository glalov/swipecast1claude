// Builds each server function into one self-contained file for the standby's function
// runner, so it needs nothing from npm, esm.sh, deno.land or jsr.io when it starts.
// Usage: node tools/bundle-functions.mjs <src dir>[,<src dir>...] <out dir> <standby>/compat
// (repo supabase/functions plus standby/extra-functions for functions deployed but not in the repo)
// Run from a folder whose node_modules has esbuild and the packages the functions import.
import { build } from 'esbuild';
import { readdirSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { builtinModules } from 'node:module';

const [srcList, outArg, compatArg] = process.argv.slice(2);
const srcs = srcList.split(',').map((p) => resolve(p)), out = resolve(outArg), compatDir = resolve(compatArg);
const MAP = [
  [/^npm:@supabase\/supabase-js@[^/]*/, '@supabase/supabase-js'],
  [/^jsr:@supabase\/supabase-js@[^/]*/, '@supabase/supabase-js'],
  [/^npm:@aws-sdk\/client-s3@[^/]*/, '@aws-sdk/client-s3'],
  [/^npm:aws4fetch@[^/]*/, 'aws4fetch'],
  [/^npm:stripe@[^/]*/, 'stripe'],
  [/^npm:@vercel\/og@[^/]*/, '@vercel/og'],
  [/^jsr:@std\/encoding@[^/]*/, '@jsr/std__encoding'],
  [/^https:\/\/esm\.sh\/@supabase\/supabase-js@[^/]*/, '@supabase/supabase-js'],
  [/^https:\/\/esm\.sh\/aws4fetch@[^/]*/, 'aws4fetch'],
];
const compat = {
  'https://deno.land/std@0.208.0/http/server.ts': join(compatDir, 'std-http-server.ts'),
  'https://deno.land/std@0.208.0/encoding/base64.ts': join(compatDir, 'std-base64.ts'),
};
const remap = {
  name: 'remap',
  setup(b) {
    b.onResolve({ filter: /^jsr:@supabase\/functions-js\/edge-runtime\.d\.ts$/ }, () => ({ path: 'empty', namespace: 'empty' }));
    b.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: '' }));
    b.onResolve({ filter: /^https:\/\/deno\.land\// }, (a) => compat[a.path] ? { path: compat[a.path] } : { errors: [{ text: 'no local copy for ' + a.path }] });
    b.onResolve({ filter: /^(npm:|jsr:|https:\/\/esm\.sh\/)/ }, async (a) => {
      for (const [re, to] of MAP) if (re.test(a.path)) {
        const r = await b.resolve(a.path.replace(re, to), { kind: a.kind, resolveDir: process.cwd() });
        return r;
      }
      return { errors: [{ text: 'no mapping for ' + a.path }] };
    });
  },
};
// The email switch (Resend calls go to Amazon SES). On Supabase each function's one-line wrapper
// adds it; here it is added to every function, with the function's name for the admin email log.
const shimName = {
  name: 'shim-name',
  setup(b) {
    b.onLoad({ filter: /_shared\/ses-shim\.ts$/ }, (a) => {
      const src = readFileSync(a.path, 'utf8'), out = src.replace(/^const FN = .*$/m, 'const FN: string | null = (globalThis as any).__csFn ?? null;');
      return out === src ? { errors: [{ text: 'ses-shim: FN line not found' }] } : { contents: out, loader: 'ts' };
    });
  },
};
// Links inside emails (unsubscribe, confirm) must open from anywhere, so they use the public
// address; everything else keeps talking to the database over this server's own network.
const publicLinks = {
  name: 'public-links',
  setup(b) {
    b.onLoad({ filter: /\/(index|deployed)\.ts$/ }, (a) => {
      if (a.path.includes('node_modules')) return null;
      const src = readFileSync(a.path, 'utf8');
      return { contents: src.replace(/^(const (?:UNSUB_BASE|FN_BASE|SUB_FN|FN_URL)\s*=\s*`)\$\{SUPABASE_URL\}(\/functions\/v1\/)/gm, '$1https://api.castslate.com$2'), loader: 'ts' };
    });
  },
};
const external = [...builtinModules, ...builtinModules.map((m) => 'node:' + m)];
let ok = 0, failed = [];
for (const src of srcs) for (const name of readdirSync(src)) {
  const entry = join(src, name, 'index.ts');
  if (name.startsWith('_') || name === 'main' || !existsSync(entry)) continue;
  // premium-upsell: the live version is deployed.ts (index.ts there is an unshipped draft).
  const live = existsSync(join(src, name, 'deployed.ts')) ? join(src, name, 'deployed.ts') : entry;
  const shim = join(srcs[0], '_shared', 'ses-shim.ts');
  const start = [join(compatDir, 'outside-guard.ts'), shim, live].map((p) => `import ${JSON.stringify(p)};`).join('\n');
  try {
    mkdirSync(join(out, name), { recursive: true });
    await build({
      stdin: { contents: start, resolveDir: join(src, name), loader: 'ts', sourcefile: 'start.ts' }, bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
      conditions: ['deno', 'worker', 'browser', 'import', 'module', 'default'], mainFields: ['browser', 'module', 'main'],
      outfile: join(out, name, 'index.js'), plugins: [remap, shimName, publicLinks], external, logLevel: 'silent',
      banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url); globalThis.global ??= globalThis; globalThis.__csFn = ' + JSON.stringify(name) + ';' },
      loader: { '.ttf': 'binary', '.woff': 'binary', '.png': 'binary', '.jpg': 'binary', '.wasm': 'binary' },
    });
    ok++;
  } catch (e) { failed.push(name + ': ' + String(e.message).split('\n').slice(0, 3).join(' ')); }
}
console.log(`Bundled ${ok} functions`);
if (failed.length) { console.log('Failed:\n' + failed.join('\n')); process.exit(1); }
