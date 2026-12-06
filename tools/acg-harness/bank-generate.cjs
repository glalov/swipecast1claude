// Story Bank checks. Usage: node bank-generate.cjs <seeds.js> <board.json> [drafts-out.json]
const H="/Users/georgi/Desktop/swipecast claude/tools/acg-harness/";
const {loadACG}=require(H+"load.cjs");
const {ACG,ctx,store}=loadACG();
const seeds=require(require("path").resolve(process.argv[2]||"./seeds.js"));
console.log("added",ACG.addSeeds(seeds));
const board=require(require("path").resolve(process.argv[3]||"./board.json")).map(c=>({...c,status:"open"}));
const existing=board.slice();const seen=[];const got={};const out=[];
for(let r=0;r<30;r++){
  store.clear();
  const batch=ACG.generateBatch("admin",existing,5,seen.slice());
  const lr=ctx.__acgLastRun||{};(lr.rejectLog||[]).forEach(x=>{if(new RegExp(seeds.map(s=>s.c[0].s.replace(/^the /,"")).join("|"),"i").test(JSON.stringify(x)))out.push(JSON.stringify(x).slice(0,500));});
  (lr.rejectLog||[]).forEach(x=>{const k=x.seed||x.k||"";if(String(JSON.stringify(x)).includes("bank-"))out.push("REJECT "+JSON.stringify(x).slice(0,400));});
  for(const raw of batch){
    const sk=String(raw._seedOnlyKey||"");
    ACG.seenRowsFor(raw).forEach(z=>seen.push(z));
    existing.push({...raw,status:"open",roles:raw._roles});
    if(sk.startsWith("seed bank-")){got[sk]=raw;}
  }
}
console.log("bank used:",Object.keys(got).length,"of",seeds.length);
seeds.forEach(s=>{if(!got["seed "+s.k])console.log("UNUSED",s.k);});
out.slice(0,30).forEach(x=>console.log(x));
require("fs").writeFileSync(require("path").resolve(process.argv[4]||"drafts.json"),JSON.stringify(Object.values(got).map(r=>({type:r.type,title:r.title,tagline:r.tagline,synopsis:r.synopsis,crew:r.crew_credits,roles:(r._roles||[]).map(z=>z.name+" | "+z.role_type+" | "+z.age_range+" | "+z.description),probs:ACG.listingProblems(r)})),null,1));
