/* Winter snow over the homepage film (owner picked version 8 "Calm + close-ups", 2026-12-23). Inlined by build-html.py before mon.js, which starts it.
   Comes on by itself December 1 and is gone after February 28, every year, New York time. Nothing to do each year.
   To stop it early or skip a year: set ENABLED to false, build, push. /?snow=1 shows it any day, /?snow=0 hides it.
   2026-12-23 (owner approved the demo): flakes near the astronaut move with him. astro-d4.json / astro-p4.json hold his outline
   and how each part of him moves, measured from the computer and phone films at 10 frames a second (fetched only when snow runs).
   Flakes settle on his helmet and shoulders, slide off curves, and are swept along or thrown off the way he moves. */
/* Draws an animation away from the page (2026-12-30): paint(say,canvas maker,rAF,cancel rAF) gives back a function that takes messages, and must not
   touch the page. ready(tell,where,worker) once it can be talked to; say() comes out at heard(). No helper possible: the same paint() runs on the page. */
window.__csOff=function(c,paint,heard,ready){var off=false,w=null,t=0;
function page(){if(off)return;off=true;clearTimeout(t);if(w)w.terminate();var f=paint(heard,function(a,b){var s=document.createElement('canvas');s.width=a;s.height=b;return s},requestAnimationFrame.bind(window),cancelAnimationFrame.bind(window));f({c:c});ready(f,'page',null)}
/* runs inside the helper */
function boot(paint){var ok=false;try{ok=typeof requestAnimationFrame==='function'&&!!new OffscreenCanvas(8,8).getContext('2d')}catch(_){}
var f=ok&&paint(function(d){postMessage(d)},function(a,b){return new OffscreenCanvas(a,b)},function(g){return requestAnimationFrame(g)},function(i){cancelAnimationFrame(i)});onmessage=function(e){if(f)f(e.data)};postMessage({r:ok})}
try{if(!window.Worker||!window.OffscreenCanvas||!c.transferControlToOffscreen||/[?&]helper=0/.test(location.search)){page();return}
var u=URL.createObjectURL(new Blob(['('+boot+')('+paint+')'],{type:'text/javascript'}));w=new Worker(u);t=setTimeout(page,2500);
w.onerror=function(){page()};w.onmessage=function(e){var d=e.data;if(d.r===undefined){heard(d);return}if(off)return;if(!d.r){page();return}
off=true;clearTimeout(t);URL.revokeObjectURL(u);var o=c.transferControlToOffscreen();w.postMessage({c:o},[o]);ready(function(x){w.postMessage(x)},'helper',w)}}catch(_){page()}};
(function(){var ENABLED=true;
/* m = month 1-12, d = day, both in New York */
function season(m,d){return m===12||m===1||(m===2&&d<=28)}
function inSeason(now){try{var p={};new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'numeric',day:'numeric'}).formatToParts(now).forEach(function(x){p[x.type]=+x.value});return season(p.month,p.day)}catch(_){return season(now.getMonth()+1,now.getDate())}}
window.__csSnowSeason=inSeason;
var q=(/[?&]snow=([01])/.exec(location.search)||[])[1],started=false;
function allowed(){if(q==='0')return false;if(q!=='1'&&(!ENABLED||!inSeason(new Date())))return false;
var c=navigator.connection;if(c&&(c.saveData||/2g|3g/.test(c.effectiveType||'')))return false;
try{if(matchMedia('(prefers-reduced-motion: reduce)').matches)return false}catch(_){}return true}
/* mon.js calls this when the lights come up */
window.__csSnow=function(m){if(started)return;if(!allowed()){/* a line that only looked slow for a moment: look again when the browser rates it anew */
var n=navigator.connection;if(n&&n.addEventListener&&!window.__csSnowWait){window.__csSnowWait=1;n.addEventListener('change',function(){window.__csSnow(m)})}return}started=true;if(m.classList.contains('again')){setTimeout(function(){run(m)},500);return}
/* after the lights are up, however long that takes on a slow device */
var d=m.querySelector('.dark'),did=false;function begin(){if(did)return;did=true;run(m)}d.addEventListener('animationend',begin);setTimeout(begin,7000)};
/* 2026-12-30: the flakes are worked out and drawn by a helper of their own (a Web Worker with an OffscreenCanvas, Safari 16.4+ and Chrome),
   not by the page. Drawing them on the page took so much of a phone's time that every other frame of the opening and of the first scroll
   came late. Same flakes, same movement, same picture. A browser that can't do it runs the very same flakes() on the page, as before.
   run() is the page's side: it measures, watches the film and tells flakes() what changed. */
