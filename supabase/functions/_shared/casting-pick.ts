// Which castings to show one actor, and how to label them (2026-12-22, first-submission
// reminder). matches / castingAgeOk / canonicalProjectType are copied from
// premium-upsell/deployed.ts; keep the two in step.
// deno-lint-ignore-file no-explicit-any
import { genderFit, castingFitsGender } from "./role-gender.ts";

const TYPE_ICON_SET = new Set<string>(["Feature Film", "Short Film", "Student Film", "Independent Film", "Documentary", "Experimental Film", "TV Series", "TV Pilot", "Web Series", "Streaming Series", "Limited Series", "Miniseries", "Vertical Series", "Pilot Presentation", "Commercial", "Social Media Ad", "Branded Content", "Spec Commercial", "Ad Campaign", "Promo Video", "Product Demo", "Corporate Video", "Industrial / Training Video", "Educational Video", "Public Service Announcement", "Music Video", "Voiceover", "Podcast / Audio Drama", "Animation", "Video Game", "Theater", "Off-Broadway Theater", "Off-Off-Broadway Theater", "Musical Theater", "Workshop / Staged Reading", "Table Read", "Dance Project", "Performance Art", "Live Event", "Hosting / Presenter", "Reality / Docu-Series", "Lifestyle / Unscripted", "Modeling", "Print Campaign", "Photo Shoot", "Influencer / UGC Content", "Proof of Concept", "Sizzle Reel", "Pitch Trailer", "Background / Extras", "Stand-In", "Body Double", "Stunts", "Motion Capture", "Other"]);
const TYPE_ALIASES: Record<string, string> = { "film": "Feature Film", "film & tv": "Feature Film", "low-budget indie film": "Independent Film", "indie film": "Independent Film", "tv": "TV Series", "pilot": "TV Pilot", "internet": "Web Series", "digital & new media": "Web Series", "commercials & branded content": "Branded Content", "brand ambassador": "Branded Content", "influencer campaign": "Influencer / UGC Content", "ugc ad": "Influencer / UGC Content", "creator collaboration pool": "Influencer / UGC Content", "industrial": "Industrial / Training Video", "industrial video": "Industrial / Training Video", "explainer video": "Educational Video", "hand model": "Modeling", "beauty shoot": "Photo Shoot", "e-commerce shoot": "Photo Shoot", "lifestyle print": "Print Campaign", "animation voiceover": "Voiceover", "voiceover roster": "Voiceover", "video game voiceover": "Video Game", "vr / ar project": "Video Game", "performance capture": "Motion Capture", "theater & musicals": "Theater", "broadway": "Musical Theater", "theater workshop submissions": "Workshop / Staged Reading", "trade show": "Live Event", "comedy sketch talent pool": "Web Series", "commercial talent pool": "Commercial", "horror short talent pool": "Short Film", "indie short film talent pool": "Short Film", "music video talent pool": "Music Video", "experimental film roster": "Experimental Film", "podcast guest / on-camera segment pool": "Podcast / Audio Drama", "open talent pool": "Other", "self-tape showcase": "Other", "actor profile review opportunity": "Other", "película": "Feature Film", "película independiente": "Independent Film", "cortometraje": "Short Film", "serie de tv": "TV Series", "comercial": "Commercial", "teatro": "Theater", "modelaje": "Modeling", "video musical": "Music Video", "locución": "Voiceover" };
function canonicalProjectType(raw: unknown): string {
  if(!raw) return "Other";
  const t=String(raw).trim();
  if(TYPE_ICON_SET.has(t)) return t;
  const k=t.toLowerCase();
  if(TYPE_ALIASES[k]) return TYPE_ALIASES[k];
  const has=(x: string)=>k.includes(x);
  if(has("talent pool")||has("roster")||has("showcase")||has("submissions")){
    if(has("voice")) return "Voiceover";
    if(has("commercial")) return "Commercial";
    if(has("music")) return "Music Video";
    if(has("theater")||has("theatre")) return "Workshop / Staged Reading";
    if(has("short")) return "Short Film";
    if(has("film")) return "Independent Film";
    return "Other";
  }
  if(has("voiceover")||has("voice over")) return "Voiceover";
  if(has("podcast")||has("audio")) return "Podcast / Audio Drama";
  if(has("music video")) return "Music Video";
  if(has("animation")) return "Animation";
  if(has("game")) return "Video Game";
  if(has("capture")||has("mocap")) return "Motion Capture";
  if(has("stunt")) return "Stunts";
  if(has("background")||has("extra")) return "Background / Extras";
  if(has("stand-in")||has("stand in")) return "Stand-In";
  if(has("double")) return "Body Double";
  if(has("model")||has("beauty")) return "Modeling";
  if(has("print")||has("editorial")) return "Print Campaign";
  if(has("photo")||has("shoot")) return "Photo Shoot";
  if(has("ugc")||has("influencer")||has("creator")) return "Influencer / UGC Content";
  if(has("musical")) return "Musical Theater";
  if(has("off-off")) return "Off-Off-Broadway Theater";
  if(has("off-broadway")) return "Off-Broadway Theater";
  if(has("staged reading")||has("workshop")) return "Workshop / Staged Reading";
  if(has("table read")) return "Table Read";
  if(has("dance")) return "Dance Project";
  if(has("theater")||has("theatre")||has("broadway")) return "Theater";
  if(has("live event")||has("trade show")) return "Live Event";
  if(has("host")||has("presenter")) return "Hosting / Presenter";
  if(has("reality")||has("docu-series")) return "Reality / Docu-Series";
  if(has("lifestyle")||has("unscripted")) return "Lifestyle / Unscripted";
  if(has("documentary")) return "Documentary";
  if(has("industrial")||has("training")) return "Industrial / Training Video";
  if(has("corporate")) return "Corporate Video";
  if(has("educational")||has("explainer")) return "Educational Video";
  if(has("announcement")||has("psa")) return "Public Service Announcement";
  if(has("branded")) return "Branded Content";
  if(has("social")) return "Social Media Ad";
  if(has("spec commercial")) return "Spec Commercial";
  if(has("campaign")) return "Ad Campaign";
  if(has("promo")) return "Promo Video";
  if(has("product")) return "Product Demo";
  if(has("commercial")||has("advert")) return "Commercial";
  if(has("sizzle")) return "Sizzle Reel";
  if(has("pitch")) return "Pitch Trailer";
  if(has("proof of concept")) return "Proof of Concept";
  if(has("vertical")) return "Vertical Series";
  if(has("miniseries")) return "Miniseries";
  if(has("limited")) return "Limited Series";
  if(has("streaming")) return "Streaming Series";
  if(has("web series")) return "Web Series";
  if(has("presentation")) return "Pilot Presentation";
  if(has("pilot")) return "TV Pilot";
  if(has("series")||has("tv")||has("television")) return "TV Series";
  if(has("student")) return "Student Film";
  if(has("experimental")) return "Experimental Film";
  if(has("short")) return "Short Film";
  if(has("independent")||has("indie")) return "Independent Film";
  if(has("feature")||has("film")) return "Feature Film";
  return "Other";
}
function matches(prefs: any, c: any): boolean {
  const loc=(c.location||"").toLowerCase();
  const open=!loc||loc.includes("nationwide")||loc.includes("remote")||loc.includes("worldwide")||loc.includes("any");
  const cities=((prefs.preferred_cities)||[]).filter(Boolean);
  if(!open&&cities.length>0){
    if(!cities.some((city:string)=>{ const cl=city.toLowerCase().trim(); return loc.includes(cl)||cl.includes(loc.split(",")[0].trim()); })) return false;
  }
  const up=((prefs.union_preference)||"any").toLowerCase();
  if(up!=="any"){
    const cu=(c.union_status||"").toLowerCase();
    const isU=cu.includes("sag")||cu.includes("aea")||cu.includes("union");
    const nonU=cu.includes("non-union")||cu.includes("non union");
    if(up==="union"&&!isU) return false;
    if(up==="non_union"&&isU&&!nonU) return false;
  }
  const types=((prefs.preferred_project_types)||[]).filter(Boolean);
  if(types.length>0){
    const ct=(c.type||"").toLowerCase();
    if(!types.some((t:string)=>{ const tl=t.toLowerCase(); return ct.includes(tl)||tl.includes(ct); })) return false;
  }
  if(prefs.paid_only&&!c.pay) return false;
  return true;
}

