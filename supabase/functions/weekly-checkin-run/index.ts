// weekly-checkin-run — generates the actor "career note" for every eligible premium
// talent (message_type='weekly_actor_checkin'); in-app only. The function name, the
// message_type and the logs table all keep "weekly" in them because the cron job, the
// admin screen and every existing row key off those identifiers — but the NOTE IS
// MONTHLY as of 2026-09-23.
//
// Why it changed: as a weekly note it had nothing new to say. Open rate fell from 31%
// on an actor's first note to 12% by their seventh, only 5.2% ever acted on the task,
// and the same task came round again within four weeks (Sep 14 and Sep 21 2026 were
// byte-identical). The note was SCHEDULED rather than triggered, so on a quiet week
// with a finished profile the model had to manufacture significance and just
// re-described the profile back at them.
//
// The three structural fixes:
//   1. MONTHLY, on each actor's own anniversary day — the day of the month they signed
//      up — not a fixed calendar date. Everyone receiving it on the 1st reads as a
//      batch mailout, which is the opposite of what this is for. A 28-day floor is
//      enforced besides, so no actor can ever get two in a month.
//   2. The THEME is chosen HERE, in code, excluding the ones used in their last six
//      notes. Asking the model not to repeat itself does not work: it was handed the
//      previous tasks and sent an identical one anyway. The model writes; it does not
//      decide what to write about.
//   3. The facts are NUMBERS from the actor's real month — submissions, decisions
//      received, auditions booked, saved roles about to close — not adjectives about
//      their profile. Numbers change month to month. "Your profile is complete" does not.
// casting_lane was dropped: it is a fixed attribute of the actor, and regenerating it
// every send produced fourteen reshuffles of the same sentence.
//
// NO FALLBACK IS EVER DELIVERED: if the AI cannot produce a real grounded note for a
// talent, that talent is SKIPPED (not messaged, not logged) and counted as `deferred`
// so a later run / the drain cron retries them. Members only ever receive a real note.
//
// NEVER REMIND A MEMBER THEY ARE PAYING, AND NEVER COMMENT ON THEIR ABSENCE. A note
// that opens with "it's been a while since you logged in" turns a quiet month into a
// cancellation — it makes the member weigh the subscription instead of reading the
// advice. This is enforced in three places: the login signal is not collected at all,
// the system prompt forbids the whole topic, and normalize() hard-rejects any note that
// slips through (rejected => deferred => retried, same as any other bad note).
// NOTE FOR FUTURE WORK: this is also why there is no "it was a quiet month" theme. The
// guard cannot tell "you submitted to nothing" from "you have been absent", and the
// product rule wins. Quiet months get an evergreen craft theme instead.
//
// Each invocation processes at most MAX_PER_RUN talents so it always finishes well under
// the edge wall-clock limit (no mid-run kill => no risk of a message without its log =>
// no duplicates). The daily drain cron re-runs to pick up the rest until all are done.
//
// WRITTEN AHEAD (owner 2026-11-25, no paid Gemini): POST {secret, action:"prepare", days?:10}
// queues one manager_note_drafts row per member whose note day falls in the next `days`
// days — the month's facts, the code-chosen theme and the writing rules. A weekly scheduled
// Claude task (desktop app, owner's plan) writes `content` for each row. On the member's day
// the send below uses that written note; if there is none the member is deferred.
//
// PERSONAL + FACT-CHECKED (owner 2026-12-29): notes are written from the member's own
// photos, bio, skills, the roles they went for and open roles that fit them. A note can only
// be saved through public.save_manager_note(), which checks every number, title and
// recommended role against `facts` and sets checked_at. This function sends ONLY checked
// drafts, re-checks them on the day (manager_note_stale) and has no unchecked AI fallback.
// This repo is PUBLIC: never put a real member's details in this file.
//
// verify_jwt=false; caller must POST {secret} (pg_cron) or an admin/super_admin Bearer JWT.
// TEST MODE:  POST {secret, only_talent_id} — process just that talent, bypass gates, return `sample`.
// DRY RUN:    POST {secret, dry_run:true, limit?:n} — generate but DO NOT write; return preview.
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL  = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY   = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MEMBER_COLS = "id,display_name,headshot_url,bio,training,credits,skills,languages,accents,gender,open_to_role_genders,age_play_min,age_play_max,resume_url,reel_url,video_links,additional_photos,union_status,location,created_at";
const MAX_PER_RUN = 8;     // talents processed per invocation (drain cron handles overflow)

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const CTA_LABELS: Record<string, string> = {
  profile: "Complete My Profile",
  media: "Add a Reel or Clip",
  resume: "Upload My Resume",
  skills: "Add My Skills",
  bio: "Write My Bio",
  photos: "Add Photos",
  castings: "Browse Casting Calls",
};
const ALLOWED_CTA = Object.keys(CTA_LABELS);

