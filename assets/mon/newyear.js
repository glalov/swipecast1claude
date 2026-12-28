/* New Year's opening (owner approved all three days 2026-12-27, "set it for each year" the same day): every Dec 31, Jan 1 and Jan 2, New York time,
   with the right year numbers. Off on every other date; nothing to do each year. It changes the words of the black and white split and plays over the film, so the same people see it:
   not signed in, once per browser session. Inlined by build-html.py before mon.js, whose inspire() calls __csNY(#mon, #mon-bi).
   To stop it: ENABLED=false, build, push. Private preview on any day, replays on refresh, also when signed in: /?ny=1, /?ny=2, /?ny=3. */
(function(){var ENABLED=true,DAY={'12-31':1,'01-01':2,'01-02':3},q=(/[?&]ny=([1-3])\b/.exec(location.search)||[])[1];
function ny(now){var p={};new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).forEach(function(x){p[x.type]=x.value});return p}
function day(now){if(q)return +q;if(!ENABLED)return 0;try{var p=ny(now);return DAY[p.month+'-'+p.day]||0}catch(_){return 0}}
/* the year to show: the old one on Dec 31, the new one on Jan 1. Previews use the nearest New Year: the one just begun in January, else the next. */
function year(now,v){var p=ny(now),n=p.month==='01'?+p.year:+p.year+1;return String(v===1?n-1:n)}window.__csNYYear=year;
window.__csNYDay=day;if(q){window.__csNYTest=1;try{sessionStorage.removeItem('cs_mon_seen');sessionStorage.removeItem('cs_inspire_seen')}catch(_){}}
var WORDS=[0,['','That\u2019s a wrap.'],['','Take one.'],['Ready?','Action.']],TOP=[0,'Happy New Year\u2019s Eve','Happy New Year'];
window.__csNY=function(m,d){var v=day(new Date());if(!v)return;var now=new Date(),Y=year(now,v),b=d.querySelectorAll('b');b[0].textContent=WORDS[v][0]||Y+'.';b[1].textContent=WORDS[v][1];if(TOP[v])m.querySelector('.tc').textContent=TOP[v];if(v===1)m.classList.add('ny1');
var c=navigator.connection;if(c&&(c.saveData||/2g|3g/.test(c.effectiveType||'')))return;try{start(m,v,Y);if(v<3)m.classList.add('nyn')}catch(_){}};
function R(a,b){return a+Math.random()*(b-a)}
var GOLD=[234,192,128],CR=[255,247,232],TEAL=[120,205,170],CORAL=[242,142,112],COL=[GOLD,CR,TEAL,CORAL];
function start(m,v,Y){var c=document.createElement('canvas'),x=c.getContext('2d');c.id='nyc';c.setAttribute('aria-hidden','true');c.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none';m.insertBefore(c,m.querySelector('.tx'));
var W=m.clientWidth,H=m.clientHeight,d=Math.min(devicePixelRatio||1,2),ph=W<=700,u=Math.min(1,Math.max(.55,W/1300));c.width=W*d;c.height=H*d;x.setTransform(d,0,0,d,0,0);x.lineCap='round';
var S=[],K=[],G=[],D=[],F=[],t0=performance.now(),last=t0,ev=[],n=0,fr=0,W0=innerWidth;
function at(t,f){ev.push([t,f])}
/* a soft round glow for the spark numbers */
function spr(col){var s=document.createElement('canvas');s.width=s.height=32;var g=s.getContext('2d'),r=g.createRadialGradient(16,16,0,16,16,16),k=col.join();r.addColorStop(0,'rgba(255,240,205,1)');r.addColorStop(.2,'rgba('+k+',.95)');r.addColorStop(.5,'rgba('+k+',.2)');r.addColorStop(1,'rgba('+k+',0)');g.fillStyle=r;g.fillRect(0,0,32,32);return s}
var SP=COL.map(spr);
function rocket(px,py,k,size,dud){K.push({x:px*W+R(-30,30)*u,y:H*.8,tx:px*W,ty:py*H,x0:px*W+R(-50,50)*u,t:0,d:dud?1.25:.62,c:k,s:size||1,dud:dud})}
function burst(X,Y,k,s){var N=Math.round((ph?64:96)*s),v0=(ph?125:205)*s*Math.max(.8,u),two=Math.random()<.5?1:k;for(var i=0;i<N;i++){var a=i/N*6.283+R(-.05,.05),v1=v0*(i%3===2?R(.35,.6):R(.86,1.04));S.push({x:X,y:Y,px:X,py:Y,vx:Math.cos(a)*v1,vy:Math.sin(a)*v1,l:0,m:R(1.3,2.1),c:i%3===2?two:k,w:R(1.1,2)*(ph?.85:1.1)})}F.push({x:X,y:Y,c:k,l:0,s:s})}
/* numbers made of sparks */
function numbers(str,from){var h=m.querySelector('.tx h2'),mr=m.getBoundingClientRect(),r=h.getBoundingClientRect(),tb=m.querySelector('.tc').getBoundingClientRect().bottom-mr.top,fs=Math.min(ph?W*.37:H*.245,H*.25),cy=tb+H*(ph?.035:.042)+fs*.44,o=document.createElement('canvas');o.width=W;o.height=Math.ceil(fs*1.2);var g=o.getContext('2d');g.font="400 "+fs+"px Anton,Impact,sans-serif";g.letterSpacing=(fs*.05)+'px';g.textAlign='center';g.textBaseline='middle';g.fillStyle='#fff';g.fillText(str,W/2,o.height/2);
var A=g.getImageData(0,0,o.width,o.height).data,st=fs/(ph?25:31),i=0;for(var yy=0;yy<o.height;yy+=st)for(var xx=0;xx<W;xx+=st){if(A[(Math.floor(yy)*o.width+Math.floor(xx))*4+3]>120){var f=from[i++%from.length];G.push({x0:f[0]*W,y0:f[1]*H,tx:xx+R(-.8,.8),ty:cy-o.height/2+yy+R(-.8,.8),t:-R(0,.22),p:R(0,6.3),r:R(.8,1.25)*st*1.0,i:Math.random()<.72?0:1,vx:0,vy:0,fr:0,l:0})}}}
function drop(){G.forEach(function(p){p.fr=1;p.vx=R(-26,26);p.vy=R(-34,16);p.w=R(0,.15);p.m=R(.4,.8)})}
function conf(rest){var k=Math.floor(R(0,4)),z=Math.random();return{x:R(0,W),y:rest?0:R(-H*.75,-10),g:H*(ph?.80:.83)+z*H*.105,s:(ph?3.2:4.2)+z*(ph?3:4.6),c:k,a:R(0,6.3),f:R(0,6.3),va:R(-1.6,1.6),vf:R(2,4.4),vy:R(46,84)*(.8+z*.5),sw:R(8,24),sp:R(.5,1.2),p:R(0,6.3),rest:rest,al:.62+z*.35}}
/* a device that can't keep up loses the show, not its smoothness */
var late=0,TX=null;function txb(){var o=m.getBoundingClientRect(),b=m.querySelector('.tx').getBoundingClientRect();TX=[W*(ph?.06:.17),b.top-o.top,W*(ph?.94:.83),b.bottom-o.top]}
/* the three days */
if(v===1){at(1.45,function(){rocket(.2,.3,0,.7);rocket(.8,.27,0,.7)});at(1.98,function(){numbers(Y,[[.2,.3],[.8,.27]])});at(3.4,drop);
[[5,.13,.36,0,.62],[6.1,.87,.31,1,.62],[7.3,.2,.27,2,.7]].forEach(function(e){at(e[0],function(){rocket(ph?e[1]:e[1],ph?e[2]+.1:e[2],e[3],e[4])})})}
if(v===2){at(1.45,function(){rocket(.14,.32,0,1);rocket(.86,.28,1,1)});at(1.98,function(){numbers(Y,[[.14,.32],[.86,.28]])});at(3.4,drop);
[[3.9,.11,.3,2,1],[4.5,.89,.36,3,1],[5.1,.2,.42,1,.8],[5.6,.82,.24,0,1.05],[6.3,.09,.44,3,.8],[6.8,.92,.46,2,.85],[7.6,.14,.26,0,1.15],[7.75,.86,.26,0,1.15],[7.95,.24,.46,1,.8],[8.05,.77,.46,1,.8]].forEach(function(e){at(e[0],function(){rocket(e[1],ph?.33+(e[2]-.24)*.5:e[2],e[3],e[4])})})}
if(v===3){for(var i=0,N=ph?70:190;i<N;i++){var o=conf(1);o.y=o.g;D.push(o)}for(i=0,N=ph?46:110;i<N;i++)D.push(conf(0));at(4.2,function(){rocket(ph?.84:.83,ph?.4:.3,0,1,1)})}
ev.sort(function(a,b){return a[0]-b[0]});
function line(a,b,e,f){x.beginPath();x.moveTo(a,b);x.lineTo(e,f);x.stroke()}
function tick(now){var dt=Math.min((now-last)/1000,.05),g=now-last,t=(now-t0)/1000,i,p,a;last=now;if(m.classList.contains('again')||innerWidth!==W0){c.remove();return}
if(++fr>2){late=Math.max(0,late+(g>50&&g<400?1:-.2));if(late>40){c.remove();return}}
while(n<ev.length&&t>=ev[n][0])ev[n++][1]();x.clearRect(0,0,W,H);
/* confetti first, sparks over it */
x.globalCompositeOperation='source-over';var moving=0;for(i=0;i<D.length;i++){p=D[i];if(!p.rest){moving=1;p.y+=p.vy*dt;p.p+=p.sp*dt;p.x+=Math.sin(p.p)*p.sw*dt;p.a+=p.va*dt;p.f+=p.vf*dt;if(p.y>=p.g){p.y=p.g;p.rest=1}}if(p.y<-12)continue;
var fade=p.rest?Math.min(1,Math.max(0,(t-1.6)/1.4)):1,sy=p.rest?.42:Math.abs(Math.cos(p.f))*.9+.12;x.save();x.translate(p.x,p.y);x.scale(1,p.rest?.5:1);x.rotate(p.a);x.scale(1,p.rest?1:sy);var q=COL[p.c],li=p.rest?.72:.75+.25*Math.abs(Math.cos(p.f));if(!TX||fr%60===0)txb();x.globalAlpha=p.al*fade*(p.x>TX[0]&&p.x<TX[2]&&p.y>TX[1]&&p.y<TX[3]?.3:1);x.fillStyle='rgb('+q.map(function(z){return Math.round(z*li)})+')';x.fillRect(-p.s,-p.s*.55,p.s*2,p.s*1.1);x.restore()}
x.globalCompositeOperation='lighter';
for(i=F.length-1;i>=0;i--){p=F[i];p.l+=dt;var k=1-p.l/.95;if(k<=0){F.splice(i,1);continue}k*=k;var col=COL[p.c].join();x.globalAlpha=1;
var r=(ph?120:230)*p.s,gr=x.createRadialGradient(p.x,p.y,0,p.x,p.y,r);gr.addColorStop(0,'rgba('+col+','+.34*k+')');gr.addColorStop(1,'rgba('+col+',0)');x.fillStyle=gr;x.fillRect(p.x-r,p.y-r,r*2,r*2);
/* and it lights the moon under it */
r=W*(ph?.6:.3);x.save();x.translate(p.x,H*.84);x.scale(1,.3);gr=x.createRadialGradient(0,0,0,0,0,r);gr.addColorStop(0,'rgba('+col+','+.26*k*p.s+')');gr.addColorStop(1,'rgba('+col+',0)');x.fillStyle=gr;x.fillRect(-r,-r,r*2,r*2);x.restore()}
for(i=K.length-1;i>=0;i--){p=K[i];p.t+=dt/p.d;var e=1-Math.pow(1-Math.min(1,p.t),2),ox=p.x,oy=p.y;p.x=p.x0+(p.tx-p.x0)*e+(p.dud?Math.sin(p.t*19)*9*p.t:0);p.y=H*.8+(p.ty-H*.8)*e;if(p.dud&&Math.random()<.5)S.push({x:p.x,y:p.y,px:p.x,py:p.y,vx:R(-16,16),vy:R(6,36),l:0,m:R(.3,.7),c:0,w:1.1});
x.globalAlpha=.9;x.strokeStyle='rgb('+COL[p.c]+')';x.lineWidth=2;line(ox,oy+(p.y<oy?(oy-p.y)*1.6:0),p.x,p.y);
if(p.t>=1){K.splice(i,1);if(p.dud){for(var j=0;j<7;j++)S.push({x:p.x,y:p.y,px:p.x,py:p.y,vx:R(-34,34),vy:R(-26,14),l:0,m:R(.7,1.2),c:0,w:1.5});F.push({x:p.x,y:p.y,c:1,l:.45,s:.25})}else burst(p.x,p.y,p.c,p.s)}}
for(i=S.length-1;i>=0;i--){p=S[i];p.l+=dt;a=1-p.l/p.m;if(a<=0){S[i]=S[S.length-1];S.pop();continue}var dr=Math.pow(.16,dt);p.vx*=dr;p.vy=p.vy*dr+34*dt;var X=p.x,Y=p.y;p.x+=p.vx*dt;p.y+=p.vy*dt;p.px+=(X-p.px)*Math.min(1,9*dt);p.py+=(Y-p.py)*Math.min(1,9*dt);x.globalAlpha=a<.35?a/.35*(.65+.35*Math.random()):1;x.strokeStyle='rgb('+COL[p.c]+')';x.lineWidth=p.w;line(p.px,p.py,p.x,p.y)}
for(i=G.length-1;i>=0;i--){p=G[i];if(!p.fr){p.t+=Math.min(g,900)/1000/.46;var z=Math.max(0,Math.min(1,p.t));if(z<=0)continue;z=1-Math.pow(1-z,3);p.x=p.x0+(p.tx-p.x0)*z;p.y=p.y0+(p.ty-p.y0)*z-Math.sin(z*3.14)*H*.05;a=.78+.22*Math.sin(t*9+p.p)}else{if(p.w>0){p.w-=dt;a=.9}else{p.l+=Math.min(g,900)/1000;p.vy+=130*dt;p.x+=p.vx*dt;p.y+=p.vy*dt;a=1-p.l/p.m;if(a<=0){G[i]=G[G.length-1];G.pop();continue}}}
x.globalAlpha=a;var rr=p.r;x.drawImage(SP[p.i],p.x-rr,p.y-rr,rr*2,rr*2)}
/* everything has happened: stop working */
if(n>=ev.length&&!K.length&&!S.length&&!G.length&&!F.length&&!moving&&t>5){if(v<3)c.remove();return}requestAnimationFrame(tick)}
requestAnimationFrame(tick)}
})();
