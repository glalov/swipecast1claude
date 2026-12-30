// node hold.mjs ENGINE PORT LABEL : castings + news answer 7 s late, visitor already below: does what they look at move?
import fs from 'fs';import * as pw from 'playwright';const [,,ENG,PORT,LABEL]=process.argv;
const b=ENG==='webkit'?await pw.webkit.launch():await pw.chromium.launch({channel:'chrome'});const c=await b.newContext(ENG==='webkit'?{...pw.devices['iPhone 15'],serviceWorkers:'block'}:{viewport:{width:412,height:780},isMobile:true,hasTouch:true,serviceWorkers:'block'});const p=await c.newPage();
await p.addInitScript(fs.readFileSync('probe.js','utf8'));await fetch(`http://localhost:${PORT}/__set?k=0&r=0`);
let late=true;for(const u of['**/api/castings-feed*','**/api/public-info*'])await p.route(u,async r=>{if(late)await new Promise(f=>setTimeout(f,6000));await r.continue()});
await p.goto(`http://localhost:${PORT}/`,{waitUntil:'commit'});await p.waitForFunction(()=>window.__CS_INTRO_DONE&&document.querySelector('.he'),null,{timeout:60000,polling:100});
const o=await p.evaluate(async()=>{const n=()=>document.querySelector('.news-sec')?1:0;const d=document.documentElement;const e=[...document.querySelectorAll('section')].filter(s=>s.offsetHeight>300).pop();scrollTo(0,e.getBoundingClientRect().top+scrollY-60);await new Promise(r=>setTimeout(r,200));const R=[];const t0=performance.now();let last=null;
await new Promise(res=>{const f=()=>{const y=Math.round(e.getBoundingClientRect().top);if(last===null||Math.abs(y-last)>3){R.push([Math.round(performance.now()-t0),y,Math.round(scrollY),d.scrollHeight,n()]);last=y}performance.now()-t0<9000?requestAnimationFrame(f):res()};f()});return {sec:e.className||e.id,R}});
console.log('HOLD',LABEL,ENG,JSON.stringify(o));await b.close();
