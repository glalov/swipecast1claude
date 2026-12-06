// Story Bank checks. Usage: node bank-originality.cjs <seeds.js> <board.json> [bank.json]
const fs=require("fs");
const src=fs.readFileSync("/Users/georgi/Desktop/swipecast claude/swipecast-full.jsx","utf8");
const re=/\{k:"([^"]+)"[\s\S]{0,400}?p:"([^"]+)"(?:,\s*h:"([^"]*)")?(?:,\s*h2:"([^"]*)")?/g;
const built=[];let m;while((m=re.exec(src)))built.push({k:m[1],t:[m[2],m[3],m[4]].join(" ")});
const ttls=[...src.matchAll(/ttl:\[([^\]]+)\]/g)].flatMap(x=>x[1].split(/","/).map(t=>t.replace(/"/g,"").trim().toLowerCase()));
const bankPrev=(process.argv[4]?require(require("path").resolve(process.argv[4])):[]).map(b=>b.seed||b);
const board=require(require("path").resolve(process.argv[3]||"./board.json"));
const STOP=new Set("the a an and or of in on at to for with by from who his her their its is are was be has have had that this one two every each into out up down when while after before about than then not nobody someone own same last first new old night day".split(" "));
const W=t=>new Set(String(t).toLowerCase().replace(/[^a-z ]/g," ").split(/\s+/).filter(w=>w.length>3&&!STOP.has(w)).map(w=>w.replace(/(ing|ed|es|s)$/,"")));
const seeds=require(require("path").resolve(process.argv[2]||"./seeds.js"));
console.log("built-in seeds:",built.length,"titles:",ttls.length);
for(const s of seeds){
  const a=W([s.p,s.h,s.h2].join(" "));
  const sc=[...built.filter(b=>b.k!==s.k).map(b=>({k:b.k,t:b.t,src:"seed"})),...board.map(c=>({k:c.title,t:c.tagline+" "+c.synopsis,src:"board"})),...bankPrev.filter(b=>b.k!==s.k).map(b=>({k:b.k,t:[b.p,b.h,b.h2].join(" "),src:"bank"}))].map(b=>{const B=W(b.t);let n=0;const sh=[];a.forEach(x=>{if(B.has(x)){n++;sh.push(x);}});return {...b,n,sh};}).sort((x,y)=>y.n-x.n).slice(0,2);
  const tt=s.ttl.filter(t=>ttls.includes(t.toLowerCase())||bankPrev.some(b=>(b.ttl||[]).some(x=>x.toLowerCase()===t.toLowerCase()))||board.some(c=>String(c.title).toLowerCase()===t.toLowerCase()));
  console.log(s.k,"| top:",sc.map(x=>`${x.src}:${x.k}(${x.n}:${x.sh.join(",")})`).join("  "),tt.length?"| TITLE CLASH "+tt:"");
}
