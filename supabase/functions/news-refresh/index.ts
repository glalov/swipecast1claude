// news-refresh — Supabase Edge Function
// Auto-collects entertainment-industry news from approved trade RSS feeds,
// writes a FULL ORIGINAL CastSlate post for each ("Written by CastSlate Staff"),
// and publishes to public.news_articles. A small non-linked "Reported by X"
// credit is kept and every card links back to the original post.
//
// IMAGES — SOURCE-ONLY:
//   • The ONLY image used is the publisher's OWN thumbnail from its public RSS
//     feed (media:content / media:thumbnail / enclosure / inline <img>) — the
//     image built for syndication, shown WITH a source credit + link-back +
//     no-referrer. No AI images, no stock/royalty-free, no TMDB/Wikipedia.
//   • A story is only published if it carries a real source image AND that image
//     is LANDSCAPE (so the 16:10 card frame crops minimally and faces aren't
//     cut). Square/portrait or image-less items are skipped.
//   • We never scrape full-res photography off the article pages.
//   • Backstage is intentionally NOT a source.
//
// Optional secrets (Supabase Dashboard → Edge Functions → Secrets):
//   ANTHROPIC_API_KEY — if set, posts are written by Claude (higher quality).
//                       Without it, a safe original full-length fallback is used.
//
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected automatically.

import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Approved trade sources (NEVER Backstage). Each item links back to its source.
const FEEDS: { name: string; url: string; defaultCat: Category }[] = [
  { name: "Variety", url: "https://variety.com/feed/", defaultCat: "Film" },
  { name: "The Hollywood Reporter", url: "https://www.hollywoodreporter.com/feed/", defaultCat: "Industry" },
  { name: "Deadline", url: "https://deadline.com/feed/", defaultCat: "Film" },
  { name: "IndieWire", url: "https://www.indiewire.com/feed/", defaultCat: "Film" },
  { name: "Playbill", url: "https://playbill.com/rss/news", defaultCat: "Theater" },
  { name: "ScreenDaily", url: "https://www.screendaily.com/feeds/rss/news", defaultCat: "Film" },
];

type Category = "Casting" | "Film" | "Theater" | "Industry" | "Actors";

// Minimum width/height ratio for a source image to count as "landscape" so the
// 16:10 card frame (cover) crops only thin slivers and centered faces survive.
const LANDSCAPE_MIN = 1.3;

// Only keep stories relevant to acting / casting / film / TV / theater / industry.
const RELEVANT = /\b(cast|casting|audition|actor|actress|role|film|movie|cinema|tv|television|series|theater|theatre|stage|broadway|production|studio|director|screen|sag-?aftra|premiere|festival)\b/i;

function pickCategory(text: string, fallback: Category): Category {
  const t = text.toLowerCase();
  if (/\b(cast|casting|audition)\b/.test(t)) return "Casting";
  if (/\b(theater|theatre|stage|broadway|playbill)\b/.test(t)) return "Theater";
  if (/\b(actor|actress|star|performer)\b/.test(t)) return "Actors";
  if (/\b(film|movie|cinema|premiere|festival|screen)\b/.test(t)) return "Film";
  return fallback || "Industry";
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/<[^>]+>/g, "").replace(/&[a-z]+;/g, " ")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

