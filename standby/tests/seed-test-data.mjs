// Test accounts and one test casting on a STANDBY database (never the live one). Env: DATABASE_URL, SERVICE_ROLE_KEY.
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
const admin = createClient('http://localhost:8000', process.env.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const mk = async (email, meta) => {
  const { data, error } = await admin.auth.admin.createUser({ email, password: 'Standby-test-1!', email_confirm: true, user_metadata: meta });
  if (error && !/already/.test(error.message)) throw error;
  if (data?.user) return data.user.id;
  const l = await admin.auth.admin.listUsers(); return l.data.users.find(u => u.email === email).id;
};
const cd = await mk('standby-cd@example.test', { user_type: 'cd', full_name: 'Standby CD' });
const actor = await mk('standby-actor@example.test', { user_type: 'talent', full_name: 'Standby Actor', first_name: 'Standby', last_name: 'Actor' });
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("update profiles set user_type='cd', can_post_castings=true, display_name='Standby CD', company_name='Standby Productions', visible=true where id=$1", [cd]);
await db.query("update profiles set user_type='talent', display_name='Standby Actor', visible=true where id=$1", [actor]);
const cols = (await db.query("select column_name from information_schema.columns where table_schema='public' and table_name='castings'")).rows.map(r => r.column_name);
const c = { cd_id: cd, title: 'Standby Test Feature', description: 'A test casting on the standby.', status: 'open', published: true, slug: 'standby-test-feature', location: 'New York, NY' };
const keys = Object.keys(c).filter(k => cols.includes(k));
const r = await db.query(`insert into castings (${keys.join(',')}) values (${keys.map((_, i) => '$' + (i + 1)).join(',')}) on conflict do nothing returning id`, keys.map(k => c[k]));
const cid = r.rows[0]?.id || (await db.query("select id from castings where cd_id=$1 limit 1", [cd])).rows[0].id;
await db.query("insert into roles (casting_id, name) select $1, 'Lead - Maya' where not exists (select 1 from roles where casting_id=$1)", [cid]);
console.log('cd', cd, 'actor', actor, 'casting', cid, 'casting cols present', keys.join(','));
await db.end();
