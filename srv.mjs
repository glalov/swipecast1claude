// diag only: serves a checkout like the live site (brotli, ranges), one shared throttled line; Supabase + photo host go through a disk cache
import http from 'http';import fs from 'fs';import path from 'path';import crypto from 'crypto';import zlib from 'zlib';
const SB2='https://api.castslate.com';const [,,ROOT,PORT,KBPS='0',RTT='30',CACHE='cache']=process.argv;const SB='https://mvqhqbjjvgkftninjcby.supabase.co',MC='https://media.castslate.com';fs.mkdirSync(CACHE,{recursive:true});
const T={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.mp4':'video/mp4','.jpg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml','.webp':'image/webp','.woff2':'font/woff2'};
let kbps=+KBPS,rtt=+RTT;const conns=[];let last=Date.now(),credit=0,log=[],t00=Date.now();
setInterval(()=>{const n=Date.now();if(!kbps){for(const c of conns.splice(0)){c.r.write(c.b);c.done()}last=n;return}credit=Math.min(credit+kbps*(n-last)/8,kbps*40/8);last=n;
 while(credit>0&&conns.length){const c=conns.shift();if(c.r.destroyed){c.done();continue}const k=Math.min(1460*2,c.b.length);c.r.write(c.b.subarray(0,k));credit-=k;c.b=c.b.subarray(k);if(c.b.length)conns.push(c);else c.done()}},4);
const send=(r,s,h,b,name)=>{const t=Date.now()-t00;setTimeout(()=>{r.writeHead(s,{...h,'Content-Length':b.length});if(!b.length)return r.end();
 // small steps so a cancelled download stops
 let o=0;const step=()=>{if(r.destroyed||o>=b.length){if(name)log.push([name,t,Date.now()-t00,Math.min(o,b.length)]);if(!r.destroyed)r.end();return}const c=b.subarray(o,o+16384);o+=16384;conns.push({r,b:c,done:step})};step()},rtt)};
const br={};const comp=(k,b)=>br[k]??=zlib.brotliCompressSync(b,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:5}});
const wait={};
async function prox(base,u,q,r,body){const k=path.join(CACHE,crypto.createHash('md5').update(q.method+base+u+body).digest('hex'));
 if(!fs.existsSync(k)){wait[k]??=(async()=>{const h={};for(const n of['apikey','authorization','accept','content-type','prefer','accept-profile'])if(q.headers[n]&&(base===SB||base===SB2))h[n]=q.headers[n];
  try{const a=await fetch(base+u,{method:q.method,headers:h,body:q.method==='POST'?body:undefined});const b=Buffer.from(await a.arrayBuffer());fs.writeFileSync(k+'.t',JSON.stringify([a.status,a.headers.get('content-type'),a.headers.get('content-range')]));fs.writeFileSync(k,b)}catch(e){fs.writeFileSync(k+'.t','[502,"text/plain",null]');fs.writeFileSync(k,'')}})();await wait[k]}
 const [s,ct,cr]=JSON.parse(fs.readFileSync(k+'.t'));let b=fs.readFileSync(k);const h={'Content-Type':ct||'text/plain','Access-Control-Allow-Origin':'*','Timing-Allow-Origin':'*'};if(base===MC)h['Cache-Control']='public, max-age=2592000';if(cr)h['Content-Range']=cr;if(/json/.test(ct||'')&&b.length>1000){b=comp(k,b);h['Content-Encoding']='br'}send(r,s,h,b,u.slice(0,90))}
const etag=f=>'"'+fs.statSync(f).mtimeMs+'"';
http.createServer((q,r)=>{const c=[];q.on('data',d=>c.push(d));q.on('end',()=>{const body=Buffer.concat(c).toString();
if(q.url.startsWith('/__set')){const s=new URL(q.url,'http://x').searchParams;kbps=+s.get('k');rtt=+s.get('r');log=[];t00=Date.now();credit=0;r.end('ok');return}
if(q.url.startsWith('/__log')){r.end(JSON.stringify(log));return}
if(q.method==='OPTIONS'){r.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':q.headers['access-control-request-headers']||'*','Access-Control-Allow-Methods':'*','Access-Control-Max-Age':'600'});return r.end()}
if(q.url.startsWith('/sb/')){const u=q.url.slice(3);if(/media-health/.test(u)){log.push(['REPORT',Date.now()-t00,body]);r.writeHead(204,{'Access-Control-Allow-Origin':'*'});return r.end()}
 if(!(q.method==='GET'||q.method==='HEAD'||(q.method==='POST'&&/\/rest\/v1\/rpc\//.test(u)&&!/health|track|log|visit|view/i.test(u)))){r.writeHead(204,{'Access-Control-Allow-Origin':'*'});return r.end()}return prox(SB,u,q,r,body)}
if(q.url.startsWith('/sb2/')){const u=q.url.slice(4);if(/media-health/.test(u)){log.push(['REPORT',Date.now()-t00,body]);r.writeHead(204,{'Access-Control-Allow-Origin':'*'});return r.end()}
 if(!(q.method==='GET'||q.method==='HEAD'||(q.method==='POST'&&/\/rest\/v1\/rpc\//.test(u)&&!/health|track|log|visit|view/i.test(u)))){r.writeHead(204,{'Access-Control-Allow-Origin':'*'});return r.end()}return prox(SB2,u,q,r,body)}
if(q.url.startsWith('/mc/'))return prox(MC,q.url.slice(3),q,r,'');
if(q.method==='POST'){r.writeHead(204);return r.end()}
let p=decodeURIComponent(q.url.split('?')[0]);let f=path.join(ROOT,p);if(p.endsWith('/'))f+='index.html';if(!fs.existsSync(f)&&fs.existsSync(f+'.html'))f+='.html';
if(p==='/api/castings-feed'||p==='/api/public-info'||p.startsWith('/cdn-cgi/')){return prox('https://www.castslate.com',q.url,q,r,'')}
if(!fs.existsSync(f)||fs.statSync(f).isDirectory()){if(path.extname(p)||p.startsWith('/api')){r.writeHead(404);return r.end()}f=path.join(ROOT,'index.html')}
const x=path.extname(f),h={'Content-Type':T[x]||'application/octet-stream','Accept-Ranges':'bytes','Cache-Control':x==='.html'?'no-cache':'public, max-age=86400',ETag:'"'+crypto.createHash('md5').update(f+fs.statSync(f).size).digest('hex')+'"','Last-Modified':'Tue, 30 Dec 2026 10:00:00 GMT'};
if(x==='.html'||x==='.js'||x==='.css'||x==='.json'||x==='.svg'){const k=f;let b=br['R'+k]??=(()=>{let s=fs.readFileSync(f,'utf8');if(/\.html$|\/(app|admin)\.js$/.test(f))s=s.split(SB).join(`http://localhost:${PORT}/sb`).split(SB2).join(`http://localhost:${PORT}/sb2`).split(MC).join(`http://localhost:${PORT}/mc`);return zlib.brotliCompressSync(Buffer.from(s),{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:9}})})();h['Content-Encoding']='br';return send(r,200,h,b,p)}
const b=fs.readFileSync(f),s=b.length;const m=/bytes=(\d+)-(\d*)/.exec(q.headers.range||'');
if(m){const a=+m[1],e=m[2]?Math.min(+m[2],s-1):s-1;send(r,206,{...h,'Content-Range':`bytes ${a}-${e}/${s}`},b.subarray(a,e+1),p+' '+a+'-')}else send(r,200,h,b,p)})}).listen(+PORT);
