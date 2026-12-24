// Actor-page checks, ported from the DeepSeek "CastSlate Growth Agent" (growth_agent.py, 2026-12-19).
// Keeps only individual, early-career, adult actor sites that publish their own contact email.

export const SKIP_DOMAINS = [
  "facebook.com", "instagram.com", "threads.net", "tiktok.com", "x.com", "twitter.com",
  "linkedin.com", "youtube.com", "imdb.com", "backstage.com", "actorsaccess.com",
  "castingnetworks.com", "mandy.com", "reddit.com", "pinterest.com", "wikipedia.org",
  "amazon.com", "google.com", "yelp.com", "indeed.com", "spotlight.com", "starnow.com",
  "exploretalent.com", "talent.com", "encora.com", "onemodelplace.com", "modelmayhem.com",
  "quora.com", "medium.com", "substack.com", "tumblr.com", "vimeo.com", "twitch.tv",
  "discord.com", "linktr.ee", "gravatar.com", "apple.com", "microsoft.com", "sentry.io",
  "wixpress.com", "castslate.com",
];
const FREE_MAIL = new Set(["gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "me.com",
  "proton.me", "protonmail.com", "aol.com", "live.com", "msn.com"]);
const BAD_LOCAL = new Set(["noreply", "no-reply", "donotreply", "do-not-reply", "postmaster", "abuse", "privacy",
  "dmca", "legal", "webmaster", "support", "admin", "root", "spam", "security"]);
const ROLE_WORDS = ["voice actor", "voiceover", "voice-over", "actor", "actress", "improviser", "improv",
  "theater", "theatre", "commercial", "motion capture", "stunt", "singer", "dancer"];

// {place} is filled in by the Worker, New York area first (PLACES). A line without {place} gets it in front.
// 2026-12-24: the place is IN the search (quoted), not tacked on the end; tacking it on returned the same pages.
export const DEFAULT_QUERIES = [
  '"{place}" actor headshots resume reel contact',
  '"{place}" based actress headshots resume contact',
  '"{place}" based actor official website "my resume"',
  '"{place}" actor "seeking representation"',
  '"{place}" BFA acting graduate actor website',
  '"{place}" musical theatre performer website resume headshots',
  '"{place}" voice actor demo reel contact',
  '"{place}" actor wixsite',
  '"{place}" actress squarespace headshots reel',
  '"{place}" actor "student film" credits contact',
];
// CastSlate has no Los Angeles castings yet (owner 2026-12-24): mostly NYC, then elsewhere; no LA/Hollywood.
export const PLACES = ["New York City", "NYC", "Brooklyn", "Queens", "Manhattan", "Harlem", "the Bronx", "Staten Island",
  "Long Island", "Westchester", "Jersey City", "Hoboken", "New Jersey", "Connecticut", "Philadelphia", "Boston", "Chicago",
  "Atlanta", "Washington DC", "Baltimore", "Pittsburgh", "Nashville", "Orlando", "Miami", "Austin", "Dallas", "Houston",
  "New Orleans", "Denver", "Seattle", "Portland Oregon", "Minneapolis", "Detroit", "Phoenix"];

// True when the person is in the Los Angeles area and not also in New York (bicoastal NYC actors stay).
const LA_RE = /\b(los angeles|hollywood|burbank|santa monica|studio city|sherman oaks|culver city|pasadena|long beach|glendale,? ca|san fernando valley|l\.a\.-based|la-based|la based|based in la|based in l\.a)\b/i;
const NY_RE = /\b(new york|nyc|brooklyn|queens|manhattan|bronx|staten island|long island|new jersey|bicoastal|bi-coastal)\b/i;
export function laOnly(text) {
  const t = String(text || "");
  // "born and raised in New York" says where they grew up, not where they work now
  const now = t.replace(/\b(born|raised|grew up|originally)( and raised)?( in| from)? (new york|nyc|brooklyn|queens|manhattan|the bronx|staten island|long island|new jersey)\b/gi, "");
  return LA_RE.test(t) && !NY_RE.test(now);
}

// A newspaper/press page about an actor, not the actor's own site (its email is the outlet's).
const NEWS_LOCAL = /^(news|newstips|tips|editor|editors|editorial|letters|newsroom|press|advertising|ads|sales|subscriptions|circulation)$/i;
export function newsPage(url, email) {
  const local = String(email || "").split("@")[0];
  return NEWS_LOCAL.test(local) || /\/(article|articles|news|story|stories)[\/-]/i.test(String(url || ""));
}

