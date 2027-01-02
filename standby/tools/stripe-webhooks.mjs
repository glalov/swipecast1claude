// At the switch: Stripe's payment notices for this server, made by the server itself with its own
// Stripe key, so the signing secret is never seen by anyone. Run by sync.sh (and, with "test",
// by the rehearsal, which makes one switched-off notice address and removes it again).
//   node stripe-webhooks.mjs <file to add STRIPE_WEBHOOK_SECRET to> | test
// Copies the event list and API version from the two addresses at the old server, which stay as
// they are. Safe to repeat: an address made earlier, with its secret saved, is left alone.
import Stripe from 'stripe';
import { appendFileSync, readFileSync } from 'node:fs';
const stripe = new Stripe(process.env.STRIPE_KEY), arg = process.argv[2];
const OLD = 'https://mvqhqbjjvgkftninjcby.supabase.co/functions/v1/', NEW = 'https://api.castslate.com/functions/v1/';
const all = (await stripe.webhookEndpoints.list({ limit: 100 })).data;
const make = async (fn, url) => {
  const old = all.find((w) => w.url === OLD + fn); if (!old) throw new Error('no ' + fn + ' address at the old server');
  return stripe.webhookEndpoints.create({ url, enabled_events: old.enabled_events, ...(old.api_version ? { api_version: old.api_version } : {}), description: 'CastSlate server: ' + fn });
};
if (arg === 'test') {
  const w = await make('stripe-webhook', NEW + 'rehearsal-only');
  try { if (!/^whsec_/.test(w.secret || '')) throw new Error('no signing secret came back'); if (!all.some((x) => x.url === OLD + 'dispute-radar')) throw new Error('no dispute-radar address'); }
  finally { await stripe.webhookEndpoints.del(w.id); }
  console.log('ok, ' + w.enabled_events.length + ' kinds of payment notice');
} else {
  const saved = /^STRIPE_WEBHOOK_SECRET=whsec_/m.test(readFileSync(arg, 'utf8'));
  const here = all.find((w) => w.url === NEW + 'stripe-webhook');
  if (!(here && saved)) {
    if (here) await stripe.webhookEndpoints.del(here.id); // made earlier but its secret was not saved
    const w = await make('stripe-webhook', NEW + 'stripe-webhook'); appendFileSync(arg, 'STRIPE_WEBHOOK_SECRET=' + w.secret + '\n');
  }
  if (!all.some((w) => w.url === NEW + 'dispute-radar')) await make('dispute-radar', NEW + 'dispute-radar');
  console.log('payment notices ready');
}