function stripHtml(s: string): string {
  return (s || "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&#8217;|&#039;|&rsquo;/g, "'").replace(/&#8216;|&lsquo;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"').replace(/&#8230;|&hellip;/g, "…")
    .replace(/&nbsp;/g, " ").replace(/&[a-z0-9#]+;/gi, " ").replace(/\s+/g, " ").trim();
}

interface FeedItem { title: string; link: string; description: string; pubDate: string; image: string; }

// Pull the post's OWN thumbnail out of the RSS <item> (media:content,
// media:thumbnail, <enclosure type="image/…">, or an inline <img>). This is the
// image the publisher syndicates with the item; it is used (with a source credit
// and a link back to the original post) as the ONLY image for the story.
function extractFeedImage(b: string): string {
  for (const m of b.matchAll(/<media:content\b[^>]*>/gi)) {
    const tag = m[0];
    const url = (tag.match(/\burl=["']([^"']+)["']/i) || [])[1];
    if (url && (/medium=["']image["']/i.test(tag) || /\.(jpe?g|png|webp|gif)(\?|$)/i.test(url))) return url;
  }
  const thumb = (b.match(/<media:thumbnail\b[^>]*\burl=["']([^"']+)["']/i) || [])[1];
  if (thumb) return thumb;
  for (const m of b.matchAll(/<enclosure\b[^>]*>/gi)) {
    if (/type=["']image\//i.test(m[0])) {
      const u = (m[0].match(/\burl=["']([^"']+)["']/i) || [])[1];
      if (u) return u;
    }
  }
  const enc = b.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i);
  const hay = (enc ? enc[1] : "") + " " + b;
  return (hay.match(/<img[^>]*\bsrc=["']([^"']+)["']/i) || [])[1] || "";
}

function parseRss(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  const blocks = xml.split(/<item[\s>]/i).slice(1);
  for (const b of blocks) {
    const get = (tag: string) => {
      const m = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return m ? stripHtml(m[1]) : "";
    };
    const linkRaw = b.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    items.push({
      title: get("title"),
      link: linkRaw ? stripHtml(linkRaw[1]) : "",
      description: get("description"),
      pubDate: get("pubDate") || get("dc:date"),
      image: extractFeedImage(b),
    });
  }
  return items;
}

// ─── Source-image dimension check ───────────────────────────────────────────
// Read intrinsic dimensions from the first bytes of an image so we keep only
// LANDSCAPE source thumbnails. Supports JPEG / PNG / GIF / WebP. Returns null if
// it can't determine the size (treated as "not landscape" → skipped).
function parseDims(b: Uint8Array): { w: number; h: number } | null {
  // PNG
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) {
    const w = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19];
    const h = (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23];
    if (w > 0 && h > 0) return { w, h };
  }
  // GIF
  if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    const w = b[6] | (b[7] << 8);
    const h = b[8] | (b[9] << 8);
    if (w > 0 && h > 0) return { w, h };
  }
  // WebP (RIFF....WEBP)
  if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (fourcc === "VP8X") {
      const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
      const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
      if (w > 0 && h > 0) return { w, h };
    } else if (fourcc === "VP8 ") {
      const w = (b[26] | (b[27] << 8)) & 0x3FFF;
      const h = (b[28] | (b[29] << 8)) & 0x3FFF;
      if (w > 0 && h > 0) return { w, h };
    } else if (fourcc === "VP8L" && b[20] === 0x2F) {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      const w = (bits & 0x3FFF) + 1;
      const h = ((bits >> 14) & 0x3FFF) + 1;
      if (w > 0 && h > 0) return { w, h };
    }
  }
  // JPEG
  if (b.length >= 4 && b[0] === 0xFF && b[1] === 0xD8) {
    let i = 2;
    while (i < b.length - 9) {
      if (b[i] !== 0xFF) { i++; continue; }
      const marker = b[i + 1];
      if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        const h = (b[i + 5] << 8) | b[i + 6];
        const w = (b[i + 7] << 8) | b[i + 8];
        if (w > 0 && h > 0) return { w, h };
        break;
      }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

async function isLandscapeImage(url: string): Promise<boolean> {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4500);
    const r = await fetch(url, {
      headers: { "Range": "bytes=0-131071", "User-Agent": "CastSlateNewsBot/1.0 (news section images)" },
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!r.ok && r.status !== 206) return false;
    const buf = new Uint8Array(await r.arrayBuffer());
    const dims = parseDims(buf);
    if (!dims) return false;
    return dims.w / dims.h >= LANDSCAPE_MIN;
  } catch (_) {
    return false;
  }
}

// ─── Article writers ─────────────────────────────────────────────────────────
// Image health: publishers delete or rename thumbnails after we pick them up
// (Playbill's The-Heart-Press-Day-1.jpg went 403 a day later, 2026-10-15), and
// a hotlinked card then shows a broken picture. Conservative: only a definite
// "gone" (403/404/410, or a 2xx that isn't an image) counts, checked twice;
// timeouts and network errors never retire a story.
async function imageStatus(url: string): Promise<"ok" | "gone" | "unknown"> {
  if (!url || !/^https?:\/\//i.test(url)) return "gone";
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch(url, {
      headers: {
        "Range": "bytes=0-2047",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        "Accept": "image/avif,image/webp,image/*,*/*;q=0.8",
      },
      signal: ctrl.signal,
    });
    clearTimeout(t);
    try { await r.body?.cancel(); } catch (_) { /* ignore */ }
    if (r.status === 403 || r.status === 404 || r.status === 410) return "gone";
    if (r.ok) return /^image\//i.test(r.headers.get("content-type") || "") ? "ok" : "gone";
    return "unknown";
  } catch (_) {
    return "unknown";
  }
}

// Claude fallback writer (used only if Gemini is unavailable).
async function aiRewrite(title: string, desc: string, source: string, category: Category) {
  if (!ANTHROPIC_API_KEY) return null;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 2600,
        messages: [{ role: "user", content: rewritePrompt(title, desc, source, category) }],
      }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return parseModelJson(j?.content?.[0]?.text || "");
  } catch (_) {
    return null;
  }
}

// Shared instruction for any model: write an ORIGINAL post (never a reworded
// copy) that reports the real facts from the feed teaser in CastSlate's voice.
function rewritePrompt(title: string, desc: string, source: string, category: Category) {
  return `You are a news writer for a casting and entertainment-industry publication. Using the headline and teaser below as your factual basis, write an ORIGINAL, in-depth news article in your own words. Do NOT copy or closely reword the source's sentences — write entirely fresh prose with your own structure.\n\nRequirements:\n- Be accurate and specific: the real names of people, companies, projects, and events must be correct, and the article must clearly be about that subject.\n- Keep the focus on the SUBJECT of the news — the people, companies, productions, and what is happening. Report it like a real journalist would.\n- Write a substantial article of 6 to 8 well-developed paragraphs: what happened, who is involved, relevant background and context, and why it matters for actors and casting.\n- Do NOT make the article about the publisher. Mention the brand name "CastSlate" at most ONCE, lightly, near the end — and ideally not at all. Never start paragraphs with "CastSlate". No repetition of the brand.\n- Professional, neutral news voice. Do not tell readers to visit another website.\n\nCategory: ${category}\nHeadline: ${title}\nTeaser: ${desc}\n\nReturn ONLY valid JSON: {"headline": "<accurate original headline, max 14 words>", "excerpt": "<1 original sentence summarizing the story, max 30 words, no brand name>", "body": "<6 to 8 substantial original paragraphs separated by \\n\\n>"}`;
}
function parseModelJson(text: string) {
  const m = (text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const p = JSON.parse(m[0]);
    if (!p.headline || !p.body) return null;
    return p as { headline: string; excerpt: string; body: string };
  } catch (_) { return null; }
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

// Gemini rewrite (Google AI Studio). Key comes from Vault via RPC. Retries on
// 429 (free-tier rate limit) with backoff so a burst of stories isn't dropped.
async function geminiRewrite(key: string, title: string, desc: string, source: string, category: Category, attempt = 0): Promise<{ headline: string; excerpt: string; body: string } | null> {
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`;
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: rewritePrompt(title, desc, source, category) }] }],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 3200,
          responseMimeType: "application/json",
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    });
    if (r.status === 429 && attempt < 2) {
      await sleep(4000 * (attempt + 1));
      return geminiRewrite(key, title, desc, source, category, attempt + 1);
    }
    if (!r.ok) return null;
    const j = await r.json();
    const text = j?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    return parseModelJson(text);
  } catch (_) { return null; }
}

// ─── One subject, one story (owner, 2026-12-23) ─────────────────────────────
// "No news should repeat in the same day and website section." Two outlets, or two angles, on
// the same film / person / report count as a repeat for 2.5 days (what the homepage shows).
// Needs no AI, so it works when Gemini is unavailable (which let Zelda through on 12-22).
// The website uses the SAME rule (newsUnique in swipecast-full.jsx): change both together.
type SubjKey = { titles: string[]; names: Set<string>; pairs: Set<string> };
const SUBJ_STOP=new Set("the a an and of in on at to for with from by as is are its it his her their after over new film films movie movies tv series season first trailer teaser review reviews exclusive studio studios festival festivals award awards show shows star stars starring cast casting director directors netflix hbo max disney amazon mgm apple prime video hulu peacock nbc bbc cbs abc fox warner universal sony hollywood broadway off-broadway says say sets set gets get lands joins join will how why what who when where up out back off into than dies dead was were has have more most best worst top world premiere premieres release date dates golden globe globes oscar oscars emmy emmys tony tonys grammy grammys sag-aftra box office york los angeles london paris red carpet photos photo watch january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday one two three four five part chapter episode executive producer producers musical documentary doc drama thriller comedy horror opening weekend million billion ceo international national theater theatre actor actors actress writer book game games live us uk interview renewed renewal returns return look reveals revealed unveils drops takes among about during asian european be to-be honored honor honors signs sign management literary leaders industry global content selects feature race works progress i i'm i've i'd i'll it's don't we we're you you're he he's she she's they my me our not no yes can could should would might must do does did just like got getting make makes made making take taking go going goes come comes coming see seen know think want wants need talk talks talking explains explain tells tell told all any some every other another own much many still again always never ever here there now then so if or but nor yet too very really even only also because while until before between against without within through across around behind beyond under above near this that these those which whose being been am done ahead early late latest old young big bigger biggest small great good bad high low long short full top-grossing highest-grossing second third fourth fifth final next last 1st 2nd 3rd day days week weeks month year years time times today night morning team company studio's head chief officer president boss founder names named name joined joining star's returning debut debuts drama's series' summit karlovy vary zurich venice toronto cannes berlin sundance tiff doha locarno busan tribeca annecy market awards' people life love story stories update updates friday's deal rights sales sells acquires picks buys lead leads led adds add boards board wins win winner winners nominees nominations nominated reaction reactions critics performance performances concert music song songs album artist artists filmmaker filmmakers producing production productions development distribution streaming streamer broadcast network networks channel digital creative entertainment media group pictures pics partners partnership launches launch inside look's watch's listen photos' video's clip clips scene scenes role roles character characters part's set's original special event events live-action animated animation action supernatural psychological crime mystery sci-fi fantasy biopic reboot sequel prequel spinoff franchise adaptation remake revival tour stage play plays opens open closes closing extends extension".split(" "));
function subjNorm(t: string){return String(t||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[\u2018\u2019\u02bc]/g,"'").replace(/[\u201c\u201d]/g,'"');}
function subjNames(t: string){const out: string[]=[];for(let w of t.replace(/'s\b/g,"").split(/[^A-Za-z0-9'-]+/)){w=w.replace(/^['-]+|['-]+$/g,"");if(w.length<2||!/^[A-Z0-9]/.test(w)||/^\d+$/.test(w))continue;const l=w.toLowerCase();if(!SUBJ_STOP.has(l))out.push(l);}return out;}
function subjKey(t: string){
  const s=subjNorm(t),titles: string[]=[],pairs: string[]=[];
  const re=/(^|[\s(:;,-])['"]([A-Z0-9].*?)['"](?=$|[\s).,:;!?-])/g;let m;
  while((m=re.exec(s))){
    const ws=m[2].split(/\s+/);
    if(ws.length>1&&ws.some(w=>w.length>4&&/^[a-z]/.test(w)))continue; // a spoken quote, not a title
    const q=m[2].toLowerCase().replace(/[^a-z0-9: ]+/g,"").replace(/^the /,"").trim();
    if(q.length>=4&&q.split(" ").length<=9&&!SUBJ_STOP.has(q))titles.push(q);
  }
  const W=s.replace(/'s\b/g,"").split(/\s+/);
  for(let i=1;i<W.length;i++){
    if(/[,.:;!?)'"]$/.test(W[i-1])||/^['"(]/.test(W[i]))continue;
    const a=subjNames(W[i-1]),b=subjNames(W[i]);
    if(a.length===1&&b.length===1)pairs.push(a[0]+" "+b[0]);
  }
  return {titles,names:new Set(subjNames(s)),pairs:new Set(pairs)};
}
function sameSubject(a: SubjKey,b: SubjKey){
  for(const x of a.titles)for(const y of b.titles){
    if(x===y||x.split(":")[0]===y||y.split(":")[0]===x)return true;
    const s=x.length<y.length?x:y,l=s===x?y:x;
    if(s.includes(" ")&&s.length>=8&&(" "+l+" ").includes(" "+s+" "))return true;
  }
  let n=0;for(const x of a.names)if(b.names.has(x)&&++n>=3)return true;
  for(const p of a.pairs)if(b.pairs.has(p))return true;
  return false;
}
// Standing guides, not news (owner, 2026-12-28: "why are there repetitive news"). Playbill keeps re-dating the same
// pages (Broadway rush/lottery policies, the Off-Broadway copy of it, "Schedule of Upcoming..."), so they come back as
// new. They share no names, so sameSubject() can't see them: leave them out altogether.
const GUIDE = /\b(rush|lottery|standing room|ticket)\b.*\bpolic(y|ies)\b|\bschedule of\b.*\b(shows?|closings?|openings?|broadway)\b|^upcoming cast recordings$/i;

// Same photo under another outlet's address (Deadline and Variety share picture files).
function photoName(u: string): string {
  const m = String(u || "").split("?")[0].match(/([^\/]{9,})$/);
  return m ? m[1].toLowerCase() : "";
}

// ─── Same-story guard (owner, 2026-11-17) ───────────────────────────────────
// Different outlets cover the same news (Deadline + Variety both ran the Jafar Panahi
// sentence story). The source_url/image dedupe can't see that, so before writing a
// story we ask: is this the same EVENT as anything published in the last few days?
// Gemini decides; if Gemini is unavailable a strict name-overlap rule decides.
const NAME_STOP = new Set(["The","A","An","And","Of","In","On","At","To","For","With","From","By","As","Is","Are","Its","After","Over","New","Film","Films","Movie","TV","Series","Season","First","Trailer","Review","Exclusive","Studio","Studios","Festival","Awards","Show","Star","Stars","Cast","Casting","Director","Netflix","HBO","Disney","Amazon","Apple","Hollywood","Broadway","Says","Sets","Gets","Lands","Joins","Will","How","Why","What","Who","Up","Out","Back","Off","Into","Than"]);
function nameTokens(t: string): Set<string> {
  const out = new Set<string>();
  for (const w of (t || "").replace(/[’']s\b/g, "").split(/[^A-Za-z0-9À-ÿ'-]+/)) {
    if (w.length < 3 || !/^[A-ZÀ-Ý]/.test(w) || NAME_STOP.has(w)) continue;
    out.add(w.toLowerCase());
  }
  return out;
}
function nameOverlap(a: string, b: string): number {
  const A = nameTokens(a), B = nameTokens(b);
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return n;
}
let _model = "";
async function flashModel(key: string): Promise<string> {
  if (_model) return _model;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(key)}`);
    const d = await r.json();
    const names = (d?.models || [])
      .filter((m: { name: string; supportedGenerationMethods?: string[] }) => /^models\/gemini-\d+(\.\d+)?-flash$/.test(m.name) && (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m: { name: string }) => m.name.replace(/^models\//, ""));
    const ver = (n: string) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || "0");
    names.sort((x: string, y: string) => ver(y) - ver(x));
    _model = names[0] || "gemini-flash-latest";
  } catch (_) { _model = "gemini-flash-latest"; }
  return _model;
}
// true = same story as one of `recent`. Only headlines that share at least one name are
// sent to Gemini, so unrelated news never costs a call.
async function isSameStory(key: string | null, title: string, recent: string[]): Promise<boolean> {
  const close = recent.filter((r) => nameOverlap(title, r) >= 1).slice(0, 25);
  if (!close.length) return false;
  if (key) {
    try {
      const model = await flashModel(key);
      const list = close.map((r, i) => `${i + 1}. ${r}`).join("\n");
      const prompt = `A news site must never publish the same news event twice, even when two outlets word it differently.\nNEW headline: ${title}\n\nAlready published:\n${list}\n\nIs the NEW headline reporting the SAME underlying news event (same people and the same development) as any already-published one? A different development about the same person or project (e.g. a casting announcement vs. a later trailer) is NOT the same. Reply with only JSON: {"same": <number of the matching line, or 0>}.`;
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: "application/json" } }),
      });
      if (r.ok) {
        const j = await r.json();
        const text = (j?.candidates?.[0]?.content?.parts || []).map((p: { text?: string }) => p.text || "").join(" ");
        const m = text.match(/"same"\s*:\s*(\d+)/);
        if (m) return parseInt(m[1], 10) > 0;
      }
    } catch (_) { /* fall through to the name rule */ }
  }
  // No model answer: treat as the same story only on a strong match (3+ shared names).
  return close.some((r) => nameOverlap(title, r) >= 3);
}

