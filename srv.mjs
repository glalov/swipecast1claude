// diag only: static server for a checkout; Supabase GETs go through a disk cache so each address is asked for once per run
import http from 'http';import fs from 'fs';import path from 'path';import crypto from 'crypto';
const [,,ROOT,PORT,CACHE]=process.argv;const SB='https://mvqhqbjjvgkftninjcby.supabase.co';fs.mkdirSync(CACHE,{recursive:true});
const T={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.mp4':'video/mp4','.jpg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml','.webp':'image/webp','.woff2':'font/woff2'};
const PROBE='<script>'+fs.readFileSync(new URL('./probe.js',import.meta.url),'utf8')+'</script>';
const wait={};
async function sb(q,r,body){const u=q.url.slice(3);const k=path.join(CACHE,crypto.createHash('md5').update(q.method+u+body).digest('hex'));
 if(!fs.existsSync(k)){if(!(q.method==='GET'||(q.method==='POST'&&/\/rest\/v1\/rpc\//.test(u)&&!/health|track|log|visit|view/i.test(u)))){r.writeHead(204,{'Access-Control-Allow-Origin':'*'});return r.end()}
  wait[k]??=(async()=>{const h={};for(const n of['apikey','authorization','accept','content-type','prefer','range','accept-profile'])if(q.headers[n])h[n]=q.headers[n];
   try{const a=await fetch(SB+u,{method:q.method,headers:h,body:q.method==='POST'?body:undefined});const b=Buffer.from(await a.arrayBuffer());fs.writeFileSync(k+'.t',JSON.stringify([a.status,a.headers.get('content-type'),a.headers.get('content-range')]));fs.writeFileSync(k,b)}catch(e){fs.writeFileSync(k+'.t','[502,"text/plain",null]');fs.writeFileSync(k,'')}})();await wait[k]}
 const [s,ct,cr]=JSON.parse(fs.readFileSync(k+'.t'));const h={'Content-Type':ct||'text/plain','Access-Control-Allow-Origin':'*'};if(cr)h['Content-Range']=cr;r.writeHead(s,h);r.end(fs.readFileSync(k))}
http.createServer((q,r)=>{if(q.url.startsWith('/__report')){const c=[];q.on('data',d=>c.push(d));q.on('end',()=>{fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/'+new URL(q.url,'http://x').searchParams.get('l').replace(/[^\w-]/g,'')+'.json',Buffer.concat(c));r.writeHead(204);r.end()});return}if(q.url.startsWith('/sb/')){const c=[];q.on('data',d=>c.push(d));q.on('end',()=>sb(q,r,Buffer.concat(c).toString()));return}
let p=decodeURIComponent(q.url.split('?')[0]);let f=path.join(ROOT,p);if(p.endsWith('/'))f+='index.html';if(!fs.existsSync(f)&&fs.existsSync(f+'.html'))f+='.html';
if(!fs.existsSync(f)||fs.statSync(f).isDirectory()){if(path.extname(p)||p.startsWith('/api')){r.writeHead(404);return r.end()}f=path.join(ROOT,'index.html')}
const x=path.extname(f),h={'Content-Type':T[x]||'application/octet-stream','Accept-Ranges':'bytes','Cache-Control':'max-age=600'};
if(x==='.html'||/(app|admin)\.js$/.test(f)){let s=fs.readFileSync(f,'utf8').split(SB).join(`http://localhost:${PORT}/sb`);if(x==='.html')s=s.replace('<head>','<head>'+PROBE);r.writeHead(200,h);return r.end(s)}
const s=fs.statSync(f).size;const m=/bytes=(\d+)-(\d*)/.exec(q.headers.range||'');
if(m){const a=+m[1],b=m[2]?Math.min(+m[2],s-1):s-1;r.writeHead(206,{...h,'Content-Range':`bytes ${a}-${b}/${s}`,'Content-Length':b-a+1});fs.createReadStream(f,{start:a,end:b}).pipe(r)}else{r.writeHead(200,{...h,'Content-Length':s});fs.createReadStream(f).pipe(r)}}).listen(+PORT);