// Last line of defence for the "never mention the subscription or their absence" rule.
// Deliberately narrow so ordinary acting language survives: "paid gig", "non-paying
// student film" and "plan to submit" are all normal and must NOT trip this.
const BANNED_NOTE_PATTERNS: RegExp[] = [
  // the subscription itself
  /\b(subscription|subscriber|membership|premium\s+(member|plan|account)|billing|billed|invoice|renew(al|s|ed|ing)?)\b/i,
  /\byour\s+(plan|account|premium)\b/i,
  /\$\s?\d+(\.\d+)?\s*(\/|per\s+)?(mo|month|yr|year)\b/i,
  /\b(worth|value)\s+(it|the\s+(money|price|cost))\b/i,
  /\bget(ting)?\s+(the\s+most|your\s+money)\b/i,
  // attendance / dormancy — no legitimate use in a career note
  /\blog(ged|ging)?[\s-]?(in|on)\b/i,
  /\bsign(ed|ing)?[\s-]?in\b/i,
  /\bsince\s+you\s+(last|were)\b/i,
  /\bwelcome\s+back\b/i,
  /\b(been\s+)?(inactive|dormant|absent)\b/i,
  /\bhaven'?t\s+(seen|heard\s+from)\s+you\b/i,
  /\bit'?s\s+been\s+a\s+(while|minute|week|month)\b/i,
  /\b(quiet|slow)\s+(week|month|couple|few|lately)\b/i,
  /\byou'?ve\s+been\s+(away|quiet|off)\b/i,
];

function violatesBannedTopics(c: Record<string, string>): string | null {
  const joined = [c.headline, c.note, c.doing_well, c.task, c.cta_label].join(" \n ");
  for (const re of BANNED_NOTE_PATTERNS) {
    const m = joined.match(re);
    if (m) return m[0];
  }
  return null;
}

// deno-lint-ignore no-explicit-any
function profileFlags(t: any) {
  const skills = Array.isArray(t.skills) ? t.skills : [];
  const vids = Array.isArray(t.video_links) ? t.video_links : [];
  const photos = Array.isArray(t.additional_photos) ? t.additional_photos : [];
  const bioLen = (t.bio || "").trim().length;
  const hasHeadshot = !!t.headshot_url;
  const hasBio = bioLen > 40;
  const hasSkills = skills.length >= 2;
  const hasResume = !!t.resume_url;
  const hasReel = !!(t.reel_url || vids.length > 0);
  const hasPhotos = photos.length >= 2;
  return {
    hasHeadshot, hasBio, hasSkills, hasResume, hasReel, hasPhotos,
    skillsCount: skills.length, photosCount: photos.length, bioLen,
    union: t.union_status || "", location: t.location || "",
    completed: [hasHeadshot, hasBio, hasSkills, hasResume, hasReel].filter(Boolean).length,
  };
}