const NON_NAME = new Set(("home welcome official website site online page portfolio resume bio about contact blog news press " +
  "media gallery photos videos actor actors actress actresses acting voiceover voice voice-over singer singers dancer dancers " +
  "model models talent agency management film films tv television theater theatre commercial commercials headshot headshots " +
  "photography photographer photo studio studios productions production pictures entertainment casting director coach coaching " +
  "teacher performer performers artist artists new york los angeles city based join hire book booking reels reel demo the and " +
  "for with of at in on to by a an guide guidebook step steps bulletin university college school academy institute conservatory " +
  "courses course class classes workshop workshops resources resource article articles tips best top international national " +
  "student students undergraduate magazine review reviews directory network group company community project projects " +
  "officialwebsite homepage video editor editing professional freelance freelancer creative").split(" "));
const NON_ACTOR = ["photography", "photographer", "photo studio", "photoshop", "photo session", "session fee", "session info",
  "headshot session", "headshot studio", "headshot pricing", "photo packages", "book a session", "book your session",
  "book a photoshoot", "tuition", "enroll now", "course fee", "acting class", "acting classes", "acting workshop", "acting school",
  "drama school", "talent agency", "modeling agency", "casting director", "casting call", "casting calls", "post a casting",
  "casting platform", "open casting", "join our roster", "our roster", "submit your profile", "submit your headshot",
  "hire actors", "find talent", "step-by-step guide", "step by step guide", "comprehensive guide", "ultimate guide",
  "how to become", "how to make", "how to create", "learn how to", "actor website examples", "examples of actor",
  "best actor websites", "best websites for actors", "portfolio website template", "bulletin", "crew call", "cast bulletin",
  "casting bulletin", "submit a form", "to be featured", "student filmmakers", "undergraduate", "entry requirements",
  "ba (hons)", "bachelor", "tuition fees", "course details", "apply now", "scholarships"];
const OPENING_REJECT = ["photo session", "session fee", "session info", "headshot pricing", "book a session",
  "entry requirements", "undergraduate degree", "tuition fees", "course details", "apply now", "submit a form", "to be featured",
  "student filmmakers", "credit hours", "open day", "our mission", "our focus", "our team", "our centre", "our center",
  "we are a", "we offer", "cultural centre", "cultural center", "research hub", "script lab", "production company",
  "theatre company", "theater company", "film company", "non-profit", "nonprofit", "not-for-profit"];
const IDENTITY = ["actor", "actress", "voice actor", "voiceover", "voice over", "performer", "theatre", "theater",
  "sag-aftra", "sag aftra", "aea", "acting student", "acting major", "acting program", "theatre student", "theater student",
  "acting portfolio", "actriz", "acteur"];
const STRONG = ["aspiring actor", "aspiring actress", "aspiring performer", "emerging actor", "emerging actress",
  "emerging artist", "emerging performer", "early-career actor", "early career actor", "early-career actress",
  "early career actress", "new to acting", "new to the industry", "beginner actor", "beginner actress", "student actor",
  "student actress", "acting student", "theatre student", "theater student", "bfa candidate", "bfa acting",
  "seeking representation", "looking for representation", "seeking an agent", "looking for an agent", "seeking management",
  "non-union", "nonunion", "non union", "up-and-coming actor", "up and coming actor", "up-and-coming actress",
  "up and coming actress", "starting out in acting", "starting my acting journey", "studying acting", "studying theatre",
  "studying theater", "pursuing a career in acting", "new actor", "new actress", "available for work", "open to work",
  "available for auditions", "open to auditions", "available for bookings", "available for casting", "open to casting",
  "available for hire", "open to opportunities", "open to new opportunities", "looking for acting opportunities",
  "seeking acting opportunities", "looking for acting work", "seeking acting work", "looking for roles", "seeking roles",
  "looking for auditions", "seeking auditions", "actively auditioning", "ready to audition", "accepting bookings",
  "taking bookings", "currently booking", "now booking", "looking for acting jobs", "seeking acting jobs",
  "looking for casting calls", "seeking casting calls", "looking for acting gigs", "seeking acting gigs"];