function run(m){var c=document.createElement('canvas');if(!c.getContext)return;c.setAttribute('aria-hidden','true');
c.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:0;transition:opacity 1.6s ease';
m.insertBefore(c,m.querySelector('.tx'));
var tell=null,wk=null,seen=false,rest=false,run_=false,tries=0,v=null,trName='',vk='',tm=0,quick=0,over=false,io=null,ro=null;window.__csSnowAstro={landed:0,thrown:0};/* counts, for checking it works */
/* what flakes() says back: n = can't keep up, g = a smooth minute, s = counts */
function heard(d){if(over)return;if(d.n)nap();else if(d.g)tries=0;else if(d.s)window.__csSnowAstro=d.s}
window.__csOff(c,flakes,heard,function(t,where,k){if(over){if(k)k.terminate();return}tell=t;wk=k;window.__csSnowOn=where;start()});
/* the film that is playing: which outline file, where the astronaut is on the screen, and the film's clock */
function film(){var n=m.querySelector('.film video');if(n!==v){if(v)['timeupdate','playing','pause','waiting','seeked','loadedmetadata'].forEach(function(k){v.removeEventListener(k,clock)});v=n;if(v)['timeupdate','playing','pause','waiting','seeked','loadedmetadata'].forEach(function(k){v.addEventListener(k,clock)})}
if(!v||!tell)return;var src=v.currentSrc||v.getAttribute('src')||'';if(!src)return;var k=/-p4[.-]/.test(src)?'p4':'d4';if(k!==trName){trName=k;tell({u:location.origin+'/assets/mon/astro-'+k+'.json'})}
var r=v.getBoundingClientRect(),o=m.getBoundingClientRect(),vw=v.videoWidth,vh=v.videoHeight;if(vw&&vh&&r.width){var s=Math.max(r.width/vw,r.height/vh),dw=vw*s,dh=vh*s,b=[r.left-o.left+(r.width-dw)/2,r.top-o.top+(r.height-dh)/2,dw,dh],bk=b.join();if(bk!==vk){vk=bk;tell({v:b})}}clock()}
function clock(e){if(!v||!tell||!run_)return;if(v.readyState<1){tell({t:-1});return}tell({t:v.currentTime,at:Date.now(),p:!v.paused&&!v.ended&&!v.seeking&&v.readyState>2&&!(e&&e.type==='waiting')?v.playbackRate||1:0})}
/* no flakes over the words or the button */
function zones(){var o=m.getBoundingClientRect();function box(sel){var b=null;m.querySelectorAll(sel).forEach(function(e){var r=e.getBoundingClientRect();if(!r.width||!r.height)return;r=[r.left-o.left,r.top-o.top,r.right-o.left,r.bottom-o.top];b=b?[Math.min(b[0],r[0]),Math.min(b[1],r[1]),Math.max(b[2],r[2]),Math.max(b[3],r[3])]:r});return b}
var h=box('.tx h2 span'),p=box('.tx p'),g=box('.say,.go');if(h&&p)h[3]=Math.max(h[3],p[3]);return[h,g].filter(Boolean)}
function size(){if(!tell)return;var w=m.clientWidth,h=m.clientHeight;if(!w||!h)return;tell({w:w,h:h,d:Math.min(window.devicePixelRatio||1,2),z:zones()});film()}
/* the film still moves a little while the lights come up: followed ten times a second then, once a second after that */
function watch(){clearTimeout(tm);if(!run_)return;film();tm=setTimeout(watch,m.classList.contains('done')||m.classList.contains('again')?1000:100)}
function halt(){run_=false;clearTimeout(tm);if(tell)tell({go:0})}
function stop(){seen=false;over=true;halt();if(io)io.disconnect();if(ro)ro.disconnect();c.style.opacity=0;setTimeout(function(){c.remove();if(wk)wk.terminate()},1700)}
/* a device that can't keep up loses the snow, not its smoothness. After a busy moment it comes back by itself (owner, 2026-12-29):
   tries again after 15, 45 and 120 seconds, then stays off until a reload. A smooth minute clears the count. */
function nap(){rest=true;halt();c.style.opacity=0;if(tries>=3){stop();return}setTimeout(function(){rest=false;wake()},[15,45,120][tries++]*1000)}
function wake(){if(rest||!seen||run_||!tell||over)return;if(!allowed()){c.style.opacity=0;return}size();run_=true;c.style.opacity=1;tell({go:1});watch()}
function start(){size();if(window.ResizeObserver){ro=new ResizeObserver(size);[m,m.querySelector('.tx h2'),m.querySelector('.say')].forEach(function(e){ro.observe(e)})}else addEventListener('resize',size);
/* rests while the film is off screen */
if(window.IntersectionObserver){io=new IntersectionObserver(function(e){seen=e[e.length-1].isIntersecting;if(seen)wake();else if(run_)halt()});io.observe(m)}else{seen=true;requestAnimationFrame(wake)}}
}
/* The snow itself. No page in here: it may be running in the helper, so everything it needs comes in through the function it returns:
   c canvas, w h d size, z where the words are, u outline file, v the film's box, t at p the film's clock, go start or stop. */
