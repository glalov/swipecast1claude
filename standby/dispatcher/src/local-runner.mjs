// Runs the dispatcher against a local or Neon database every minute (rehearsals, or a
// stand-in if the Cloudflare cron isn't set up). Env: DATABASE_URL, SERVICE_ROLE_KEY,
// API_BASE_URL, OLD_SUPABASE_URL. Add --once to run one round.
import pg from 'pg';
import { runDueJobs, drainQueue } from './core.js';
const env = process.env;
async function round() {
  const db = new pg.Client({ connectionString: env.DATABASE_URL });
  await db.connect();
  try {
    const jobs = await runDueJobs(db, new Date());
    const net = await drainQueue(db, env);
    console.log(new Date().toISOString(), JSON.stringify({ jobs, net }));
  } finally { await db.end(); }
}
if (process.argv.includes('--once')) await round();
else { await round(); setInterval(() => round().catch((e) => console.error(e.message)), 60_000); }
