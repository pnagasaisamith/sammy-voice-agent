// Simulated reels feed (scroll-snap, looping media, icon-only Like buttons) shared by the browser tests.
// ?v=nobutton removes the Like buttons (double-tap only); ?v=likedby adds a "Liked by ..." link next to the heart.
export const PAGE = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>feed</title>
<style>html,body{margin:0;height:100%;overflow:hidden}#feed{height:100vh;overflow-y:scroll;scroll-snap-type:y mandatory}
section{height:100vh;scroll-snap-align:start;position:relative;background:#111}video{width:100%;height:100%;object-fit:contain}
.btn{position:absolute;right:12px;width:48px;height:48px;background:#222;border-radius:24px}.like{bottom:200px}.comment{bottom:140px}.share{bottom:80px}
svg{width:32px;height:32px;margin:8px}</style>
<div id=feed></div><div id=out></div>
<script>
const N=4, feed=document.getElementById('feed'); window.shares=0;
const mk=(i)=>{const s=document.createElement('section'); s.innerHTML='<video loop muted playsinline></video>'+
 '<div class="btn like" role="button" tabindex="0"><svg aria-label="Like" viewBox="0 0 24 24"><path d="M12 21l-8-8a5 5 0 017-7 5 5 0 017 7z"/></svg></div>'+
 '<div class="btn comment" role="button" tabindex="0"><svg aria-label="Comment" viewBox="0 0 24 24"><path d="M3 3h18v14H8l-5 4z"/></svg></div>'+
 '<div class="btn share" role="button" tabindex="0"><svg aria-label="Share" viewBox="0 0 24 24"><path d="M4 12l16-8-6 16-3-7z"/></svg></div>';
 s.querySelector('.like').onclick=function(){const a=this.querySelector('svg'); a.setAttribute('aria-label', a.getAttribute('aria-label')==='Like'?'Unlike':'Like');};
 s.querySelector('.share').onclick=()=>{window.shares++; document.getElementById('out').textContent='shared '+window.shares;};
 feed.appendChild(s); return s;};
const secs=[...Array(N)].map((_,i)=>mk(i));
// A short valid WAV per reel (a <video> element plays audio files with a real, finite duration and honours loop).
// Headless Chrome's MediaRecorder gave empty files, and the media logic only needs a playable timeline.
async function clip(i){const rate=8000, n=Math.round(rate*2.4), b=new ArrayBuffer(44+n*2), v=new DataView(b), w=(p,s)=>{for(let k=0;k<s.length;k++)v.setUint8(p+k,s.charCodeAt(k));};
 w(0,'RIFF'); v.setUint32(4,36+n*2,true); w(8,'WAVEfmt '); v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,1,true); v.setUint32(24,rate,true); v.setUint32(28,rate*2,true); v.setUint16(32,2,true); v.setUint16(34,16,true); w(36,'data'); v.setUint32(40,n*2,true);
 for(let k=0;k<n;k++) v.setInt16(44+k*2, Math.round(Math.sin(k/(8+i*3))*800), true);
 return URL.createObjectURL(new Blob([b],{type:'audio/wav'}));}
function variantSetup(){ const V=new URLSearchParams(location.search).get('v');
 if(V==='nobutton'){ document.querySelectorAll('.like').forEach(e=>e.remove()); secs.forEach(s=>s.querySelector('video').addEventListener('dblclick',()=>{window.dbl=(window.dbl||0)+1;})); }
 if(V==='likedby'){ secs.forEach(s=>{ const a=document.createElement('a'); a.href='/p/abc/liked_by/'; a.textContent='Liked by someone and 12 others'; a.style.cssText='position:absolute;left:30%;top:48%;color:#fff'; a.onclick=(e)=>{e.preventDefault(); window.likedByClicks=(window.likedByClicks||0)+1;}; s.appendChild(a); }); } }
async function fixDur(v){await new Promise(r=>{if(v.readyState>=1)r(); else v.onloadedmetadata=()=>r();});
 if(!isFinite(v.duration)){await new Promise(r=>{v.ontimeupdate=()=>{v.ontimeupdate=null;r();}; v.currentTime=1e101;}); v.currentTime=0;}}
(async()=>{const urls=await Promise.all(secs.map((_,i)=>clip(i)));
 const io=new IntersectionObserver(es=>es.forEach(e=>{const v=e.target; if(e.isIntersecting&&e.intersectionRatio>.6) v.play().catch(()=>{}); else v.pause();}),{threshold:[.6]});
 for(let i=0;i<N;i++){const v=secs[i].querySelector('video'); v.src=urls[i]; await fixDur(v); io.observe(v);} variantSetup(); window.ready=true;})();
</script>`;