const MEDIUM = ["student film", "student films", "community theatre", "community theater", "local theatre", "local theater",
  "independent film", "indie film", "short film", "short films", "web series", "studied acting", "studied theatre",
  "studied theater", "background actor", "background actress", "background work", "acting major", "theatre major",
  "theater major", "acting program", "theatre program", "theater program", "musical theatre major", "musical theater major",
  "theatre arts major", "theater arts major"];
const CANON = { "short films": "short film", "student films": "student film", "community theater": "community/local theatre",
  "local theater": "community/local theatre", "local theatre": "community/local theatre", "community theatre": "community/local theatre",
  "independent film": "indie film", "studied theater": "studied theatre", "background actor": "background work",
  "background actress": "background work", "acting major": "acting/theatre major", "theatre major": "acting/theatre major",
  "theater major": "acting/theatre major", "musical theatre major": "acting/theatre major", "musical theater major": "acting/theatre major",
  "theatre arts major": "acting/theatre major", "theater arts major": "acting/theatre major", "acting program": "acting training program",
  "theatre program": "acting training program", "theater program": "acting training program" };
const TRAINING = [
  /\b(?:bfa|b\.f\.a\.?|ba|b\.a\.?|bachelor(?:'s)?(?: degree)?|associate(?:'s)? degree|degree|diploma)\b[^.]{0,55}\b(?:acting|theatre|theater|musical theatre|musical theater|performance)\b/,
  /\b(?:conservatory|drama school|acting school)[^.]{0,40}\b(?:training|trained|graduate|program|studied|degree)\b/,
];
const TRAILING = new Set(["actor", "actress", "voice", "voiceover", "voice-over", "performer", "singer", "dancer", "model", "host",
  "artist", "creative", "writer", "director", "producer", "filmmaker", "photographer", "comedian", "improviser", "musician",
  "playwright", "vo"]);
const NON_ACTING_PREFIX = ["video editor", "videographer", "photographer", "photography", "costume maker", "costume designer",
  "seamstress", "graphic designer", "web designer", "web developer", "filmmaker", "film director", "director", "producer",
  "journalist", "author", "writer"];
const UNION = ["sag-aftra", "sag aftra", "aea", "actors' equity", "actors equity", "equity member"];
const ESTABLISHED = ["represented by", "repped by", "managed by", "management:", "talent management", "booking agent",
  "series regular", "broadway", "national tour", "off-broadway", "off broadway", "emmy award", "emmy-winning", "golden globe",
  "academy award", "bafta", "tony award", "tony-winning", "award-winning actor", "award-winning actress"];
// Never cold-email minors.
const MINOR = ["high school", "school for the arts", "arts high school", "performing arts school", "sixth form",
  "secondary school", "gcse", "a-levels", "a levels", "teen actor", "teen actress", "teenager", "child actor", "child actress",
  "youth theatre", "youth theater", "middle school", "junior high", "under 18", "16-year-old", "17-year-old", "15-year-old",
  "14-year-old"];
const BUILDERS = ["wixsite.com", "wordpress.com", "blogspot.com", "weebly.com", "squarespace.com", "carrd.co", "sites.google.com"];
const ACADEMIC = [".edu", ".ac.uk", ".edu.au", ".ac.nz", ".edu.sg", ".edu.in", ".ac.in", ".edu.pk", ".edu.ng", ".edu.za"];
const GENERIC_PATHS = ["/blog/", "/blogs/", "/news/", "/article/", "/articles/", "/guide/", "/guides/", "/resources/",
  "/courses/", "/course/", "/undergraduate/", "/academics/", "/how-to-", "/wiki/", "/topics/", "/tag/", "/tags/", "/category/",
  "/categories/", "/magazine/", "/inspiration/", "/best-", "/examples/", "/single-post/", "/blogging/", "/newsletter/"];

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"',
  ndash: "–", mdash: "—", middot: "·", hellip: "…" };
export function unescapeHtml(s) {
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch (_) { return m; }
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch (_) { return ""; }
}
function bareDomain(host) {
  const p = host.toLowerCase().split(".").filter(Boolean);
  if (p.length >= 3 && ["co", "com", "org", "net", "ac"].includes(p[p.length - 2]) && p[p.length - 1].length === 2) return p.slice(-3).join(".");
  return p.length >= 2 ? p.slice(-2).join(".") : host;
}
export function isSkippedHost(host) {
  host = host.toLowerCase().replace(/^www\./, "");
  return SKIP_DOMAINS.some((d) => host === d || host.endsWith("." + d));
}
// Cheap checks on a search result, before fetching anything.
export function urlRejectReason(url) {
  const host = hostOf(url);
  if (!host) return "bad address";
  if (isSkippedHost(host)) return "social network or directory";
  if (ACADEMIC.some((s) => host.endsWith(s))) return "school website";
  let path = "/";
  try { path = new URL(url).pathname.toLowerCase(); } catch (_) {}
  if (GENERIC_PATHS.some((g) => path.includes(g))) return "article or blog page";
  return null;
}