function roleCoversAge(ageRange: any, age: number): boolean {
  if(!ageRange) return true;
  const s=String(ageRange).toLowerCase().replace(/[–—]/g,"-");
  const nums=(s.match(/\d+/g)||[]).map(Number);
  if(nums.length===0) return true;               // "Any", "All ages", etc.
  if(s.includes("+")) return age>=nums[0];        // "18+", "All ages 18+"
  if(nums.length>=2){ const lo=Math.min(nums[0],nums[1]), hi=Math.max(nums[0],nums[1]); return age>=lo&&age<=hi; }
  return true;                                    // single loose number → be lenient
}
function castingAgeOk(c: any, age: number|null|undefined): boolean {
  if(!age || age<=0) return true;                 // no age on file → don't filter
  const roles=c.roles||[];
  if(!roles.length) return true;
  return roles.some((r:any)=>roleCoversAge(r.age_range,age));
}


/** File name (no folder, no .png) of a casting type's icon. */
export const typeSlug = (raw: unknown): string =>
  canonicalProjectType(raw).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** "$175–$250/day" from the role rates, or "" when no role has a rate. */
export function rateText(c: any): string {
  const rated = (c.roles || []).map((x: any) => ({ a: Number(x.rate_amount), u: String(x.rate_unit || "day") })).filter((x: any) => x.a > 0);
  if (!rated.length) return "";
  const same = rated.filter((x: any) => x.u === rated[0].u);
  const lo = Math.min(...same.map((x: any) => x.a)), hi = Math.max(...same.map((x: any) => x.a));
  const m = (n: number) => "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  const u = rated[0].u, sfx = u === "flat" ? " flat" : u === "week" ? "/week" : u === "hour" ? "/hour" : "/day";
  return (lo === hi ? m(lo) : `${m(lo)}–${m(hi)}`) + sfx;
}

