/* Test of the full-screen film opening. Only runs on /?mon=1 (see build-html.py). */
(()=>{const h=document.documentElement,start=()=>{const root=document.getElementById('root');if(!root||document.getElementById('mon'))return;
const phone=innerWidth<=600;let again=false;try{again=!!sessionStorage.getItem('cs_mon_seen')}catch(_){}
try{again=again||matchMedia('(prefers-reduced-motion: reduce)').matches}catch(_){}
const m=document.createElement('section');m.id='mon';m.setAttribute('aria-label','Find roles, get seen');if(again)m.className='again';
m.innerHTML='<div class="push"><video class="film" muted loop playsinline preload="auto" aria-hidden="true"></video></div><div class="sky"></div><div class="dark"></div><div class="tx"><h2><span><i>Find Roles.</i></span> <span><i>Get Seen.</i></span></h2><p>Casting calls for film, TV, theater and commercials.</p></div><a class="go" href="/browse-castings">Browse Castings <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 1.2v7.6L8.6 5z" fill="currentColor" stroke="currentColor" stroke-linejoin="round"/></svg></a>';
root.parentNode.insertBefore(m,root);const v=m.querySelector('video');v.muted=true;v.src=phone?'/assets/banner/moon-film-p4.mp4':innerHeight*1.1*(devicePixelRatio||1)>1250?'/assets/banner/moon-film-d4-xl.mp4':'/assets/banner/moon-film-d4.mp4';
const top=()=>{const home=location.pathname==='/';h.classList.toggle('mon',home);h.classList.toggle('mon-top',home&&scrollY<m.offsetHeight-70)};top();
addEventListener('scroll',top,{passive:true});addEventListener('resize',top);setInterval(top,250);
let done=0;const go=()=>{if(done)return;done=1;v.play().catch(()=>{});m.classList.add('on');try{sessionStorage.setItem('cs_mon_seen','1')}catch(_){}};
const t=setInterval(()=>{const i=document.getElementById('cs-intro');if(!i||i.classList.contains('cs-go')){clearInterval(t);go()}},40);setTimeout(go,15000);
setInterval(()=>document.querySelectorAll('.lh-site h2,.hm-b h2').forEach(e=>e.classList.add('mon-h')),1500)};
document.readyState==='loading'?addEventListener('DOMContentLoaded',start):start()})();
