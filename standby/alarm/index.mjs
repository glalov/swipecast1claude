// CastSlate crash alarm (Amazon Lambda "castslate-alarm", every minute). Plain requests, no page views.
// A failed check is tried again 15 s later; only a problem that is still there makes this run fail.
// Two failed runs in a row turn the CloudWatch alarm "CastSlate website check" on, which emails the owner
// once when it breaks and once when it works again. Setup: README.txt here.
const SITE = process.env.SITE || 'https://www.castslate.com';
const API = process.env.API || 'https://api.castslate.com';
const KEY = 'sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc'; // public: every page shows it
const WAIT = Number(process.env.RETRY_MS || 15000);
const UA = 'Mozilla/5.0 (compatible; CastSlate-site-check/1.0; +https://www.castslate.com)';

async function get(url, headers = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Cache-Control': 'no-cache', ...headers }, signal: AbortSignal.timeout(12000) });
  const body = await r.text();
  if (r.status !== 200) throw new Error('answered ' + r.status);
  return body;
}
const auth = { apikey: KEY, Authorization: 'Bearer ' + KEY };
const checks = {
  'Website': async () => { if (!(await get(SITE + '/')).includes('app.js')) throw new Error('page is broken'); },
  'Sign-in': () => get(API + '/auth/v1/health', { apikey: KEY }),
  'Database': async () => { if (!JSON.parse(await get(API + '/rest/v1/castings?select=id&limit=1', auth)).length) throw new Error('no castings'); },
};
async function run(names) {
  const bad = {};
  await Promise.all(names.map(async n => { try { await checks[n](); } catch (e) { bad[n] = e.name === 'TimeoutError' ? 'no answer' : e.message; } }));
  return bad;
}
export const handler = async () => {
  let bad = await run(Object.keys(checks));
  if (Object.keys(bad).length) { await new Promise(r => setTimeout(r, WAIT)); bad = await run(Object.keys(bad)); }
  const down = Object.entries(bad).map(([n, why]) => n + ': ' + why).join('; ');
  if (down) throw new Error('DOWN ' + down);
  return 'ok';
};
