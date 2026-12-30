/* diag: each frame -> [time, gap, cost of the rendering update, scrollY, innerHeight, page height] */
(function(){var F=window.__F=[],l=0,ch=new MessageChannel(),t0=0,cur=null,O=requestAnimationFrame.bind(window);
ch.port1.onmessage=function(){if(cur){cur[2]=+(performance.now()-t0).toFixed(1);F.push(cur);cur=null}};
function f(t){t0=performance.now();var h=document.body?document.body.scrollHeight:0;cur=[Math.round(t),l?+(t-l).toFixed(1):0,0,Math.round(scrollY),innerHeight,h];l=t;ch.port2.postMessage(0);O(f)}O(f);
window.addEventListener('resize',function(){(window.__R=window.__R||[]).push([Math.round(performance.now()),innerWidth,innerHeight,Math.round(scrollY)])});
window.addEventListener('error',function(e){(window.__E=window.__E||[]).push(String(e.message).slice(0,150))})})();

/* self-driving run (?auto=LABEL): opening for 11 s, then a steady scroll to the end and back up to the film, then the numbers go to the server */
(function(){var L=(/[?&]auto=([\w-]+)/.exec(location.search)||[])[1];if(!L)return;
function secs(){return [].map.call(document.querySelectorAll('section,footer,#mon'),function(e){var r=e.getBoundingClientRect();return [String(e.className||e.id||e.nodeName).slice(0,26),Math.round(r.top+scrollY),Math.round(r.height)]})}
setTimeout(function(){var S=secs(),t0=performance.now(),l=t0,y=scrollY,V=1100;
function send(why){var F=window.__F;fetch('/__report?l='+L,{method:'POST',body:JSON.stringify({why:why,F:F,R:window.__R||[],E:window.__E||[],S:S,t0:Math.round(t0),snow:[window.__csSnowOn,window.__csSnowAstro,document.querySelectorAll('#mon canvas').length],dpr:devicePixelRatio,w:innerWidth,h:innerHeight,ua:navigator.userAgent,vid:[].map.call(document.querySelectorAll('video'),function(v){return [(v.currentSrc||'').split('/').pop(),v.paused,Math.round(v.currentTime*10)/10,v.videoWidth]})})})}
(function step(t){var n=performance.now(),d=Math.min(60,n-l);l=n;y+=V*d/1000;var end=document.documentElement.scrollHeight-innerHeight;window.scrollTo(0,y);if(y<end&&n-t0<70000)requestAnimationFrame(step);else{window.__end=n;setTimeout(function(){send('done')},1500)}})()},11000);
setTimeout(function(){if(!window.__end)fetch('/__report?l='+L+'-alive',{method:'POST',body:JSON.stringify({F:(window.__F||[]).slice(-5),y:scrollY})})},30000)})();
