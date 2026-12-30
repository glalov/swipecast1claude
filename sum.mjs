import fs from 'fs';const L=process.argv[2];const o=JSON.parse(fs.readFileSync('out/'+L+'.json'));const F=o.F;
const sm=a=>{const c=a.map(f=>f[2]).sort((x,y)=>x-y),g=a.map(f=>f[1]);return `n${String(a.length).padStart(4)} >25 ${String(g.filter(x=>x>25).length).padStart(3)} >50 ${String(g.filter(x=>x>50).length).padStart(3)} max ${String(Math.max(0,...g)|0).padStart(4)} cost50 ${c[c.length>>1]} cost95 ${c[c.length*.95|0]} max ${c[c.length-1]}`};
console.log('=== '+L,o.w,o.h,o.dpr,o.ua.slice(0,110),'err',JSON.stringify(o.E),'snow',JSON.stringify(o.snow),'resizes',o.R.length,'end',F[F.length-1]);console.log('videos',JSON.stringify(o.vid.filter(v=>v[0])));
for(let t=0;t<11000;t+=1000)console.log('open',String(t).padStart(6),sm(F.filter(f=>f[0]>=t&&f[0]<t+1000)));
const by={};for(const f of F){if(f[0]<o.t0)continue;const y=f[3]+f[4]/2,c=o.S.filter(z=>z[1]<=y&&y<z[1]+z[2]).sort((a,b)=>a[2]-b[2])[0];(by[c?c[0]:'-']??=[]).push(f)}
for(const k in by)console.log('scroll',k.padEnd(27),sm(by[k]));