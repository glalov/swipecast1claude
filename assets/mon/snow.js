/* Winter snow over the homepage film (owner picked version 8 "Calm + close-ups", 2026-12-23). Inlined by build-html.py before mon.js, which starts it.
   Comes on by itself December 1 and is gone after February 28, every year, New York time. Nothing to do each year.
   To stop it early or skip a year: set ENABLED to false, build, push. /?snow=1 shows it any day, /?snow=0 hides it. */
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
window.__csSnow=function(m){if(started||!allowed())return;started=true;if(m.classList.contains('again')){setTimeout(function(){run(m)},500);return}
/* after the lights are up, however long that takes on a slow device */
var d=m.querySelector('.dark'),did=false;function begin(){if(did)return;did=true;run(m)}d.addEventListener('animationend',begin);setTimeout(begin,7000)};
function run(m){var c=document.createElement('canvas'),x=c.getContext('2d');if(!x)return;c.setAttribute('aria-hidden','true');
c.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:0;transition:opacity 1.6s ease';
m.insertBefore(c,m.querySelector('.tx'));
function sprite(st){var s=document.createElement('canvas');s.width=s.height=64;var g=s.getContext('2d'),r=g.createRadialGradient(32,32,0,32,32,32);st.forEach(function(p){r.addColorStop(p[0],'rgba(255,255,255,'+p[1]+')')});g.fillStyle=r;g.fillRect(0,0,64,64);return s}
var dot=sprite([[0,1],[.35,.7],[1,0]]),near=sprite([[0,.95],[.2,.78],[.45,.42],[.7,.14],[.88,.03],[1,0]]);
var W=0,H=0,P=[],Z=[],last=0,raf=0,seen=false,slow=0;
function R(a,b){return a+Math.random()*(b-a)}
/* how many (one per N px of width), picture, size, sideways, fall speed, strength, sway speed, sway width */
function fill(){P=[];var k=W<=600?2:1;/* phones: the words leave little room, so twice as many */function add(n,f){for(var i=Math.round(n*k);i>0;i--){var o=f(Math.random());o.x=R(0,W);o.y=R(0,H);o.p=R(0,6.3);P.push(o)}}
add(W/9,function(z){return{i:dot,r:1+z*1.3,vx:R(-1.5,4.5),vy:10+z*10,a:.3+z*.3,s:R(.26,.6),w:7}});
add(W/22,function(z){return{i:dot,r:2.3+z*2,vx:R(-2.2,6),vy:22+z*14,a:.55+z*.3,s:R(.26,.68),w:13}});
add(W/110,function(z){return{i:near,r:7+z*6,vx:R(-3,6.8),vy:32+z*10,a:.42+z*.12,s:R(.17,.43),w:18}});
add(W/190,function(z){return{i:near,r:15+z*13,vx:R(-2.2,9),vy:40+z*16,a:.38-z*.12,s:R(.17,.34),w:22}})}
/* no flakes over the words or the button */
function zones(){var o=m.getBoundingClientRect();function box(sel){var b=null;m.querySelectorAll(sel).forEach(function(e){var r=e.getBoundingClientRect();if(!r.width||!r.height)return;r=[r.left-o.left,r.top-o.top,r.right-o.left,r.bottom-o.top];b=b?[Math.min(b[0],r[0]),Math.min(b[1],r[1]),Math.max(b[2],r[2]),Math.max(b[3],r[3])]:r});return b}
var h=box('.tx h2 span'),p=box('.tx p'),g=box('.say,.go');if(h&&p)h[3]=Math.max(h[3],p[3]);Z=[h,g].filter(Boolean)}
function clear(px,py){var k=1,soft=W<=600?32:70;for(var i=0;i<Z.length;i++){var z=Z[i],dx=Math.max(z[0]-px,0,px-z[2]),dy=Math.max(z[1]-py,0,py-z[3]),d=Math.min(1,Math.sqrt(dx*dx+dy*dy)/soft);k=Math.min(k,d*d*(3-2*d))}return k}
function size(){var w=m.clientWidth,h=m.clientHeight;if(!w||!h)return;if(w!==W||h!==H){var d=Math.min(window.devicePixelRatio||1,2),re=w!==W;c.width=Math.round(w*d);c.height=Math.round(h*d);x.setTransform(d,0,0,d,0,0);W=w;H=h;if(re||!P.length)fill()}zones()}
function tick(t){raf=0;if(!seen)return;raf=requestAnimationFrame(tick);var gap=t-last;last=t;if(gap>1000)return;
/* a device that can't keep up loses the snow, not its smoothness */
slow=Math.max(0,slow+(gap>50?1:-.25));if(slow>45){stop();return}
var dt=Math.min(gap/1000,.05);x.clearRect(0,0,W,H);
for(var i=0;i<P.length;i++){var p=P[i],e=p.r+8;p.p+=dt*p.s;p.x+=(p.vx+Math.sin(p.p)*p.w)*dt;p.y+=p.vy*dt;
if(p.x>W+e)p.x=-e;else if(p.x<-e)p.x=W+e;if(p.y>H+e){p.y=-e;p.x=R(0,W)}
var a=p.a*clear(p.x,p.y);if(a<.01)continue;x.globalAlpha=a;x.drawImage(p.i,p.x-p.r,p.y-p.r,p.r*2,p.r*2)}}
var io=null,ro=null;function stop(){seen=false;if(io)io.disconnect();if(ro)ro.disconnect();if(raf)cancelAnimationFrame(raf);raf=0;c.style.opacity=0;setTimeout(function(){c.remove()},1700)}
size();if(window.ResizeObserver){ro=new ResizeObserver(size);[m,m.querySelector('.tx h2'),m.querySelector('.say')].forEach(function(e){ro.observe(e)})}else addEventListener('resize',size);
/* rests while the film is off screen */
if(window.IntersectionObserver){io=new IntersectionObserver(function(e){seen=e[e.length-1].isIntersecting;if(seen){if(!allowed()){stop();return}size();if(!raf){last=performance.now();raf=requestAnimationFrame(tick)}}});io.observe(m)}else{seen=true;raf=requestAnimationFrame(tick)}
requestAnimationFrame(function(){c.style.opacity=1})}
})();
