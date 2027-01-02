// The standby's stand-in for two Supabase features Neon doesn't have:
//   1. pg_cron: every minute, run the jobs in cron.job whose schedule is due (times in UTC,
//      as on Supabase), and log each run in cron.job_run_details.
//   2. pg_net: send the web requests the database queued with net.http_post/http_get.
//      Requests to the old Supabase address go to the standby API instead, signed with the
//      standby's server key.

const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

function fieldMatches(spec, value, [lo, hi]) {
  return spec.split(',').some((part) => {
    let [range, step] = part.split('/');
    step = step ? Number(step) : 1;
    let a, b;
    if (range === '*') { a = lo; b = hi; }
    else if (range.includes('-')) { [a, b] = range.split('-').map(Number); }
    else { a = Number(range); b = step > 1 ? hi : a; }
    if (Number.isNaN(a) || Number.isNaN(b)) return false;
    if (value < a || value > b) return false;
    return (value - a) % step === 0;
  });
}

export function cronDue(schedule, date) {
  const f = schedule.trim().split(/\s+/);
  if (f.length !== 5) return false;
  const v = [date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCDay()];
  const dow = f[4].replace(/\b7\b/g, '0');
  const domStar = f[2] === '*', dowStar = dow === '*';
  const base = fieldMatches(f[0], v[0], FIELD_RANGES[0]) && fieldMatches(f[1], v[1], FIELD_RANGES[1]) &&
    fieldMatches(f[3], v[3], FIELD_RANGES[3]);
  if (!base) return false;
  // Standard cron: when both day fields are set, either one matching is enough.
  if (domStar || dowStar) return fieldMatches(f[2], v[2], FIELD_RANGES[2]) && fieldMatches(dow, v[4], FIELD_RANGES[4]);
  return fieldMatches(f[2], v[2], FIELD_RANGES[2]) || fieldMatches(dow, v[4], FIELD_RANGES[4]);
}

export async function runDueJobs(db, now = new Date()) {
  const minute = new Date(Math.floor(now.getTime() / 60000) * 60000);
  // Each minute runs once, even if two dispatchers run or one retries.
  await db.query('create table if not exists cron.dispatcher_runs (minute timestamptz primary key, ran_at timestamptz not null default now())');
  const claim = await db.query('insert into cron.dispatcher_runs (minute) values ($1) on conflict do nothing returning minute', [minute]);
  if (!claim.rowCount) return { skipped: 'already ran this minute' };
  await db.query("delete from cron.dispatcher_runs where minute < now() - interval '2 days'");
  const jobs = (await db.query('select jobid, jobname, schedule, command from cron.job where active order by jobid')).rows;
  const ran = [];
  for (const j of jobs) {
    if (!cronDue(j.schedule, minute)) continue;
    const start = new Date();
    let status = 'succeeded', message = '';
    try {
      await db.query("set statement_timeout = '120s'");
      const r = await db.query(j.command);
      message = `${r.command ?? ''} ${r.rowCount ?? ''}`.trim();
    } catch (e) {
      status = 'failed'; message = String(e.message).slice(0, 500);
    } finally {
      await db.query("set statement_timeout = default").catch(() => {});
    }
    await db.query(
      'insert into cron.job_run_details (jobid, database, username, command, status, return_message, start_time, end_time) values ($1, current_database(), current_user, $2, $3, $4, $5, now())',
      [j.jobid, j.command, status, message, start]);
    ran.push({ job: j.jobname, status, message });
  }
  return { ran };
}

export async function drainQueue(db, env, { limit = 40 } = {}) {
  const oldBase = (env.OLD_SUPABASE_URL || '').replace(/\/$/, '');
  const apiBase = (env.API_BASE_URL || '').replace(/\/$/, '');
  const rows = (await db.query(
    `update net.http_request_queue q set attempts = attempts + 1
       where id in (select id from net.http_request_queue where sent_at is null and attempts < 5
                    order by id limit $1 for update skip locked)
     returning id, method, url, headers, body, timeout_milliseconds`, [limit])).rows;
  const results = [];
  for (const r of rows) {
    let url = r.url;
    const headers = { ...(r.headers || {}) };
    if (oldBase && apiBase && url.startsWith(oldBase + '/')) {
      url = apiBase + url.slice(oldBase.length);
      // The old project's keys mean nothing to the standby; use the standby's server key.
      for (const k of Object.keys(headers)) {
        const lk = k.toLowerCase();
        if ((lk === 'authorization' && /^Bearer\s+(ey|sb_)/i.test(headers[k])) || (lk === 'apikey')) delete headers[k];
      }
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) headers.Authorization = `Bearer ${env.SERVICE_ROLE_KEY}`;
      headers.apikey = env.SERVICE_ROLE_KEY;
    }
    let status = null, error = null;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), Math.max(r.timeout_milliseconds || 5000, 30000));
      const res = await fetch(url, {
        method: r.method, headers,
        body: r.method === 'GET' || r.body == null ? undefined : JSON.stringify(r.body),
        signal: ctl.signal,
      });
      clearTimeout(t);
      status = res.status;
      await res.arrayBuffer().catch(() => {});
    } catch (e) { error = String(e.message || e).slice(0, 300); }
    const done = status !== null && status < 500;
    await db.query('update net.http_request_queue set sent_at = case when $2 then now() else sent_at end, status_code = $3, error = $4 where id = $1',
      [r.id, done, status, error]);
    results.push({ id: r.id, url: url.replace(/\?.*$/, ''), status, error });
  }
  // Keep a week of history.
  await db.query("delete from net.http_request_queue where sent_at < now() - interval '7 days'");
  return { sent: results };
}