/** Newest open, paid castings with their roles. */
export async function loadOpenCastings(sb: any, limit = 60): Promise<any[] | null> {
  const now = new Date().toISOString(), today = now.slice(0, 10);
  const { data: cs, error } = await sb.from("castings").select("id,title,type,location,union_status,pay,slug,created_at")
    .eq("status", "open").eq("published", true)
    .or(`deadline.is.null,deadline.gte.${today}`).or(`expires_at.is.null,expires_at.gte.${today}`)
    .or(`go_live_at.is.null,go_live_at.lte.${now}`).order("created_at", { ascending: false }).limit(limit);
  if (error) { console.error("[casting-pick] castings", error.message); return null; }
  if (!cs?.length) return [];
  const { data: roles, error: e2 } = await sb.from("roles").select("casting_id,age_range,gender,rate_amount,rate_unit").in("casting_id", cs.map((c: any) => c.id));
  if (e2) { console.error("[casting-pick] roles", e2.message); return null; }
  return cs.map((c: any) => ({ ...c, roles: (roles || []).filter((r: any) => r.casting_id === c.id) })).filter((c: any) => c.slug && rateText(c));
}

/** Up to n castings this actor can play, newest first, different types before repeats. */
export function pickCastings(open: any[], person: any, prefs: any, n = 3): any[] {
  const fit = genderFit(person);
  const ok = open.filter((c) => matches(prefs || {}, c) && castingAgeOk(c, person?.age) && castingFitsGender(c, fit));
  const out: any[] = [], seen = new Set<string>();
  for (const c of ok) { const t = canonicalProjectType(c.type); if (out.length < n && !seen.has(t)) { out.push(c); seen.add(t); } }
  for (const c of ok) if (out.length < n && !out.includes(c)) out.push(c);
  return out;
}
