// node run.mjs ENGINE PORT LABEL PATH PROFILES
import fs from 'fs';import * as pw from 'playwright';import {sum} from './sum.mjs';
const [,,ENG,PORT,LABEL,PATHS='/',PROF='fast,slow']=process.argv;fs.mkdirSync('out',{recursive:true});
const NET={fast:[25000,40],mid:[8000,60],slow:[1600,150]};const probe=fs.readFileSync('probe.js','utf8');
const b=ENG==='webkit'?await pw.webkit.launch():await pw.chromium.launch({channel:'chrome',args:['--autoplay-policy=no-user-gesture-required','--enable-unsafe-swiftshader']});
const O=ENG==='webkit'?{...pw.devices['iPhone 15']}:{viewport:{width:412,height:780},deviceScaleFactor:2.625,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 14; SM-A156U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Mobile Safari/537.36'};
for(const P of PATHS.split(',')){const warm=await b.newContext(O);{const p=await warm.newPage();await fetch(`http://localhost:${PORT}/__set?k=0&r=0`);await p.goto(`http://localhost:${PORT}${P}`);await p.waitForTimeout(9000);await p.evaluate(async()=>{for(let y=0;y<document.documentElement.scrollHeight;y+=600){scrollTo(0,y);await new Promise(r=>setTimeout(r,120))}}).catch(()=>{});await p.waitForTimeout(1500)}await warm.close();
for(const pr of PROF.split(',')){const c=await b.newContext(O);const p=await c.newPage();await c.route(/facebook|google-analytics|googletagmanager|doubleclick|google\.com/,r=>r.abort());const L=[LABEL,ENG,pr,P.replace(/\W+/g,'_')].join('-');
await p.addInitScript('window.__K='+NET[pr][0]/1000);await p.addInitScript(probe);await fetch(`http://localhost:${PORT}/__set?k=${NET[pr][0]}&r=${NET[pr][1]}`);
if(ENG!=='webkit'){const s=await c.newCDPSession(p);await s.send('Emulation.setCPUThrottlingRate',{rate:4})}
try{await p.goto(`http://localhost:${PORT}${P}`,{waitUntil:'commit'});
await p.waitForFunction(()=>window.__CS_INTRO_DONE&&document.querySelector('main')&&document.querySelector('main').innerText.length>200,null,{timeout:90000,polling:200});
await p.waitForTimeout(P==='/'?3500:1500);if(process.env.SHOT)await p.screenshot({path:`out/${L}-top.jpg`,type:'jpeg',quality:50,scale:'css'});
await p.evaluate(()=>window.__scroll(900,600));
if(P==='/')await p.waitForTimeout(1000);
const D=await p.evaluate(()=>{const D=window.__D;D.vh=innerHeight;D.mode=JSON.stringify([window.__csSlowNet,window.__csLight,window.__csSnowOn]);D.fonts=performance.getEntriesByType('resource').filter(e=>/woff2/.test(e.name)).map(e=>[e.name.split('/').pop().slice(0,24),e.startTime|0,e.responseEnd|0]);return D});
const log=await (await fetch(`http://localhost:${PORT}/__log`)).json();fs.writeFileSync(`out/${L}.json`,JSON.stringify({D,log}));console.log(sum(L,D,log))}catch(e){console.log('FAIL',L,String(e).slice(0,300));try{console.log(JSON.stringify(await p.evaluate(()=>({i:window.__CS_INTRO_DONE,e:window.__D&&window.__D.err,b:document.body.innerText.slice(0,200)}))))}catch(_){}}
await c.close()}}
await b.close();