function flakes(say,mk,raf_,caf){var c=null,x=null;
function sprite(st){var s=mk(64,64);var g=s.getContext('2d'),r=g.createRadialGradient(32,32,0,32,32,32);st.forEach(function(p){r.addColorStop(p[0],'rgba(255,255,255,'+p[1]+')')});g.fillStyle=r;g.fillRect(0,0,64,64);return s}
var dot=sprite([[0,1],[.35,.7],[1,0]]),near=sprite([[0,.95],[.2,.78],[.45,.42],[.7,.14],[.88,.03],[1,0]]);
var W=0,H=0,P=[],Z=[],last=0,raf=0,on=false,slow=0,good=0,said=0;
/* the astronaut: outline + movement, read from the pre-measured file for the film that is playing */
var SX='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',GW=64,GH=63,LAND=53,TR=null,url='',vb=null,ck=null,NB=16,
top=new Int16Array(GW),FX=new Float32Array(256),FY=new Float32Array(256),RX_=new Float32Array(256),RY_=new Float32Array(256),lastI=-1,bx={x:0,y:0,w:0,h:0},overOn=false;
function trk(u){url=u;TR=null;fetch(u).then(function(r){return r.ok?r.json():null}).then(function(j){if(j&&j.t&&j.f&&url===u){TR=j;NB=j.nb;lastI=-1;addOver()}}).catch(function(){})}
function vbox(){if(!vb||!TR)return false;bx={x:vb[0]+TR.rx*vb[2],y:vb[1]+TR.ry*vb[3],w:TR.rw*vb[2],h:TR.rh*vb[3]};return true}
function analyse(){if(!TR||!ck||ck.t<0)return false;var n=TR.t.length,ct=ck.t+Math.min(2,Math.max(0,(Date.now()-ck.at)/1000)*ck.p),i=Math.floor(ct*TR.fps)%n;if(i===lastI)return true;lastI=i;if(!vbox())return false;
var t=TR.t[i],k,b;for(k=0;k<GW;k++){var y=SX.indexOf(t[k]);top[k]=y>=63?-1:y}
var f=TR.f[i],u=bx.w/TR.fw*TR.fps,w=bx.h/TR.fh*TR.fps;for(b=0;b<NB*NB;b++){RX_[b]=(SX.indexOf(f[b*2])-TR.sr)*u;RY_[b]=(SX.indexOf(f[b*2+1])-TR.sr)*w}
/* smoothed: each moving block takes its moving neighbours' average, blended with the last tenth of a second */
for(var by=0;by<NB;by++)for(var bxx=0;bxx<NB;bxx++){var sx=0,sy=0,c2=0;for(var j=by-1;j<=by+1;j++)for(var i2=bxx-1;i2<=bxx+1;i2++){if(i2<0||j<0||i2>=NB||j>=NB)continue;var q=j*NB+i2;if(RX_[q]||RY_[q]){sx+=RX_[q];sy+=RY_[q];c2++}}
b=by*NB+bxx;var own=RX_[b]||RY_[b],nx=own&&c2?sx/c2:0,ny=own&&c2?sy/c2:0;FX[b]=FX[b]*.35+nx*.65;FY[b]=FY[b]*.35+ny*.65;if(Math.abs(FX[b])<4&&Math.abs(FY[b])<4)FX[b]=FY[b]=0}return true}
function colAt(px){var c3=Math.floor((px-bx.x)/bx.w*GW);return c3>=0&&c3<GW?c3:-1}
function surf(c3){var t=top[c3];return t<0||t>=LAND?null:bx.y+(t/GH)*bx.h}
var FL={x:0,y:0},ST={landed:0,thrown:0};
function flowAt(px,py){FL.x=0;FL.y=0;var gx=(px-bx.x)/bx.w*NB-.5,gy=(py-bx.y)/bx.h*NB-.5;if(gx<-2.5||gy<-2.5||gx>NB+1.5||gy>NB+1.5)return FL;
var best=0,x0=Math.round(gx),y0=Math.round(gy);for(var j=y0-2;j<=y0+2;j++)for(var i=x0-2;i<=x0+2;i++){if(i<0||j<0||i>=NB||j>=NB)continue;var b=j*NB+i,fx=FX[b],fy=FY[b];if(!fx&&!fy)continue;
var d=Math.sqrt((i-gx)*(i-gx)+(j-gy)*(j-gy)),g=Math.max(0,1-d/2.2);g=g*g*(3-2*g);var mm=Math.sqrt(fx*fx+fy*fy)*g;if(mm>best){best=mm;FL.x=fx*g;FL.y=fy*g}}return FL}
function overX(){return bx.w?R(bx.x-bx.w*.45,bx.x+bx.w*1.45):R(0,W)}
/* a few more flakes drifting down around him, so the reaction can be seen */
function addOver(){if(overOn||!W||!TR||!vbox())return;overOn=true;for(var i=W<=600?70:120;i>0;i--){var z=Math.random();P.push({i:dot,r:1.8+z*2.2,vx:R(-2,4),vy:16+z*14,a:.55+z*.35,s:R(.26,.6),w:8,land:1,over:1,x:overX(),y:R(0,H),p:R(0,6.3),st:0,al:1,cool:0,ex:0,ey:0})}}
function respawn(p){p.st=0;p.al=1;p.ex=p.ey=0;p.y=-p.r-8;p.x=p.over?overX():R(0,W)}
function R(a,b){return a+Math.random()*(b-a)}
/* how many (one per N px of width), picture, size, sideways, fall speed, strength, sway speed, sway width */
function fill(){P=[];var k=W<=600?2:1;/* phones: the words leave little room, so twice as many */function add(n,f){for(var i=Math.round(n*k);i>0;i--){var o=f(Math.random());o.x=R(0,W);o.y=R(0,H);o.p=R(0,6.3);o.st=0;o.al=1;o.cool=0;o.ex=0;o.ey=0;P.push(o)}}
add(W/9,function(z){return{i:dot,r:1+z*1.3,vx:R(-1.5,4.5),vy:10+z*10,a:.3+z*.3,s:R(.26,.6),w:7,land:1}});
add(W/22,function(z){return{i:dot,r:2.3+z*2,vx:R(-2.2,6),vy:22+z*14,a:.55+z*.3,s:R(.26,.68),w:13,land:1}});
add(W/110,function(z){return{i:near,r:7+z*6,vx:R(-3,6.8),vy:32+z*10,a:.42+z*.12,s:R(.17,.43),w:18}});
add(W/190,function(z){return{i:near,r:15+z*13,vx:R(-2.2,9),vy:40+z*16,a:.38-z*.12,s:R(.17,.34),w:22}});overOn=false;addOver()}
function clear(px,py){var k=1,soft=W<=600?32:70;for(var i=0;i<Z.length;i++){var z=Z[i],dx=Math.max(z[0]-px,0,px-z[2]),dy=Math.max(z[1]-py,0,py-z[3]),d=Math.min(1,Math.sqrt(dx*dx+dy*dy)/soft);k=Math.min(k,d*d*(3-2*d))}return k}
function tick(t){raf=0;if(!on)return;raf=raf_(tick);var gap=t-last;last=t;if(gap>1000)return;
slow=Math.max(0,slow+(gap>50?1:-.25));good+=gap;if(good>60000){good=0;say({g:1})}if(slow>45){on=false;caf(raf);raf=0;slow=0;good=0;say({n:1});return}
if(t-said>3000){said=t;say({s:ST})}
var dt=Math.min(gap/1000,.05);x.clearRect(0,0,W,H);var A=analyse();
for(var i=0;i<P.length;i++){var p=P[i],e=p.r+8,py0=p.y,fl,mm;
if(p.st===0){
if(A&&p.land){fl=flowAt(p.x,p.y);mm=Math.sqrt(fl.x*fl.x+fl.y*fl.y);
/* the air his body pushes: carried the way that part of him moves, then eases back to falling */
if(mm>12){var k=Math.min(1,7*dt);p.ex+=(fl.x*1.15-p.ex)*k;p.ey+=(fl.y*1.15-p.ey)*k}else if(p.ex||p.ey){var dm=Math.pow(.2,dt);p.ex*=dm;p.ey*=dm;if(Math.abs(p.ex)+Math.abs(p.ey)<.5)p.ex=p.ey=0}}
if(p.cool>0)p.cool-=dt;p.p+=dt*p.s;p.x+=(p.vx+Math.sin(p.p)*p.w+p.ex)*dt;p.y+=(p.vy+p.ey)*dt;
if(A&&p.land&&p.cool<=0&&Math.abs(p.ex)+Math.abs(p.ey)<25){var cl=colAt(p.x);if(cl>=0){var s=surf(cl);if(s!==null&&py0<=s+1&&p.y>=s){p.st=1;p.y=s-p.r*.4;p.life=R(2.5,6);ST.landed++}}}
if(p.x>W+e)p.x=-e;else if(p.x<-e)p.x=W+e;if(p.y>H+e||p.y<-60)respawn(p)}
else{/* resting on him: rides his outline, slides off curves, thrown off the way he moves */
if(!A){p.st=0;p.cool=.4}else{var cl2=colAt(p.x),s2=cl2>=0?surf(cl2):null;fl=flowAt(p.x,p.y);mm=Math.sqrt(fl.x*fl.x+fl.y*fl.y);
if(mm>30){p.st=0;p.ex=fl.x*1.3+R(-15,15);p.ey=fl.y*1.3-R(15,45);p.cool=.6;ST.thrown++}
else if(s2===null||Math.abs(s2-p.y)>bx.h*.06){p.st=0;p.cool=.4}
else{var l=cl2>0?surf(cl2-1):null,rr=cl2<GW-1?surf(cl2+1):null,dw=bx.h/GH*1.6;if(l!==null&&l-s2>dw)p.x-=14*dt;else if(rr!==null&&rr-s2>dw)p.x+=14*dt;
p.y+=(s2-p.r*.4-p.y)*Math.min(1,12*dt);p.life-=dt;if(p.life<0){p.al-=dt*1.2;if(p.al<=0)respawn(p)}}}}
var a=p.a*p.al*clear(p.x,p.y);if(p.st===1)a=Math.min(1,a*1.4);if(a<.01)continue;x.globalAlpha=a;x.drawImage(p.i,p.x-p.r,p.y-p.r,p.r*2,p.r*2)}}
return function(d){if(d.c){c=d.c;x=c.getContext('2d');return}if(!x)return;
if(d.w){Z=d.z;lastI=-1;if(d.w!==W||d.h!==H){var re=d.w!==W;c.width=Math.round(d.w*d.d);c.height=Math.round(d.h*d.d);x.setTransform(d.d,0,0,d.d,0,0);W=d.w;H=d.h;if(re||!P.length)fill()}return}
if(d.u){trk(d.u);return}if(d.v){vb=d.v;lastI=-1;addOver();return}if(d.t!==undefined){ck=d;return}
if(d.go){if(!on){on=true;slow=0;last=performance.now();raf=raf_(tick)}}else{on=false;if(raf)caf(raf);raf=0}}}
})();