// The logs table keys uniqueness on (talent_id, week_start); that column now holds the
// first of the month the note belongs to, so the existing unique index gives us "one
// note per actor per month" for free without a rename or a backfill.
function monthKeyUTC(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

// An actor's note lands on the day of the month they signed up. Someone who joined on
// the 31st gets it on the last day of a short month rather than being skipped entirely.
function isAnniversaryToday(createdAt: string | null): boolean {
  if (!createdAt) return false;
  const c = new Date(createdAt);
  if (isNaN(c.getTime())) return false;
  const now = new Date();
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const anchor = Math.min(c.getUTCDate(), daysInMonth);
  return now.getUTCDate() === anchor;
}

function changedSince(prev: Record<string, unknown> | null, cur: ReturnType<typeof profileFlags>): string[] {
  if (!prev) return [];
  const out: string[] = [];
  const keys: [string, string][] = [
    ["hasHeadshot", "added a headshot"], ["hasBio", "added or expanded their bio"],
    ["hasSkills", "added skills"], ["hasResume", "uploaded a resume"],
    ["hasReel", "added a reel/video"], ["hasPhotos", "added more photos"],
  ];
  for (const [k, label] of keys) {
    if (!prev[k] && (cur as Record<string, unknown>)[k]) out.push(label);
  }
  return out;
}

// ─── Editorial themes ────────────────────────────────────────────────────────────
// The run picks ONE per actor, skipping any used in their last six notes, and tells the
// model to write about that and nothing else. This is the repeat-protection, and it
// lives here rather than in the prompt because the prompt version provably failed.
// `when` gates a theme to months where it is actually true, so we never congratulate an
// actor on submissions they did not make.
type Stats = {
  submissions: number; decisions: number; shortlists: number; holds: number;
  auditions: number; savedOpen: number; savedClosingSoon: number; newMatching: number;
  missing: string[]; monthsActive: number;
  photos: number; outsideAge: number; openFits: number; hasStory: boolean;
};
const THEMES: { id: string; brief: string; when: (s: Stats) => boolean }[] = [
  { id: "what_answered", when: (s) => s.shortlists > 0,
    brief: "Casting shortlisted them for a specific role. Say what that role has in common with the rest of what they do, or how it differs from what they usually go for, and point them at more of it." },
  { id: "photo_fit", when: (s) => s.photos >= 2 && s.submissions >= 3,
    brief: "Compare their photos with the roles they actually went for. Name the photo that suits those roles, or the look that is missing from the set." },
  { id: "role_choice", when: (s) => s.submissions >= 4,
    brief: "Look at the kind of roles they went for (leads, supporting, background; tone; type of project). Name the pattern you see and the one kind of role worth adding." },
  { id: "age_range", when: (s) => s.outsideAge >= 3 && s.outsideAge * 4 >= s.submissions,
    brief: "Several submissions were for roles outside the age range on their profile. Say it kindly with the real number, and point them at roles inside it, or at updating the range if it is wrong." },
  { id: "hidden_strength", when: (s) => s.hasStory,
    brief: "One real thing in their bio, training, skills or languages that their photos, clips or role choices do not show yet. Name it and say how to make casting see it." },
  { id: "open_role_fit", when: (s) => s.openFits > 0,
    brief: "One role in open_roles that suits them for a specific, real reason. Say why them, and exactly what the casting asks for." },
  { id: "photo_read", when: (s) => s.photos >= 1,
    brief: "How their main photo reads to a casting director in the first two seconds, what kind of part that suits, and one thing to add or swap." },
  { id: "audition_prep", when: (s) => s.auditions > 0,
    brief: "They have an audition coming up. Give one concrete piece of preparation advice that fits that project." },
  { id: "saved_not_submitted", when: (s) => s.savedOpen > 0,
    brief: "They saved roles and have not submitted to them. Pick the one that suits them best and say why. Do not scold." },
  { id: "profile_gap", when: (s) => s.missing.length > 0,
    brief: "One specific thing is missing from their profile. Tie it to something real about THEM: what they have done that casting cannot see without it." },
];
// Deterministic per actor so two people in the same state do not get the same note, and
// so re-running the same month reproduces the same choice.
function hashStr(x: string): number {
  let h = 0; for (let i = 0; i < x.length; i++) h = (h * 31 + x.charCodeAt(i)) >>> 0;
  return h;
}
function pickTheme(stats: Stats, recent: string[], seed: string) {
  const recentSet = new Set(recent);
  const eligible = THEMES.filter((t) => t.when(stats) && !recentSet.has(t.id));
  // Everything used recently? Fall back to anything valid rather than sending nothing.
  const pool = eligible.length ? eligible : THEMES.filter((t) => t.when(stats));
  const final = pool.length ? pool : THEMES.filter((t) => t.id === "photo_read");
  const i = hashStr(seed) % final.length;
  // The writer may use the backup when the first subject has too little real material.
  const others = pool.filter((t) => t.id !== final[i].id);
  return { ...final[i], backup: others.length ? others[hashStr(seed + "b") % others.length] : null };
}

const SYSTEM_PROMPT =
  "You are this actor's manager: someone who has cast for years, has looked at their photos and read their bio, and is telling them the one thing you noticed. " +
  "Short, plain, warm, direct. If the note could be sent to another actor by changing the name, it is wrong: write a different one.\n" +
  "WHAT MAKES IT PERSONAL:\n" +
  "- Build it on a real link or mismatch between two things in FACTS: their photos and the roles they went for, a skill and an open role, the one role that answered and all the others.\n" +
  "- Use a detail only this actor has: a role name and what that character is like, a line from the bio, what a particular photo shows.\n" +
  "- Write about this_months_theme. If it has too little real material, use backup_theme. One subject only.\n" +
  "ACCURACY (most important):\n" +
  "- Use ONLY the facts in the JSON and what you can see in the photos. Never guess credits, skills, languages, numbers or reasons why casting did something. When unsure, leave it out.\n" +
  "- Only talk about photos you have opened. Count them before you give a number.\n" +
  "- Numbers cover the 30 days before the note was written, and the note arrives some days later. So write 'I looked at your last 14 submissions', never 'you sent 14 this month'.\n" +
  "- A role you recommend must be in open_roles. Say everything it still needs from them (still_need, asks_for). Never recommend a role that needs a language, skill or look the profile does not show.\n" +
  "- If they already submitted for a role, say so; never tell them to go for it.\n" +
  "- What a photo suits is your opinion. Say it like one ('reads', 'I'd use'), not as a fact.\n" +
  "TALKING ABOUT PHOTOS: expression, clothes, setting, light, mood and the parts it suits. NEVER weight, body shape, race, ethnicity, skin, health, exact age, or how attractive they are.\n" +
  "NEVER MENTION (breaking any of these makes the note unusable):\n" +
  "- Subscription, membership, premium, plan, billing, price, renewal or value for money.\n" +
  "- Logging in, how long since anything, being away, quiet or inactive, quiet or slow months, 'welcome back', or that they sent no submissions.\n" +
  "- Guilt, pressure, scolding, or any promise that a step will get them a role.\n" +
  "SOUND HUMAN: contractions, short sentences, simple words. No emojis, no markdown, American English. Never 'this week' or 'weekly'. " +
  "Never: journey, landscape, elevate, leverage, unlock, showcase, brand, branding, narrative, archetype, 'as an actor', 'remember,', 'keep in mind', 'when it comes to'.\n" +
  "TWO EXAMPLES OF THE STYLE (invented people, never reuse their facts or wording):\n" +
  '- headline "Your photo is selling the wrong part". note "Your main photo is the friendly one, Ana: striped shirt, big smile. It\'s right for the cafe owner and the presenter. But nine of your last 20 submissions were for people like Vera, who hasn\'t slept and trusts nobody. The photo by the window is much closer to her." doing_well "You have two clearly different looks." task "Use the window photo for your next drama."\n' +
  '- headline "Put the violin in the picture". note "You\'ve played violin since you were six, and it\'s the last word in your bio, Tom. None of your five photos show it. There\'s a street musician open right now, and they ask for a phone clip of you playing." doing_well "Your outdoor portrait is calm and clear." task "Film one minute of you playing, then submit for the street musician."\n' +
  "OUTPUT: a JSON object with exactly these string keys: headline, note, doing_well, task, cta_label, cta_action\n" +
  "- headline: 3-8 words, the point of the note, no name, no full stop.\n" +
  "- note: 2-4 short sentences, at most 420 characters, using their first name once.\n" +
  "- doing_well: one short, true, specific thing. Never invented praise.\n" +
  "- task: ONE thing they can finish this month, one short sentence.\n" +
  "- cta_action: exactly one of " + JSON.stringify(ALLOWED_CTA) + ", matching the task (castings = submitting).\n" +
  "- cta_label: 2-4 words matching the task.";

// deno-lint-ignore no-explicit-any
function normalize(parsed: any): Record<string, string> | null {
  if (!parsed) return null;
  // needs_attention belongs to the older notes; the personal ones have a headline instead.
  const need = ["headline", "note", "doing_well", "task"];
  for (const k of need) if (!parsed[k] || typeof parsed[k] !== "string" || !parsed[k].trim()) return null;
  let cta = String(parsed.cta_action || "").toLowerCase();
  if (!ALLOWED_CTA.includes(cta)) cta = "castings";
  const label = (typeof parsed.cta_label === "string" && parsed.cta_label.trim()) ? parsed.cta_label.trim() : CTA_LABELS[cta];
  const out = {
    headline: parsed.headline, note: parsed.note, doing_well: parsed.doing_well,
    task: parsed.task, cta_label: label, cta_action: cta,
  };
  // Reject rather than deliver: a note that mentions billing or absence is worse than
  // no note at all. Treated exactly like a failed generation => deferred => retried.
  const bad = violatesBannedTopics(out);
  if (bad) { console.error("[checkin] rejected note, banned topic:", JSON.stringify(bad)); return null; }
  return out;
}

type NoteInput = {
  // deno-lint-ignore no-explicit-any
  t: any; flags: ReturnType<typeof profileFlags>; changes: string[];
  stats: Stats; theme: ReturnType<typeof pickTheme>;
  // deno-lint-ignore no-explicit-any
  roles: any[]; openRoles: any[]; savedTitles: string[];
};
const clip = (x: unknown, n: number) => { const v = String(x ?? "").replace(/\s+/g, " ").trim(); return v.length > n ? v.slice(0, n) + "..." : v; };
// deno-lint-ignore no-explicit-any
const photoUrls = (t: any): string[] => [...new Set([t.headshot_url, ...(Array.isArray(t.additional_photos) ? t.additional_photos : [])].filter(Boolean) as string[])];

function ageSpan(x: unknown): [number, number] | null {
  const v = String(x ?? "").trim();
  let m = v.match(/^(\d{1,2})\s*[-\u2013]\s*(\d{1,2})/);
  if (m) return [Number(m[1]), Number(m[2])];
  m = v.match(/^(\d{1,2})\s*\+/);
  return m ? [Number(m[1]), 99] : null;
}
// New York and Los Angeles are written many ways ("NYC", "Bronx, New York", "Bushwick, Brooklyn").
function area(loc: unknown): string {
  const v = String(loc ?? "").toLowerCase();
  if (/new york|\bny\b|\bnyc\b|manhattan|brooklyn|bronx|queens|staten island|harlem|yonkers|westchester|long island|hicksville|new jersey|\bnj\b/.test(v)) return "nyc";
  if (/los angeles|hollywood|burbank|pasadena|santa monica|\bl\.?a\.?\b/.test(v)) return "la";
  return v.split(",")[0].trim();
}

function buildFacts(input: NoteInput) {
  const { t, flags, changes, stats, theme, roles, openRoles, savedTitles } = input;
  const by: Record<string, number> = {};
  for (const r of roles) by[r.role_type || "Unlabelled"] = (by[r.role_type || "Unlabelled"] || 0) + 1;
  const urls = photoUrls(t);
  return {
    name: t.display_name || "the actor",
    // Settled in code before anyone writes. The writer may only fall back to the backup.
    this_months_theme: { id: theme.id, write_about: theme.brief },
    backup_theme: theme.backup ? { id: theme.backup.id, write_about: theme.backup.brief } : null,
    as_of: new Date().toISOString().slice(0, 10),
    member: {
      plays_ages: t.age_play_min && t.age_play_max ? `${t.age_play_min}-${t.age_play_max}` : "not set",
      bio: clip(t.bio, 1500), training: clip(t.training, 500), credits: clip(t.credits, 800),
      skills: t.skills || [], languages: t.languages || [], accents: t.accents || [],
      union_status: flags.union || "unknown", location: flags.location || "unknown",
      has_resume: flags.hasResume, has_video: flags.hasReel, missing_items: stats.missing,
    },
    photos: { count: urls.length, main: t.headshot_url || null, all: urls },
    last_30_days: {
      submissions: stats.submissions, by_role_type: by, outside_their_age_range: stats.outsideAge,
      casting_decisions: stats.decisions, shortlisted: stats.shortlists, on_hold: stats.holds,
      upcoming_auditions: stats.auditions, saved_not_submitted: stats.savedOpen, saved_titles: savedTitles.slice(0, 5),
      roles,
    },
    open_roles: openRoles,
    profile_changes: changes,
    // NOTE: login recency is deliberately NOT provided. If the writer can see it, they
    // write about it, and commenting on a paying member's absence reads as a reproach.
  };
}

// The member's note day within the next `days` days (anniversary rule, same as the send).
function nextNoteDay(createdAt: string | null, days: number): Date | null {
  if (!createdAt) return null;
  const c = new Date(createdAt);
  if (isNaN(c.getTime())) return null;
  for (let i = 0; i <= days; i++) {
    const d = new Date(Date.now() + i * 86400000);
    const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    if (d.getUTCDate() === Math.min(c.getUTCDate(), dim)) return d;
  }
  return null;
}

// The month's real facts + the code-chosen theme for one member (shared by send and prepare).
// deno-lint-ignore no-explicit-any
async function gather(admin: any, t: any, period: string, monthAgoIso: string): Promise<NoteInput> {
  const flags = profileFlags(t);

  const { data: lastLog } = await admin.from("weekly_checkin_logs").select("profile_snapshot").eq("talent_id", t.id).order("week_start", { ascending: false }).limit(1).maybeSingle();
  const changes = changedSince(lastLog?.profile_snapshot || null, flags);

  // ── the month's real numbers ────────────────────────────────────────────
  const { data: apps } = await admin.from("applications")
    .select("status,created_at,audition_at,reviewed_at,casting_id,castings(title,type),roles(name,role_type,age_range,description)").eq("talent_id", t.id)
    .order("created_at", { ascending: false }).limit(300);
  const appsArr = apps || [];
  const thisMonthApps = appsArr.filter((a) => a.created_at >= monthAgoIso);
  const mine: [number, number] | null = t.age_play_min && t.age_play_max ? [t.age_play_min, t.age_play_max] : null;
  const outside = (x: unknown) => { const a = ageSpan(x); return !!(a && mine && (a[1] < mine[0] || a[0] > mine[1])); };
  // deno-lint-ignore no-explicit-any
  const roles = thisMonthApps.map((a: any) => ({
    project: String(a.castings?.title || "").trim(), project_type: a.castings?.type || "", role: a.roles?.name || "",
    role_type: a.roles?.role_type || "", ages: a.roles?.age_range || "", outside_their_age_range: outside(a.roles?.age_range),
    result: a.status === "selected" ? "shortlisted" : a.status === "hold" ? "on hold" : a.status === "pending" ? "waiting" : "decided",
    about: clip(a.roles?.description, 260),
  }));
  const decided = appsArr.filter((a) => a.reviewed_at && a.reviewed_at >= monthAgoIso && a.status !== "pending");
  const shortlists = decided.filter((a) => a.status === "selected").length;
  const holds = decided.filter((a) => a.status === "hold").length;
  const upcomingAuditions = appsArr.filter((a) => a.audition_at && new Date(a.audition_at) > new Date()).length;
  const appliedCastingIds = new Set(appsArr.map((a) => a.casting_id).filter(Boolean));

  // Saved but never submitted — a real, actionable gap, and one that genuinely
  // differs from month to month.
  const { data: saved } = await admin.from("saved_castings")
    .select("casting_id,castings(title,deadline,status)").eq("user_id", t.id).limit(60);
  const in14 = new Date(Date.now() + 14 * 86400000);
  // deno-lint-ignore no-explicit-any
  const savedOpenRows = (saved || []).filter((r: any) =>
    r?.castings && r.castings.status === "open" && !appliedCastingIds.has(r.casting_id) &&
    (!r.castings.deadline || new Date(r.castings.deadline) >= new Date()));
  // deno-lint-ignore no-explicit-any
  const savedTitles = savedOpenRows.map((r: any) => r.castings.title).filter(Boolean) as string[];
  // deno-lint-ignore no-explicit-any
  const savedClosingSoon = savedOpenRows.filter((r: any) => r.castings.deadline && new Date(r.castings.deadline) <= in14).length;

  // Open roles that fit: right area, age and gender, nothing the profile cannot answer for.
  const today = new Date().toISOString().slice(0, 10);
  const { data: openCastings } = await admin.from("castings")
    .select("id,title,type,location,union_status,submission_requirements,expires_at,deadline,created_at,go_live_at,roles(id,name,role_type,age_range,gender,ethnicity,description,required_media)")
    .eq("status", "open").eq("published", true).order("created_at", { ascending: false }).limit(400);
  const here = area(t.location);
  const genders = new Set([t.gender, ...(t.open_to_role_genders || [])].filter(Boolean));
  const words = [...(t.languages || []).filter((l: string) => !/^english$/i.test(l)), ...(t.skills || [])].map((w: string) => String(w).toLowerCase().trim()).filter((w) => w.length > 3);
  // deno-lint-ignore no-explicit-any
  const fits: any[] = [];
  let newMatching = 0;
  for (const c of openCastings || []) {
    if (!here || area(c.location) !== here || appliedCastingIds.has(c.id)) continue;
    if (c.go_live_at && new Date(c.go_live_at) > new Date()) continue;
    // Must stay open for a while: the note is read days after it is written.
    if ((c.expires_at && new Date(c.expires_at) < in14) || (c.deadline && (c.deadline < today || new Date(c.deadline) < in14))) continue;
    if (c.created_at >= monthAgoIso) newMatching++;
    for (const r of c.roles || []) {
      const a = ageSpan(r.age_range);
      if (!a || !mine || a[1] < mine[0] || a[0] > mine[1]) continue;
      if (!/^(any|all)/i.test(r.gender || "any") && !genders.has(r.gender)) continue;
      // We never judge ethnicity for a member, so roles that ask for one are left out.
      if (r.ethnicity && !/^(any|all|open)/i.test(r.ethnicity)) continue;
      const need = r.required_media || [];
      const still: string[] = [];
      if (need.includes("resume") && !flags.hasResume) still.push("resume");
      if (need.includes("reel") && !flags.hasReel) still.push("video or voice clip");
      const text = `${r.name} ${r.description} ${c.type}`.toLowerCase();
      fits.push({
        hits: words.filter((w) => text.includes(w)).length, role_id: r.id, project: String(c.title).trim(), project_type: c.type, role: r.name,
        role_type: r.role_type, ages: r.age_range, location: c.location, union_status: c.union_status, about: clip(r.description, 320),
        asks_for: clip(c.submission_requirements, 420), still_need: still,
      });
    }
  }
  fits.sort((a, b) => b.hits - a.hits);
  const openRoles = fits.slice(0, 14).map(({ hits: _h, ...r }) => r);

  const missing: string[] = [];
  if (!flags.hasHeadshot) missing.push("headshot");
  if (!flags.hasReel) missing.push("reel or video clip");
  if (!flags.hasResume) missing.push("resume");
  if (!flags.hasBio) missing.push("bio");
  if (!flags.hasSkills) missing.push("skills");
  const monthsActive = t.created_at
    ? Math.max(1, Math.floor((Date.now() - new Date(t.created_at).getTime()) / (30 * 86400000))) : 1;

  const stats: Stats = {
    submissions: thisMonthApps.length, decisions: decided.length, shortlists, holds,
    auditions: upcomingAuditions, savedOpen: savedOpenRows.length, savedClosingSoon,
    newMatching, missing, monthsActive,
    photos: photoUrls(t).length, outsideAge: roles.filter((r) => r.outside_their_age_range).length, openFits: openRoles.length,
    hasStory: flags.bioLen > 80 || (t.languages || []).length > 1 || flags.skillsCount >= 2,
  };

  // ── theme, chosen HERE and not by the model ─────────────────────────────
  const { data: pastThemes } = await admin.from("weekly_checkin_logs")
    .select("theme").eq("talent_id", t.id).order("week_start", { ascending: false }).limit(6);
  const recentThemes = (pastThemes || []).map((r) => r.theme).filter(Boolean) as string[];
  const theme = pickTheme(stats, recentThemes, t.id + period);
  return { t, flags, changes, stats, theme, roles, openRoles, savedTitles };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...corsHeaders, "Content-Type": "application/json" } });

  try {
    const admin = createClient(SUPABASE_URL, SERVICE_KEY);
    // deno-lint-ignore no-explicit-any
    let body: any = {};
    try { body = await req.json(); } catch (_) { /* empty body ok for JWT path */ }

    // Authorize
    let authorized = false;
    const { data: secretRow } = await admin.from("app_secrets").select("value").eq("key", "checkin_cron_secret").maybeSingle();
    if (secretRow?.value && body?.secret && body.secret === secretRow.value) authorized = true;
    if (!authorized) {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      if (token) {
        const { data: u } = await admin.auth.getUser(token);
        if (u?.user?.id) {
          const { data: pr } = await admin.from("profiles").select("user_type").eq("id", u.user.id).maybeSingle();
          if (pr && (pr.user_type === "admin" || pr.user_type === "super_admin")) authorized = true;
        }
      }
    }
    if (!authorized) return json({ error: "unauthorized" }, 401);

    // ── PREPARE: queue next-10-days members for the scheduled writer (no AI here) ──
    if (body?.action === "prepare") {
      const days = (typeof body?.days === "number" && body.days > 0) ? Math.min(31, Math.floor(body.days)) : 10;
      const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString();
      const { data: ss } = await admin.from("site_settings").select("checkin_enabled,checkin_paused_user_ids").eq("id", 1).maybeSingle();
      if (ss && ss.checkin_enabled === false) return json({ skipped: true, reason: "disabled" });
      const paused = new Set(Array.isArray(ss?.checkin_paused_user_ids) ? ss.checkin_paused_user_ids : []);
      const { data: members } = await admin.from("profiles")
        .select(MEMBER_COLS)
        .eq("user_type", "talent").eq("membership_status", "active").eq("account_status", "active").neq("banned", true).neq("suspended", true).limit(5000);
      const { data: drafts } = await admin.from("manager_note_drafts").select("id,talent_id,period,status");
      // Rows still waiting to be written get today's facts, so a note is never built on old ones.
      const refreshed: string[] = [];
      for (const d of (drafts || []).filter((x) => x.status === "to_write").slice(0, 40)) {
        const t = (members || []).find((m) => m.id === d.talent_id);
        if (!t) continue;
        const input = await gather(admin, t, d.period, monthAgo);
        const { error } = await admin.from("manager_note_drafts").update({ theme: input.theme.id, facts: buildFacts(input), rules: SYSTEM_PROMPT }).eq("id", d.id).eq("status", "to_write");
        if (!error) refreshed.push(t.id);
      }
      const have = new Set((drafts || []).map((d) => d.talent_id + "|" + d.period));
      const { data: logs } = await admin.from("weekly_checkin_logs").select("talent_id,week_start").gte("week_start", new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10));
      const queued: string[] = [], skipped: string[] = [];
      for (const t of members || []) {
        if (paused.has(t.id)) continue;
        const d = nextNoteDay(t.created_at, days);
        if (!d) continue;
        const per = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
        if (have.has(t.id + "|" + per)) continue;
        // Same 28-day floor the send enforces: no draft for someone who cannot be sent to.
        const floor = new Date(d.getTime() - 28 * 86400000).toISOString().slice(0, 10);
        if ((logs || []).some((l) => l.talent_id === t.id && (l.week_start === per || l.week_start >= floor))) { skipped.push(t.display_name || t.id); continue; }
        const input = await gather(admin, t, per, monthAgo);
        const { error } = await admin.from("manager_note_drafts").insert({
          talent_id: t.id, period: per, send_on: d.toISOString().slice(0, 10), theme: input.theme.id, facts: buildFacts(input), rules: SYSTEM_PROMPT,
        });
        if (!error) queued.push(`${t.display_name || t.id} (${d.toISOString().slice(0, 10)}, ${input.theme.id})`);
      }
      return json({ ok: true, action: "prepare", days, refreshed: refreshed.length, queued, skipped_floor: skipped });
    }

    const onlyId = (typeof body?.only_talent_id === "string" && body.only_talent_id) ? body.only_talent_id : null;
    const dryRun = body?.dry_run === true;
    const limit = (typeof body?.limit === "number" && body.limit > 0) ? Math.floor(body.limit) : null;
    // Admin "run now" can ignore the anniversary day. It can NEVER ignore the 28-day
    // floor — that is the guarantee the copy on the site now makes to members.
    const ignoreAnniversary = body?.ignore_anniversary === true || !!onlyId || dryRun;

    // Settings + sender (skip the on/off gate for single-talent test + dry run previews).
    let pausedIds = new Set<string>();
    if (!onlyId && !dryRun) {
      const { data: ss } = await admin.from("site_settings").select("checkin_enabled,checkin_paused,checkin_paused_user_ids").eq("id", 1).maybeSingle();
      if (!ss || ss.checkin_enabled === false || ss.checkin_paused === true) return json({ skipped: true, reason: "disabled_or_paused" });
      pausedIds = new Set(Array.isArray(ss.checkin_paused_user_ids) ? ss.checkin_paused_user_ids : []);
    } else if (!onlyId) {
      const { data: ss } = await admin.from("site_settings").select("checkin_paused_user_ids").eq("id", 1).maybeSingle();
      pausedIds = new Set(Array.isArray(ss?.checkin_paused_user_ids) ? ss.checkin_paused_user_ids : []);
    }

    const { data: senderRow } = await admin.from("profiles").select("id").eq("user_type", "super_admin").order("created_at", { ascending: true }).limit(1).maybeSingle();
    if (!senderRow) return json({ skipped: true, reason: "no_sender" });
    const senderId = senderRow.id;

    const period = monthKeyUTC();
    const monthAgoIso = new Date(Date.now() - 30 * 86400000).toISOString();

    // Eligible talent — Manager Mode is PREMIUM, so notes go ONLY to paying members.
    let talentQuery = admin.from("profiles")
      .select(MEMBER_COLS)
      .eq("user_type", "talent");
    if (onlyId) talentQuery = talentQuery.eq("id", onlyId);
    else talentQuery = talentQuery.eq("membership_status", "active").eq("account_status", "active").neq("banned", true).neq("suspended", true);
    const { data: talents } = await talentQuery.limit(5000);

    // The 28-day floor, by date rather than by month key, so a note can never land
    // twice in quick succession across a month boundary.
    const { data: recentLogs } = await admin.from("weekly_checkin_logs")
      .select("talent_id").gte("week_start", new Date(Date.now() - 28 * 86400000).toISOString().slice(0, 10));
    const recentSet = new Set((recentLogs || []).map((r) => r.talent_id));

    // MONTHLY, on each actor's own anniversary day. The cron runs daily and most
    // actors are skipped on any given day — that is intended, and it is what spreads
    // the sends across the month instead of firing them all on the 1st.
    // A note written late (the writer's Mac was off on the day) still goes out this month.
    const { data: late } = await admin.from("manager_note_drafts").select("talent_id")
      .eq("status", "written").eq("period", period).lte("send_on", new Date().toISOString().slice(0, 10));
    const lateSet = new Set((late || []).map((r) => r.talent_id));
    let eligible = (talents || []).filter((t) => {
      if (onlyId) return true;
      if (recentSet.has(t.id)) return false;
      if (pausedIds.has(t.id)) return false;
      if (!ignoreAnniversary && !isAnniversaryToday(t.created_at) && !lateSet.has(t.id)) return false;
      return true;
    });
    // Bound per-invocation work so we always finish under the wall-clock limit.
    const cap = onlyId ? eligible.length : (limit ?? MAX_PER_RUN);
    const totalEligible = eligible.length;
    eligible = eligible.slice(0, cap);

    let sent = 0, ai = 0, deferred = 0;
    // deno-lint-ignore no-explicit-any
    let lastContent: any = null;
    // deno-lint-ignore no-explicit-any
    const preview: any[] = [];
    for (let i = 0; i < eligible.length; i++) {
      const t = eligible[i];
      const input = await gather(admin, t, period, monthAgoIso);
      const { theme } = input;

      // Only a note that passed the fact check can go out, and it is checked again today:
      // the role may have closed, or they may already have done the task.
      const { data: draft } = await admin.from("manager_note_drafts").select("id,content,theme").eq("talent_id", t.id).eq("period", period).eq("status", "written").not("checked_at", "is", null).maybeSingle();
      let content = draft?.content ? normalize(draft.content) : null;
      if (content) {
        const { data: stale, error: staleErr } = await admin.rpc("manager_note_stale", { p_id: draft!.id });
        if (staleErr || stale) {
          console.error("[checkin] note not sent", t.id, staleErr?.message || stale);
          content = null;
          if (stale && !dryRun && !onlyId) await admin.from("manager_note_drafts").update({ status: "to_write", content: null, checked_at: null, check_note: String(stale) }).eq("id", draft!.id);
        }
      }
      const themeId = draft?.theme || theme.id;

      // NO FALLBACK: nothing checked, nothing sent. The writer picks it up on the next run.
      if (!content) {
        deferred++;
        if (dryRun || onlyId) preview.push({ name: t.display_name, theme: theme.id, ok: false });
        continue;
      }
      ai++;
      lastContent = content;
      if (dryRun) { preview.push({ name: t.display_name, theme: theme.id, ok: true, note: content }); continue; }

      const { data: msg, error: msgErr } = await admin.from("messages")
        .insert({ from_id: senderId, to_id: t.id, body: JSON.stringify(content), message_type: "weekly_actor_checkin", checkin_week: period })
        .select("id").single();
      if (msgErr) { console.error("[checkin] insert msg failed", t.id, msgErr.message); deferred++; ai--; continue; }
      await admin.from("weekly_checkin_logs").insert({ talent_id: t.id, message_id: msg.id, week_start: period, status: "sent", task_action: content.cta_action || null, theme: themeId, profile_snapshot: input.flags });
      if (draft?.id) await admin.from("manager_note_drafts").update({ status: "sent", used_at: new Date().toISOString() }).eq("id", draft.id);
      sent++;

      // Fire the premium check-in email nudge (non-fatal). The type string stays
      // "weekly_checkin" because send-notification-email and the member's email
      // preferences both key off it; only the wording it renders has changed.
      try {
        await fetch(`${SUPABASE_URL}/functions/v1/send-notification-email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ to_user_id: t.id, type: "weekly_checkin", task: content.task }),
        });
      } catch (e) { console.error("[checkin] email nudge failed", t.id, String(e)); }

    }

    if (!onlyId && !dryRun) await admin.from("site_settings").update({ checkin_last_run_at: new Date().toISOString() }).eq("id", 1);
    return json({
      ok: true, cadence: "monthly", dry_run: dryRun, sent, ai, deferred,
      processed: eligible.length, total_eligible: totalEligible, more_remaining: Math.max(0, totalEligible - eligible.length),
      period,
      ...(onlyId ? { sample: lastContent } : {}),
      ...((dryRun || onlyId) ? { preview } : {}),
    });
  } catch (err) {
    console.error("[checkin-run] unexpected", String(err));
    return json({ error: String(err) }, 500);
  }
});
