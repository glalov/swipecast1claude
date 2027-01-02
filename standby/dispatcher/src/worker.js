// Cloudflare Worker for the standby: a cron trigger every minute runs due jobs and sends
// queued requests. Needs the Neon connection (Hyperdrive binding DB, or secret DATABASE_URL),
// secrets SERVICE_ROLE_KEY, and vars API_BASE_URL and OLD_SUPABASE_URL.
import { Client } from 'pg';
import { runDueJobs, drainQueue } from './core.js';

async function withDb(env, fn) {
  const db = new Client({ connectionString: env.DB?.connectionString || env.DATABASE_URL });
  await db.connect();
  try { return await fn(db); } finally { await db.end(); }
}

export default {
  async scheduled(event, env, ctx) {
    if (env.STANDBY_ACTIVE !== 'true') return; // stays idle until the switch
    ctx.waitUntil(withDb(env, async (db) => {
      const jobs = await runDueJobs(db, new Date(event.scheduledTime));
      const net = await drainQueue(db, env);
      console.log(JSON.stringify({ jobs, net }));
    }));
  },
  async fetch(req, env) {
    // Admin-only "send the queue now" endpoint, used after a sign-up so welcome emails don't wait a minute.
    const u = new URL(req.url);
    if (u.pathname !== '/drain' || req.headers.get('authorization') !== `Bearer ${env.DISPATCH_SECRET}`) return new Response('not found', { status: 404 });
    return Response.json(await withDb(env, (db) => drainQueue(db, env)));
  },
};