// Safe fallback: an original CastSlate blurb built from the headline only.
function fallbackRewrite(title: string, source: string, category: Category) {
  const headline = title.replace(/\s*[\|\-–—]\s*[^|\-–—]*$/, "").trim() || title;
  const cat = category.toLowerCase();
  const excerpt = `A ${cat} development CastSlate is tracking for what it could mean for casting and working actors.`;
  const body =
    `A developing ${cat} story is drawing attention across the industry: “${headline}.” In a business that moves on momentum, developments like this tend to ripple outward into casting decisions, production timelines, and the kinds of roles that open up next.\n\n` +
    `For performers, the practical question is always the same — does this change where the work is, or who is being seen for it? Shifts in ${cat} activity often precede new auditions, recasts, or expanded ensembles, and the people who track them early tend to be the first in the room.\n\n` +
    `The broader takeaway is that timing and preparation matter. A current profile, a ready reel, and a clear sense of one's casting lane turn a passing headline into a real opportunity.\n\n` +
    `Written by CastSlate Staff.`;
  return { headline, excerpt, body };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

  // Caller authentication (verify_jwt is off so the cron token can pass).
  // Allowed: pg_cron (Bearer = news_refresh_token from Vault), server-side calls
  // with the service-role key, and logged-in admin / super_admin users.
  try {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ ok: false, error: "unauthorized" }, 401);
    let allowed = token === SERVICE_KEY;
    const sbAuth = createClient(SUPABASE_URL, SERVICE_KEY);
    if (!allowed) {
      const { data: refreshToken } = await sbAuth.rpc("news_get_refresh_token");
      allowed = typeof refreshToken === "string" && refreshToken.length > 0 && token === refreshToken;
    }
    if (!allowed) {
      const { data: userData } = await sbAuth.auth.getUser(token);
      const uid = userData?.user?.id;
      if (uid) {
        const { data: prof } = await sbAuth.from("profiles").select("user_type").eq("id", uid).maybeSingle();
        allowed = !!prof && ["admin", "super_admin"].includes((prof as { user_type: string }).user_type);
      }
    }
    if (!allowed) return json({ ok: false, error: "unauthorized" }, 401);
  } catch (_) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  try {
    const sb = createClient(SUPABASE_URL, SERVICE_KEY);

    // Gemini key lives in Vault (read via service-role-only RPC).
    let geminiKey: string | null = null;
    try {
      const { data } = await sb.rpc("news_get_gemini_key");
      if (data && typeof data === "string") geminiKey = data;
    } catch (_) { /* no key configured */ }

    // Per-source cap so one feed can't dominate; overall cap keeps it compact.
    const PER_SOURCE = 3;
    const candidates: { item: FeedItem; source: string; category: Category }[] = [];
    // Next stories in each feed, used only when a first pick is a repeat or has no good photo.
    const spare: typeof candidates = [];
    const PER_SOURCE_SPARE = 5;

    for (const feed of FEEDS) {
      try {
        const res = await fetch(feed.url, { headers: { "User-Agent": "CastSlateNewsBot/1.0" } });
        if (!res.ok) continue;
        const xml = await res.text();
        const items = parseRss(xml).filter((it) => it.title && it.link);
        let taken = 0;
        for (const it of items) {
          if (taken >= PER_SOURCE + PER_SOURCE_SPARE) break;
          const hay = `${it.title} ${it.description}`;
          if (!RELEVANT.test(hay)) continue;
          if (GUIDE.test(it.title)) continue; // a standing guide, not a story
          if (!it.image) continue; // source-only images: skip items with no own image
          (taken < PER_SOURCE ? candidates : spare).push({ item: it, source: feed.name, category: pickCategory(hay, feed.defaultCat) });
          taken++;
        }
      } catch (_) { /* skip a failing feed, keep going */ }
    }

    candidates.push(...spare);

    // Dedupe against what we already stored (by source_url and by image).
    const existing = new Set<string>();
    const usedImg = new Set<string>();
    {
      const { data: recent } = await sb.from("news_articles")
        .select("source_url,image_url,original_image_url").order("written_at", { ascending: false }).limit(60);
      for (const r of (recent || []) as Array<{ source_url: string; image_url: string; original_image_url: string }>) {
        if (r.source_url) existing.add(r.source_url);
        if (r.image_url) usedImg.add(r.image_url);
        if (r.original_image_url) { usedImg.add(r.original_image_url); usedImg.add(photoName(r.original_image_url)); }
      }
    }

    // The same page never runs twice, however long ago it ran (the list above only goes back 60 stories).
    {
      const links = [...new Set(candidates.map((c) => c.item.link))];
      for (let i = 0; i < links.length; i += 15) {
        const { data: old } = await sb.from("news_articles").select("source_url").in("source_url", links.slice(i, i + 15));
        for (const r of (old || []) as Array<{ source_url: string }>) existing.add(r.source_url);
      }
    }

    usedImg.delete("");

    // Headlines published in the last 4 days (ours + the source's), for the same-story guard.
    const recentTitles: string[] = [];
    const recentSubjects: SubjKey[] = [];
    {
      const since = new Date(Date.now() - 4 * 864e5).toISOString();
      const { data: rec } = await sb.from("news_articles").select("headline,original_headline,written_at")
        .eq("published", true).gte("written_at", since).order("written_at", { ascending: false }).limit(80);
      for (const r of (rec || []) as Array<{ headline: string; original_headline: string; written_at: string }>) {
        if (r.original_headline) recentTitles.push(r.original_headline);
        else if (r.headline) recentTitles.push(r.headline);
        if (Date.now() - Date.parse(r.written_at) < 2.5 * 864e5) recentSubjects.push(subjKey(r.original_headline || r.headline));
      }
    }

    let added = 0;
    let skippedNoImg = 0;
    const skippedSameStory: string[] = [];
    // Cap new articles per invocation so the run finishes within the 150s limit.
    const MAX_NEW = 6;
    for (const c of candidates) {
      if (added >= MAX_NEW) break;
      if (existing.has(c.item.link)) continue;

      // SOURCE-ONLY, LANDSCAPE-ONLY image gate (before the costly rewrite).
      const srcImg = c.item.image;
      if (!srcImg || usedImg.has(srcImg) || usedImg.has(photoName(srcImg))) continue;
      const subject = subjKey(c.item.title);
      if (recentSubjects.some((s) => sameSubject(subject, s))) { skippedSameStory.push(`${c.source}: ${c.item.title}`); continue; }
      if (!(await isLandscapeImage(srcImg))) { skippedNoImg++; continue; }
      if (await isSameStory(geminiKey, c.item.title, recentTitles)) { skippedSameStory.push(`${c.source}: ${c.item.title}`); continue; }

      const rewritten =
        (geminiKey ? await geminiRewrite(geminiKey, c.item.title, c.item.description, c.source, c.category) : null)
        || (await aiRewrite(c.item.title, c.item.description, c.source, c.category))
        || fallbackRewrite(c.item.title, c.source, c.category);
      const baseSlug = slugify(rewritten.headline) || slugify(c.item.title) || `story-${Date.now()}`;
      const slug = `${baseSlug}-${Math.random().toString(36).slice(2, 6)}`;
      const written = new Date().toISOString();
      const fetched = c.item.pubDate ? new Date(c.item.pubDate).toISOString() : written;
      usedImg.add(srcImg);
      if (photoName(srcImg)) usedImg.add(photoName(srcImg));
      const { error } = await sb.from("news_articles").insert({
        slug,
        headline: rewritten.headline,
        excerpt: rewritten.excerpt,
        body: rewritten.body,
        category: c.category,
        // Source-only image — the publisher's own RSS thumbnail (landscape).
        image_url: srcImg,
        original_headline: c.item.title || null,
        original_image_url: srcImg,
        source_name: c.source,
        source_url: c.item.link,
        author: "CastSlate Staff",
        status: "published",
        published: true,
        fetched_at: isNaN(Date.parse(fetched)) ? written : fetched,
        written_at: written,
      });
      if (!error) { added++; recentTitles.unshift(c.item.title); recentSubjects.push(subject); }
      // Pace requests to stay under Gemini's free-tier per-minute limit.
      if (geminiKey && added < MAX_NEW) await sleep(3000);
    }

    // Retire published stories whose source image has disappeared (reversible:
    // published=false, status='archived'; same as the 2026-06-23 cleanup). The
    // site's NewsSection also drops a card whose image fails, as a backstop.
    const retired: string[] = [];
    {
      const { data: live } = await sb.from("news_articles")
        .select("slug,image_url,original_image_url")
        .eq("published", true).eq("status", "published")
        .order("written_at", { ascending: false }).limit(24);
      const rows = (live || []) as Array<{ slug: string; image_url: string; original_image_url: string }>;
      const checks = await Promise.all(rows.map(async (r) => {
        const u = r.original_image_url || r.image_url;
        if (!u) return null;
        if ((await imageStatus(u)) !== "gone") return null;
        await sleep(1500);
        return (await imageStatus(u)) === "gone" ? r.slug : null;
      }));
      for (const slug of checks) {
        if (!slug) continue;
        const { error } = await sb.from("news_articles").update({ published: false, status: "archived" }).eq("slug", slug);
        if (!error) retired.push(slug);
      }
    }

    // Stamp the run.
    await sb.from("site_settings").update({ news_last_run: new Date().toISOString() }).eq("id", 1);

    return json({ ok: true, added, retiredBrokenImage: retired, scanned: candidates.length, skippedNonLandscape: skippedNoImg, skippedSameStory, model: geminiKey ? "gemini" : (ANTHROPIC_API_KEY ? "claude" : "fallback") });
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message || e) }, 500);
  }
});
