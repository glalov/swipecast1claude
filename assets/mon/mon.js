/* Homepage opening: the moon-set film as the whole first screen (owner, live 2026-12-22). Inlined by build-html.py right after #root.
   The film itself is the page's one banner video (window.__csMoonVid), placed here by FeaturedClassBanner, so every
   iPhone / slow-line / frozen-video guard still applies. /?mon=0 shows the previous homepage. */
(function(){if(!window.__csMon)return;var h=document.documentElement,root=document.getElementById('root');if(!root)return;
var again=false,home=null,on=false;try{again=!!sessionStorage.getItem('cs_mon_seen')}catch(_){}
try{again=again||matchMedia('(prefers-reduced-motion: reduce)').matches}catch(_){}
var m=document.createElement('section');m.id='mon';m.setAttribute('aria-label','Find roles, get seen');if(again)m.className='again';
m.innerHTML='<div class="push"><div class="film"></div></div><div class="sky"></div><div class="shade"></div><div class="dark"></div><div class="tx"><div class="tc">For new and working actors</div><h2><span><i>Find Roles.</i></span> <span><i>Get Seen.</i></span></h2><p>Casting calls for film, TV, theater and commercials.</p></div><div class="say"></div><a class="go" href="/browse-castings">Browse Castings <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 1.2v7.6L8.6 5z" fill="currentColor" stroke="currentColor" stroke-linejoin="round"/></svg></a><div class="mq"></div>';
root.parentNode.insertBefore(m,root);window.__csMonHost=m.querySelector('.film');window.__csMonMq=m.querySelector('.mq');
m.querySelector('.go').addEventListener('click',function(e){if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||!window.__csMonNav)return;e.preventDefault();window.__csMonNav('search')});
/* live number of open roles (owner 2026-12-23: slogans there felt cheesy). No number, or under 30: no line, like Browse. */
window.__csMonRoles=function(n){var ok=n>=30;if(ok)m.querySelector('.say').textContent=n.toLocaleString('en-US')+' roles open right now.';if(ok&&t0)m.querySelector('.say').style.animationDelay=Math.max(0,2500-(Date.now()-t0))+'ms';m.classList.toggle('num',ok)};
/* Only the menu bar gets the class (on <html> it made the browser re-check every element, a visible hitch). */
var H=0,T=null,bar=null;function size(){H=m.offsetHeight;top()}
function top(){if(!H&&home)H=m.offsetHeight;var n=!!home&&scrollY<H-70;if(n===T&&bar&&bar.isConnected)return;T=n;bar=document.querySelector('.site-top');if(bar)bar.classList.toggle('mon-top',n);m.classList.toggle('top',n)}
/* "Be Inspired. Be Inspiring." (owner 2026-12-24): visitors who are not signed in, once per browser session. Taken away by the clock,
   not by the animation, so it can never stay. */
var t0=0;function inspire(){if(again)return;try{if(sessionStorage.getItem('cs_inspire_seen'))return;
if(!window.__csNYTest)for(var k=0;k<localStorage.length;k++){var n=localStorage.key(k);if(/^sb-.*-auth-token$/.test(n)&&(localStorage.getItem(n)||'').indexOf('access_token')>-1)return}
sessionStorage.setItem('cs_inspire_seen','1')}catch(_){return}
var d=document.createElement('div');d.id='mon-bi';d.setAttribute('aria-hidden','true');d.innerHTML='<div class="s l"><b>Be Inspired.</b></div><div class="s r"><b>Be Inspiring.</b></div>';
if(window.__csNY)window.__csNY(m,d);/* Dec 31 to Jan 2: newyear.js */m.appendChild(d);m.classList.add('insp');t0=Date.now();setTimeout(function(){d.remove()},2600)}
function go(){if(on||!home)return;on=true;inspire();m.classList.add('on');if(window.__csSnow)window.__csSnow(m);setTimeout(function(){m.classList.add('done')},7600);try{sessionStorage.setItem('cs_mon_seen','1')}catch(_){}}
/* The app says which page is showing; before it has loaded, the address does. The lights come up once per visit. */
window.__csMonPage=function(is){is=!!is;if(is===home){top();return}if(home&&!is&&on){m.classList.add('again');var b=document.getElementById('mon-bi');if(b)b.remove()}home=is;h.classList.toggle('mon',is);H=0;T=null;top();if(is)wait()};
/* A refresh puts the browser back where it was. A few pixels down shows a cream stripe under the film, so as the
   curtain starts to fall (the bottom is still covered) a small offset goes back to the top. Not earlier: that cancels
   the browser's own restore. Further down the page is left alone. */
function snap(){if(home&&scrollY>0&&scrollY<160)scrollTo({top:0,behavior:'instant'})}
var t=0;function wait(){if(on||t)return;var n=0;t=setInterval(function(){if(document.prerendering)return;/* have the big letters ready before the words show */if(!again&&n%5===0)try{document.fonts.load('400 1em Anton')}catch(_){}var i=document.getElementById('cs-intro');if(!i||i.classList.contains('cs-go')||++n>375){clearInterval(t);t=0;snap();go()}},40)}
addEventListener('scroll',top,{passive:true});addEventListener('resize',size);
window.__csMonPage(location.pathname==='/'||location.pathname==='/index.html')})();
