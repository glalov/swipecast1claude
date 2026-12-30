-- 2026-12-20: hourly roles carry hours per day, weekly roles carry weeks (role pay box).
alter table public.roles
  add column if not exists est_hours numeric check (est_hours is null or (est_hours > 0 and est_hours <= 24)),
  add column if not exists est_weeks numeric check (est_weeks is null or (est_weeks > 0 and est_weeks <= 104));
grant select, insert, update (est_hours, est_weeks) on public.roles to anon, authenticated;
grant all (est_hours, est_weeks) on public.roles to service_role;
