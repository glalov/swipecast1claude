// node drive.mjs PORT PATH LABEL MODE : real Mobile Safari in the iPhone simulator through safaridriver
import {spawn,execSync} from 'child_process';import fs from 'fs';
const [,,PORT,P,LABEL,MODE='all']=process.argv;const D='http://127.0.0.1:4799';
const sd=spawn('safaridriver',['-p','4799'],{stdio:'inherit'});const zz=ms=>new Promise(r=>setTimeout(r,ms));for(let i=0;i<40;i++){await zz(500);try{await fetch(D+'/status');break}catch(_){}}
const J=async(m,u,b)=>{const T0=Date.now();const r=await fetch(D+u,{signal:AbortSignal.timeout(100000),method:m,headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const j=await r.json();if(j.value&&j.value.error)throw Error(JSON.stringify(j.value).slice(0,500));return j.value};
let S;for(let i=0;i<3;i++){try{S=await J('POST','/session',{capabilities:{alwaysMatch:{browserName:'Safari',pageLoadStrategy:'none',platformName:'iOS','safari:useSimulator':true,'safari:deviceUDID':process.env.UDID}}});break}catch(e){console.log('session',e.message);await zz(5000)}}
const s='/session/'+S.sessionId;console.log('caps',JSON.stringify(S.capabilities).slice(0,300));
const X=src=>J('POST',s+'/execute/sync',{script:'return ('+src+')',args:[]});
const rec=process.env.REC?spawn('xcrun',['simctl','io',process.env.UDID,'recordVideo','--codec=h264','-f',`out/${LABEL}.mov`],{stdio:'ignore'}):null;if(rec)await zz(1500);
console.log('open',new Date().toISOString());await J('POST',s+'/url',{url:`http://localhost:${PORT}${P}`});
await zz(9000);console.log('opened',new Date().toISOString());
const swipe=async(y1,y2,ms)=>J('POST',s+'/actions',{actions:[{type:'pointer',id:'f',parameters:{pointerType:'touch'},actions:[{type:'pointerMove',duration:0,x:190,y:y1},{type:'pointerDown',button:0},{type:'pointerMove',duration:ms,x:190,y:y2},{type:'pointerUp',button:0}]}]});
const marks=[];const info=()=>X('[Math.round(performance.now()),Math.round(scrollY),innerHeight,document.body.scrollHeight]');
marks.push(await info());let lastY=-1,n=0;
if(MODE!=='open')for(;n<45;n++){await swipe(560,130,260);await zz(650);const i=await info();marks.push(i);if(i[1]===lastY)break;lastY=i[1]}
const sec=await X(`[...document.querySelectorAll('section,footer,#mon')].map(e=>{const r=e.getBoundingClientRect();return [String(e.className||e.id||e.nodeName).slice(0,26),Math.round(r.top+scrollY),Math.round(r.height)]})`);
const out={F:await X('__F'),R:await X('window.__R||[]'),E:await X('window.__E||[]'),marks,sec,snow:await X('window.__csSnowAstro||null'),vid:await X("[...document.querySelectorAll('video')].map(v=>[(v.currentSrc||'').split('/').pop(),v.paused,v.currentTime|0,v.videoWidth])")};
fs.writeFileSync(`out/${LABEL}.json`,JSON.stringify(out));
if(rec){rec.kill('SIGINT');await zz(2500)}
await J('DELETE',s).catch(()=>{});sd.kill();
const F=out.F,sm=a=>{const c=a.map(f=>f[2]).sort((x,y)=>x-y),g=a.map(f=>f[1]);return `n${String(a.length).padStart(4)} late>25 ${String(g.filter(x=>x>25).length).padStart(3)} late>50 ${String(g.filter(x=>x>50).length).padStart(3)} max ${String(Math.max(0,...g)|0).padStart(4)} cost p50 ${c[c.length>>1]} p95 ${c[c.length*.95|0]} max ${c[c.length-1]}`};
console.log('=== '+LABEL,'errors',JSON.stringify(out.E),'snow',JSON.stringify(out.snow),'resizes',JSON.stringify(out.R),'videos',JSON.stringify(out.vid));
console.log('OPENING per 0.5s');for(let t=0;t<9000;t+=500)console.log(String(t).padStart(5),sm(F.filter(f=>f[0]>=t&&f[0]<t+500)));
console.log('SCROLL');for(let i=0;i+1<marks.length;i++){const y=marks[i][1]+380,c=sec.filter(z=>z[1]<=y&&y<z[1]+z[2]).sort((a,b)=>a[2]-b[2])[0];const a=F.filter(f=>f[0]>=marks[i][0]&&f[0]<marks[i+1][0]);console.log(String(marks[i][1]).padStart(6),(c?c[0]:'-').padEnd(26),sm(a))}
/* page height or scroll jumps while scrolling */
const hj=[];for(let i=1;i<F.length;i++){if(F[i][5]!==F[i-1][5]&&F[i][0]>4000)hj.push([F[i][0],F[i][3],F[i-1][5],F[i][5]])}console.log('height changes',JSON.stringify(hj.slice(0,60)));
process.exit(0);
