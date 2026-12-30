/* diag: each frame -> [time, gap, cost of the rendering update, scrollY, innerHeight, page height] */
(function(){var F=window.__F=[],l=0,ch=new MessageChannel(),t0=0,cur=null,O=requestAnimationFrame.bind(window);
ch.port1.onmessage=function(){if(cur){cur[2]=+(performance.now()-t0).toFixed(1);F.push(cur);cur=null}};
function f(t){t0=performance.now();var h=document.body?document.body.scrollHeight:0;cur=[Math.round(t),l?+(t-l).toFixed(1):0,0,Math.round(scrollY),innerHeight,h];l=t;ch.port2.postMessage(0);O(f)}O(f);
window.addEventListener('resize',function(){(window.__R=window.__R||[]).push([Math.round(performance.now()),innerWidth,innerHeight,Math.round(scrollY)])});
window.addEventListener('error',function(e){(window.__E=window.__E||[]).push(String(e.message).slice(0,150))})})();