function stripTags(html) {
  let raw = html || "";
  raw = raw.replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
  raw = raw.replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  raw = raw.replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*$/gi, " ");
  return unescapeHtml(raw.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}
export function pageTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || "");
  return m ? unescapeHtml(m[1]).replace(/\s+/g, " ").trim() : "";
}
export function pageSummary(html) {
  let fallback = "";
  for (const m of (html || "").matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const nm = /(?:name|property)\s*=\s*["']([^"']+)["']/i.exec(tag);
    const ct = /content\s*=\s*["']([^"']*)["']/i.exec(tag);
    if (!nm || !ct) continue;
    const key = nm[1].toLowerCase();
    const val = unescapeHtml(ct[1]).replace(/\s+/g, " ").trim();
    if (!val) continue;
    if (["description", "og:description", "twitter:description"].includes(key)) return val.slice(0, 500);
    if (["og:title", "twitter:title"].includes(key) && !fallback) fallback = val.slice(0, 500);
  }
  return fallback;
}

function extractEmails(html) {
  const found = [];
  for (const m of (html || "").matchAll(/mailto:([^"'>\s?&]+)/gi)) {
    try { found.push(decodeURIComponent(m[1]).trim().replace(/\.+$/, "").toLowerCase()); } catch (_) {}
  }
  for (const m of unescapeHtml(html || "").matchAll(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g)) {
    found.push(m[0].toLowerCase().replace(/\.+$/, ""));
  }
  return [...new Set(found)];
}
function isProfessionalEmail(addr, pageHost) {
  if (!addr.includes("@") || addr.length > 254) return false;
  const [local, domainRaw] = [addr.slice(0, addr.indexOf("@")), addr.slice(addr.indexOf("@") + 1)];
  const domain = domainRaw.replace(/^\.+|\.+$/g, "");
  if (!local || !domain.includes(".")) return false;
  if (BAD_LOCAL.has(local) || local.startsWith("noreply") || local.startsWith("no-reply")) return false;
  if (FREE_MAIL.has(domain)) return true;
  if (domain === "example.com" || domain.endsWith(".example.com")) return false;
  if (isSkippedHost(domain)) return false;
  if (/\.(png|jpe?g|gif|webp|svg|css|js)$/.test(domain)) return false;
  return bareDomain(domain) === bareDomain(pageHost);
}
export function pickEmail(html, host) {
  for (const a of extractEmails(html)) if (isProfessionalEmail(a, host)) return a;
  return null;
}

function titleCase(w) { return w === w.toUpperCase() || w === w.toLowerCase() ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w; }
export function cleanName(title, email) {
  title = unescapeHtml(title || "").trim();
  if (NON_ACTING_PREFIX.some((p) => title.toLowerCase().startsWith(p))) return null;
  for (const seg of title.split(/\s*(?:\||–|—|·|:|»)\s*|\s+-\s+|,\s+|\s+\/\s+/)) {
    const cand = seg.replace(/\s+/g, " ").replace(/^[ .\-–—|:·]+|[ .\-–—|:·]+$/g, "");
    if (!cand || cand.length > 60 || cand.toLowerCase().startsWith("http")) continue;
    const words = cand.split(" ").map((w) => w.replace(/-+$/, ""));
    while (words.length > 2 && TRAILING.has(words[words.length - 1].toLowerCase().replace(/[.'’-]/g, ""))) words.pop();
    if (words.length < 2 || words.length > 4) continue;
    let ok = true;
    words.forEach((raw, i) => {
      const norm = raw.toLowerCase().replace(/^[.'’-]+|[.'’-]+$/g, "");
      const initial = i > 0 && norm.length === 1 && raw.endsWith(".");
      if ((norm.length < 2 && !initial) || !/^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ.'’\-]*$/.test(raw) || NON_NAME.has(norm)) ok = false;
    });
    if (ok) return words.map(titleCase).join(" ");
  }
  const local = (email || "").split("@")[0];
  if (/[._\-]/.test(local)) {
    const words = local.replace(/[._\-]+/g, " ").trim().split(" ");
    if (words.length >= 2 && words.length <= 4 && words.every((w) => /^[a-z]+$/i.test(w) && !NON_NAME.has(w.toLowerCase())))
      return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  }
  return null;
}

export function isActorProfile(title, snippet, summary, html) {
  const full = stripTags(html);
  const visible = full.slice(0, 6000);
  const titleMeta = (title + " " + snippet + " " + summary).toLowerCase();
  if (NON_ACTOR.some((m) => titleMeta.includes(m))) return false;
  const opening = visible.toLowerCase().slice(0, 3000);
  if (OPENING_REJECT.some((m) => opening.includes(m))) return false;
  const identity = (title + " " + summary + " " + full.slice(0, 900)).toLowerCase();
  return IDENTITY.some((m) => new RegExp("\\b" + m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b").test(identity));
}

function hasMarker(text, m) {
  if (["bfa", "b.f.a", "aea"].includes(m)) return new RegExp("(?<![a-z0-9])" + m.replace(/\./g, "\\.") + "(?![a-z0-9])").test(text);
  return text.includes(m);
}
// {score, reason, tier} for early-career adult actors, else null.
export function emergingFit(title, snippet, summary, html, email, url) {
  const visible = stripTags(html).slice(0, 15000);
  const text = [title, snippet, summary, visible].join(" ").toLowerCase().replace(/\u2019/g, "'");
  if (MINOR.some((m) => text.includes(m))) return null;
  if (ESTABLISHED.some((m) => text.includes(m))) return null;
  const strong = STRONG.filter((m) => text.includes(m));
  const medium = [];
  for (const m of MEDIUM) { const c = CANON[m] || m; if (hasMarker(text, m) && !medium.includes(c)) medium.push(c); }
  const training = [];
  for (const re of TRAINING) { const m = re.exec(text); if (m && !training.includes(m[0].trim())) training.push(m[0].trim()); }
  let score = (strong.length ? 50 : 0) + Math.min(medium.length, 3) * 15 + Math.min(training.length, 2) * 20;
  const emailDomain = (email || "").split("@").pop().toLowerCase();
  const host = hostOf(url);
  const onBuilder = !!host && BUILDERS.some((b) => host === b || host.endsWith("." + b));
  const independent = FREE_MAIL.has(emailDomain) || onBuilder || BUILDERS.some((b) => emailDomain.endsWith(b));
  if (independent) score += 10;
  const union = UNION.some((m) => hasMarker(text, m));
  if (union) score -= 25;
  if (score < 30) {
    if (independent && !union && !strong.length && !medium.length && !training.length)
      return { score: 20, tier: "lower", reason: "independent actor, free website or email, no agent or union listed" };
    return null;
  }
  const labels = [...new Set([...strong, ...medium, ...training])].slice(0, 3);
  return { score: Math.min(score, 100), tier: "strong", reason: labels.join(", ") };
}

export function detectRole(text) {
  const low = (text || "").toLowerCase();
  for (const w of ROLE_WORDS) {
    if (low.includes(w)) {
      if (w === "voiceover" || w === "voice-over" || w === "voice actor") return "Voice Actor";
      if (w === "improv" || w === "improviser") return "Actor & Improviser";
      if (w === "actress") return "Actress";
      return "Actor";
    }
  }
  return "Actor";
}

// Minimal robots.txt check for our user agent and "*".
export function robotsAllows(robotsTxt, path, ua) {
  if (!robotsTxt) return true;
  const groups = [];
  let cur = null;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    if (!line) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === "user-agent") {
      if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
    } else if ((k === "disallow" || k === "allow") && cur) cur.rules.push({ allow: k === "allow", p: v });
  }
  const pick = (name) => groups.filter((g) => g.agents.some((a) => a !== "*" && name.toLowerCase().includes(a)));
  const ours = pick(ua);
  const applicable = ours.length ? ours : groups.filter((g) => g.agents.includes("*"));
  let best = null;
  for (const g of applicable) for (const r of g.rules) {
    if (!r.p) continue;
    const pat = r.p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    const re = new RegExp("^" + (pat.endsWith("$") ? pat : pat));
    if (re.test(path) && (!best || r.p.length > best.p.length || (r.p.length === best.p.length && r.allow))) best = r;
  }
  return !best || best.allow;
}
