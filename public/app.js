"use strict";

const FACTORY={eq:makeEQ, geq:()=>makeGEQ(GEQ10,1.4,'Graphic EQ · 10','geq'), geq31:()=>makeGEQ(GEQ31,4.3,'Graphic EQ · 31','geq31'),
  comp:makeComp, gate:makeGate, expander:makeExpander, deess:makeDeess, saturator:makeSaturator, delay:makeDelay, mod:makeMod, reverb:makeReverb,
  imager:makeImager, limiter:makeLimiter, rta:makeRTA, spectro:makeSpectro, lufs:makeLoudness, util:makeUtil};
const PALETTE_GROUPS=[
  ['EQ & Dynamics',      [['eq','Parametric EQ'],['geq','Graphic EQ 10'],['geq31','Graphic EQ 31'],['comp','Compressor'],['gate','Noise Gate'],['expander','Expander'],['deess','De-esser'],['limiter','Limiter']]],
  ['Effects',            [['saturator','Saturator'],['delay','Delay'],['mod','Modulation'],['reverb','Reverb']]],
  ['Analysis & Utility', [['rta','Analyzer (RTA)'],['spectro','Spectrogram'],['lufs','Loudness (LUFS)'],['imager','Stereo Imager'],['util','Gain / Pan']]],
];
const PALETTE=PALETTE_GROUPS.flatMap(([,items])=>items);   // flat list for the per-type / total limit checks

// ============================================================ chain management
const MAX_TOTAL=10;     // most effects allowed in the whole chain
const MAX_PER_TYPE=3;   // most copies of any single effect type
const typeCount=type=>effects.reduce((n,e)=>n+(e.type===type?1:0),0);
const canAdd=type=>effects.length<MAX_TOTAL && typeCount(type)<MAX_PER_TYPE;
let addAt=null;                      // insertion index armed by the "+" that opened the Add-effect modal
function addEffect(type, index){
  ensureCtx();
  if(!canAdd(type)) return;          // enforce per-type (3) and total (10) caps
  const fx=FACTORY[type]();
  fx.id=nextId++; fx.bypass=false;
  fx.controls.forEach(c=>c.apply(c.value));   // initialise node values
  initEffectRouting(fx);
  const at=(index==null||index<0||index>effects.length)?effects.length:index;   // null/omitted → append (e.g. boot chain)
  effects.splice(at,0,fx);
  renderChain(); rebuild();
}
function removeEffect(id){
  const fx=effects.find(e=>e.id===id); if(!fx)return;
  setEffectBypass(fx,true);
  setTimeout(()=>{ const i=effects.indexOf(fx); if(i<0)return; effects.splice(i,1); renderChain(); rebuild(); },16);
}
function moveEffect(id,dir){ const i=effects.findIndex(e=>e.id===id); const j=i+dir;
  if(j<0||j>=effects.length)return; [effects[i],effects[j]]=[effects[j],effects[i]]; renderChain(); rebuild(); }
function toggleBypass(id){ const e=effects.find(x=>x.id===id); if(e){setEffectBypass(e,!e.bypass); renderChain();} }

// ============================================================ AudioWorklet Mode
// Recreate the worklet-capable effects in the current mode, preserving each one's control values,
// bypass state and chain position. Effects that don't have a worklet variant are left untouched.
const WORKLET_TYPES=new Set(['comp','limiter','gate','expander','deess','lufs']);
// switching engines can rename a control (Threshold↔Ceiling) or split/merge one (Response↔Attack+Release),
// so values are restored by label with a small alias map rather than by position.
const CTRL_ALIAS={ Ceiling:'Threshold', Threshold:'Ceiling', Attack:'Response', Release:'Response', Response:'Attack' };
function restoreCtrlValue(label, oldMap){
  if(label in oldMap) return oldMap[label];
  const a=CTRL_ALIAS[label];
  return (a && a in oldMap) ? oldMap[a] : undefined;   // undefined → keep the new control's default
}
function rebuildWorkletEffects(){
  if(!ctx) return; let any=false;
  effects.forEach((old,i)=>{
    if(!WORKLET_TYPES.has(old.type)) return;
    const oldMap={}; old.controls.forEach(c=>{ oldMap[c.label]=c.value; });
    const byp=old.bypass;
    const nf=FACTORY[old.type]();                 // factories read workletMode/workletReady to choose their path
    nf.id=old.id; nf.bypass=false;
    nf.controls.forEach(c=>{ const v=restoreCtrlValue(c.label, oldMap); if(v!==undefined) c.value=v; });
    nf.controls.forEach(c=>c.apply(c.value));     // push the restored values into the new nodes
    initEffectRouting(nf);
    if(byp) setEffectBypass(nf,true,true);
    try{ old.chainInput.disconnect(); old.chainOutput.disconnect(); }catch(_){}   // orphan the replaced graph
    effects[i]=nf; any=true;
  });
  if(any){ renderChain(); rebuild(); }
}
// returns false if 'on' was requested but the worklet couldn't load (unsupported / fetch failed)
async function setWorkletMode(on){
  ensureCtx();
  if(on){ const ok=await ensureWorklet(); if(!ok) return false; }
  workletMode=on;
  rebuildWorkletEffects();
  return true;
}

// a clickable "+" connector that opens the Add-effect modal armed to insert at `index`
function insertPoint(index){
  const d=document.createElement('div'); d.className='insert';
  d.innerHTML='<span class="ins-line"></span><button class="ins-btn" title="Add an effect here">+</button><span class="ins-line"></span>';
  d.querySelector('.ins-btn').onclick=()=>openAddModal(index);
  return d;
}
function renderChain(){
  updatePalette();                   // grey out palette buttons that are at their limit
  const root=$('chain'); root.innerHTML='';
  if(!effects.length){ const d=document.createElement('div'); d.className='empty';
    d.innerHTML='Chain is empty — signal passes straight through to the master.<br>';
    const add=document.createElement('button'); add.className='primary'; add.style.marginTop='12px'; add.textContent='+ Add effect'; add.onclick=()=>openAddModal(0);
    d.appendChild(add); root.appendChild(d); return; }
  effects.forEach((e,i)=>{ root.appendChild(insertPoint(i)); root.appendChild(buildCard(e,i)); });   // "+" before each card …
  root.appendChild(insertPoint(effects.length));                                                     // … and one at the end
  if(ctx&&!playing) drawAll();
}
// ============================================================ Add-effect modal
function openAddModal(index){ ensureCtx(); addAt=index; updatePalette(); $('addModal').hidden=false; const c=$('addClose'); if(c)c.focus(); }
function closeAddModal(){ $('addModal').hidden=true; addAt=null; }

function buildCard(e,i){
  const card=document.createElement('div'); card.className='card'+(e.bypass?' bypassed':'');
  const head=document.createElement('div'); head.className='chead';
  head.innerHTML=`<span class="num">${i+1}</span><span class="title"><b>▮</b> ${e.title}</span><span class="sp"></span>`;
  const mk=(txt,cls,fn,title)=>{ const b=document.createElement('button'); b.className='icon '+(cls||''); b.innerHTML=txt; if(title)b.title=title; b.onclick=fn; return b; };
  const byp=mk(ICON.power,'byp'+(e.bypass?' on':''),()=>toggleBypass(e.id),'Bypass'); byp.classList.add('byp');
  head.append(byp,
    mk('↑',null,()=>moveEffect(e.id,-1),'Move up'),
    mk('↓',null,()=>moveEffect(e.id, 1),'Move down'),
    mk('✕',null,()=>removeEffect(e.id),'Remove'));
  card.appendChild(head);

  const body=document.createElement('div'); body.className='body';
  if(e.buildBody){ e.buildBody(body); }
  else {
    const grid=document.createElement('div'); grid.className='grid';
    e.controls.forEach(c=>grid.appendChild(buildControl(c)));
    body.appendChild(grid);
    if(e.mount) e.mount(body);
  }
  card.appendChild(body);
  return card;
}

// ============================================================ transport
function startSource(off){
  source=ctx.createBufferSource(); source.buffer=buffer; source.loop=$('loop').checked;
  source.connect(inputBus);
  source.onended=()=>{ if(playing && !source.loop) stop(); };
  source.start(0, off); startCtxTime=ctx.currentTime; startOffset=off;
}
function play(){ if(!buffer) return; ensureCtx(); if(ctx.state==='suspended')ctx.resume(); if(playing)return;
  rebuild(); startSource(startOffset % buffer.duration); playing=true; setPlayBtn(true);
  cancelAnimationFrame(rafId); tick(); }   // cancel any pending frame first, so a synchronous pause→play (e.g. seek) can't leave two loops running
function pause(){ if(!playing)return; startOffset=pos(); source.onended=null; source.stop(); source=null; playing=false; setPlayBtn(false); }
function stop(){ if(source){source.onended=null; try{source.stop();}catch(_){} source=null;} playing=false; startOffset=0;
  setPlayBtn(false); updateSeek(0); drawAll(); }   // don't kill the loop — let any reverb/delay tail keep scrolling until it goes silent
function pos(){ if(!buffer)return 0; if(!playing)return startOffset; let p=startOffset+(ctx.currentTime-startCtxTime);
  if(source&&source.loop)p%=buffer.duration; return Math.min(p,buffer.duration); }

let seeking=false;
function updateSeek(t){ if(!buffer)return; if(!seeking)$('seek').value=Math.round(t/buffer.duration*1000)||0;
  $('time').textContent=fmtT(t)+' / '+fmtT(buffer.duration); }

// ============================================================ render loop
// Once started (on play), it keeps running while ANY effect is loaded — no audio is inspected, the
// analyzers (e.g. the spectrogram) simply keep scrolling, so a reverb/delay tail can be watched after
// Stop. It stops only when the chain is emptied (a "closed" rack uses no CPU). play() cancels any pending
// frame before starting, so there's always exactly one loop.
function tick(){
  const was=active;
  active = playing || effects.length>0;
  if(!active){ if(was) drawAll(); rafId=0; return; }   // chain empty + stopped → settle to idle once, then stop
  if(playing && !seeking) updateSeek(pos());
  drawAll(); rafId=requestAnimationFrame(tick);
}
function drawAll(){ drawSpec(); drawMeters(); effects.forEach(e=>e.frame&&e.frame()); }

const specBuf=new Float32Array(2048);   // eqRtaBuf / compBuf live in core.js (shared across effects + visualizers)
function drawSpec(){
  const cv=$('spec'), g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx?ctx.sampleRate:48000, fmin=20, fmax=fs/2;
  const xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w;
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  [100,1000,10000].forEach(fr=>{ if(fr>fmax)return; const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h-11);g.stroke();
    g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  if(!ctx||!active)return;
  specAnalyser.getFloatFrequencyData(specBuf);
  g.strokeStyle='#4fc3f7'; g.lineWidth=1.4; g.beginPath(); let started=false;
  const bins=specAnalyser.frequencyBinCount;
  for(let i=1;i<bins;i++){ const fr=i*fs/specAnalyser.fftSize; if(fr<fmin||fr>fmax)continue;
    const x=xOf(fr), y=h-((specBuf[i]+100)/100)*h; started?g.lineTo(x,y):(g.moveTo(x,y),started=true); }
  g.stroke();
}

const mBuf=new Float32Array(1024); let pkL=0,pkR=0;
function drawMeters(){
  if(!ctx)return;
  const read=an=>{ an.getFloatTimeDomainData(mBuf); let p=0; for(let i=0;i<mBuf.length;i++){const a=Math.abs(mBuf[i]); if(a>p)p=a;} return p; };
  const L=active?read(anL):0, R=active?read(anR):0;
  // peak-hold with a slow release while there's sound (incl. a tail); snap empty once silent (the loop
  // stops then, so a gradual release would otherwise never finish — leaving a residual bar)
  pkL=active?Math.max(L,pkL*0.92):0; pkR=active?Math.max(R,pkR*0.92):0;
  const map=p=>{ const db=20*log10(p+1e-9); return {w:clamp((db+60)/60*100,0,100), db}; };
  const a=map(pkL), b=map(pkR);
  $('mL').style.width=a.w+'%'; $('mR').style.width=b.w+'%';
  $('dbL').textContent=a.db<-59?'-∞':a.db.toFixed(1);
  $('dbR').textContent=b.db<-59?'-∞':b.db.toFixed(1);
}

// ============================================================ file load
// collapse the big dashed dropzone into a compact "replace" button once we have audio
function setDropLoaded(){ const d=$('drop'); d.classList.add('loaded'); d.innerHTML='<b>↻</b> replace audio'; }

let loading=false;   // guards against overlapping loads while a file is still decoding
// lock the load-triggering controls (and transport) and flip the busy/spinner state
function setLoading(on){
  loading=on;
  $('drop').classList.toggle('busy', on);
  $('demo').disabled=on;
  ['play','stop','seek'].forEach(id=>$(id).disabled = on ? true : !buffer);
}
const spinnerHTML=(verb,name)=>'<span class="spinner"></span> '+verb+' <span class="filename">'+esc(name)+'</span> …';

// shared decode + wire-up for both local files and remote demo tracks
async function useAudioBytes(bytes, name){
  const buf=await ctx.decodeAudioData(bytes);
  if(playing)stop();
  buffer=buf; startOffset=0;
  const layout=buf.numberOfChannels===2?'stereo':(buf.numberOfChannels===1?'mono → stereo':'multi-channel → stereo');
  $('fileinfo').innerHTML='<span class="filename">'+esc(name)+'</span> · '+buf.numberOfChannels+' ch ('+layout+') · '+buf.sampleRate.toLocaleString()+' Hz · '+fmtT(buf.duration);
  setDropLoaded(); updateSeek(0); drawAll();
}

async function loadFile(file){
  if(loading)return;
  ensureCtx(); setLoading(true);
  const fi=$('fileinfo'); fi.style.display='block'; fi.innerHTML=spinnerHTML('Decoding',file.name);
  try{ await useAudioBytes(await file.arrayBuffer(), file.name); }
  catch(err){ fi.innerHTML='<span style="color:var(--bad)">Could not decode this file.</span> '+esc(String(err.message||err)); }
  finally{ setLoading(false); }
}

// load a Creative-Commons / public-domain demo track streamed from archive.org (CORS-enabled)
async function loadDemo(url, name){
  if(loading)return;
  ensureCtx(); setLoading(true);
  const fi=$('fileinfo'); fi.style.display='block'; fi.innerHTML=spinnerHTML('Loading',name);
  try{
    const res=await fetch(url); if(!res.ok) throw new Error('HTTP '+res.status);
    await useAudioBytes(await res.arrayBuffer(), name);
  }catch(err){ fi.innerHTML='<span style="color:var(--bad)">Could not load this demo track.</span> '+esc(String(err.message||err)); }
  finally{ setLoading(false); }
}

// ============================================================ helpers + wiring
function fmtT(s){ s=Math.max(0,s|0); return Math.floor(s/60)+':'+String(s%60).padStart(2,'0'); }
function esc(s){ return s.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

// palette
const paletteBtns={};
PALETTE_GROUPS.forEach(([cat,items])=>{
  const grp=document.createElement('div'); grp.className='palgroup';
  const h=document.createElement('div'); h.className='palcat'; h.textContent=cat; grp.appendChild(h);
  const rowEl=document.createElement('div'); rowEl.className='palrow';
  items.forEach(([t,label])=>{ const b=document.createElement('button'); b.innerHTML='<b>+</b>'+label; b.onclick=()=>{ addEffect(t, addAt); closeAddModal(); }; rowEl.appendChild(b); paletteBtns[t]=b; });
  grp.appendChild(rowEl); $('palette').appendChild(grp);
});
// disable an effect's palette button once its per-type limit (3) or the total chain limit (10) is hit
function updatePalette(){
  const full=effects.length>=MAX_TOTAL;
  PALETTE.forEach(([t])=>{ const b=paletteBtns[t]; if(!b)return;
    const atType=typeCount(t)>=MAX_PER_TYPE; b.disabled=full||atType;
    b.title=atType?('Limit reached — max '+MAX_PER_TYPE+' of this effect')
                  :(full?('Chain is full — max '+MAX_TOTAL+' effects'):''); });
}
$('clear_chain').onclick=()=>{
  const clearing=effects.slice();
  clearing.forEach(e=>setEffectBypass(e,true));
  setTimeout(()=>{ for(const e of clearing){ const i=effects.indexOf(e); if(i>=0)effects.splice(i,1); } renderChain(); rebuild(); },16);
};
// bypass all / un-bypass all (toggles: if everything is already bypassed, turn them all back on)
$('bypass_chain').onclick=()=>{
  if(!effects.length) return;
  const allByp=effects.every(e=>e.bypass);
  effects.forEach(e=>setEffectBypass(e,!allByp));
  renderChain();
};

// ============================================================ shareable settings (all in the URL hash)
// The whole rack — precision mode, master gain, every effect's type/bypass/slider values plus the bits
// that aren't sliders (e.serialize(): EQ band shapes, Gain/Pan & imager polarity, saturator/mod mode) —
// is packed into the URL hash. No server: captureState() -> JSON -> native deflate (CompressionStream)
// -> base64url. Opening such a link rebuilds the chain on boot (loadFromHash). The hash never reaches a
// server, so it works on any static host and stays out of logs.
const r3=v=>Math.round(v*1000)/1000;   // trim float noise so the JSON (and the link) stays compact
function captureState(){
  return { v:1, w:workletMode?1:0, m:r3(+$('mg').value),
    fx:effects.map(e=>{
      const o={ t:e.type, b:e.bypass?1:0, c:e.controls.map(c=>r3(c.value)) };   // controls by index (layout is fixed per type+mode)
      if(e.serialize){ const s=e.serialize(); if(s) o.s=s; }
      return o;
    }) };
}
function b64urlEnc(bytes){ let s=''; for(let i=0;i<bytes.length;i++) s+=String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
function b64urlDec(str){ str=str.replace(/-/g,'+').replace(/_/g,'/'); const bin=atob(str);
  const b=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++) b[i]=bin.charCodeAt(i); return b; }
async function deflateStr(str){ const cs=new CompressionStream('deflate-raw');
  const buf=await new Response(new Blob([str]).stream().pipeThrough(cs)).arrayBuffer(); return new Uint8Array(buf); }
async function inflateBytes(bytes){ const ds=new DecompressionStream('deflate-raw');
  return await new Response(new Blob([bytes]).stream().pipeThrough(ds)).text(); }
// first char is the scheme: 'A' = deflate-raw, 'B' = uncompressed (fallback when CompressionStream is missing)
async function encodeState(st){ const json=JSON.stringify(st);
  if(typeof CompressionStream==='function'){ try{ return 'A'+b64urlEnc(await deflateStr(json)); }catch(_){} }
  return 'B'+b64urlEnc(new TextEncoder().encode(json)); }
async function decodeState(payload){ if(!payload) return null; const scheme=payload[0], bytes=b64urlDec(payload.slice(1));
  const json = scheme==='A' ? await inflateBytes(bytes) : scheme==='B' ? new TextDecoder().decode(bytes) : null;
  return json==null ? null : JSON.parse(json); }

// rebuild the entire chain from a decoded state object (replaces whatever is loaded)
async function applyState(st){
  if(!st || !Array.isArray(st.fx)) return false;
  // precision mode first: it decides each effect's control layout, so the index-based restore lines up
  let wantWk=!!st.w; if(wantWk) wantWk=await ensureWorklet();
  workletMode=wantWk; if($('wkmode')) $('wkmode').checked=workletMode;
  const lab=$('wklab'); if(lab) lab.innerHTML='Precision <b>'+(workletMode?'on':'off')+'</b>';
  if(Number.isFinite(st.m)){ const mv=clamp(st.m,-36,12); $('mg').value=mv; $('mgVal').textContent=f.db(mv); setMasterGain(mv); }
  // wipe the current chain (orphan each effect's wrapper graph)
  effects.splice(0).forEach(e=>{ try{ e.chainInput.disconnect(); e.chainOutput.disconnect(); }catch(_){} });
  st.fx.forEach(d=>{
    if(!FACTORY[d.t] || !canAdd(d.t)) return;     // skip unknown types / respect the per-type & total caps
    const fx=FACTORY[d.t](); fx.id=nextId++; fx.bypass=false;
    if(Array.isArray(d.c)) fx.controls.forEach((c,i)=>{ const v=d.c[i]; if(Number.isFinite(v)) c.value=clamp(v,c.min,c.max); });
    fx.controls.forEach(c=>c.apply(c.value));
    fx.controls.forEach(c=>{ if(c.commit) c.commit(c.value); });   // e.g. reverb regenerates its IR
    if(fx.restore){ try{ fx.restore(d.s); }catch(_){} }            // non-slider state (band shapes, modes, polarity…)
    initEffectRouting(fx);
    if(d.b) setEffectBypass(fx,true,true);
    effects.push(fx);
  });
  renderChain(); rebuild();
  return true;
}
async function loadFromHash(){
  const m=(location.hash||'').match(/[#&]s=([^&]+)/); if(!m) return false;
  let ok=false;
  try{ ok=await applyState(await decodeState(m[1])); }
  catch(e){ console.warn('Could not load shared settings:',e); }
  // settings are now baked into the rack — strip the long #s=… so the target tab's address bar stays clean.
  // (replaceState doesn't fire hashchange, so this never re-enters the loader.)
  if(ok){ try{ history.replaceState(null,'',location.href.replace(/#.*$/,'')); }catch(_){} }
  return ok;
}
// opening a shared link in the same tab only changes the hash (no page reload), so apply it here too
addEventListener('hashchange', ()=>{ loadFromHash(); });

// "share settings" button — build the link, drop it in the address bar, copy to clipboard
function fallbackCopy(text){ try{ const ta=document.createElement('textarea'); ta.value=text;
  ta.style.position='fixed'; ta.style.opacity='0'; document.body.appendChild(ta); ta.focus(); ta.select();
  const ok=document.execCommand('copy'); document.body.removeChild(ta); return ok; }catch(_){ return false; } }
function copyText(text){ if(navigator.clipboard && navigator.clipboard.writeText)
    return navigator.clipboard.writeText(text).then(()=>true,()=>fallbackCopy(text));
  return Promise.resolve(fallbackCopy(text)); }
const shareBtn=$('share_fx');
if(shareBtn) shareBtn.onclick=async ()=>{
  if(!shareBtn.dataset.orig) shareBtn.dataset.orig=shareBtn.textContent;
  const orig=shareBtn.dataset.orig;
  try{
    const payload=await encodeState(captureState());
    const url=location.href.replace(/#.*$/,'')+'#s='+payload;   // build the link WITHOUT touching this tab's address bar
    if(await copyText(url)){ shareBtn.textContent='✓ link copied'; }
    else { try{ prompt('Copy this shareable link:', url); }catch(_){} shareBtn.textContent='link ready — copy it'; }
  }catch(e){ console.error('share failed',e); shareBtn.textContent='couldn’t build link'; }
  setTimeout(()=>{ shareBtn.textContent=orig; }, 1900);
};

// Add-effect modal: close via ✕, backdrop click, or Escape
$('addClose').onclick=closeAddModal;
$('addModal').addEventListener('click',e=>{ if(e.target===$('addModal')) closeAddModal(); });
addEventListener('keydown',e=>{ if(e.key==='Escape' && !$('addModal').hidden){ e.preventDefault(); closeAddModal(); } });

// file
$('drop').onclick=()=>$('file').click();
$('file').onchange=()=>{ if($('file').files[0])loadFile($('file').files[0]); };
// demo tracks — reset the picker after each choice so the same track can be re-loaded
$('demo').onchange=e=>{ const o=e.target.selectedOptions[0], url=o&&o.value, name=o&&o.dataset.name; e.target.selectedIndex=0; if(url)loadDemo(url,name); };
['dragenter','dragover'].forEach(ev=>$('drop').addEventListener(ev,e=>{e.preventDefault();$('drop').classList.add('hot');}));
['dragleave','drop'].forEach(ev=>$('drop').addEventListener(ev,e=>{e.preventDefault();$('drop').classList.remove('hot');}));
$('drop').addEventListener('drop',e=>{ const f=e.dataTransfer.files[0]; if(f)loadFile(f); });

// transport
$('play').onclick=()=>playing?pause():play();
$('stop').onclick=stop;
$('loop').onchange=()=>{ if(source)source.loop=$('loop').checked; };
$('seek').addEventListener('input',()=>seeking=true);
$('seek').addEventListener('change',()=>{ if(!buffer){seeking=false;return;} startOffset=$('seek').value/1000*buffer.duration;
  if(playing){pause();play();} else updateSeek(startOffset); seeking=false; });

// master
$('mg').oninput=()=>{ const v=+$('mg').value; $('mgVal').textContent=f.db(v); if(ctx)setMasterGain(v); };

// AudioWorklet Mode switch
const wkLabel=()=>{ const el=$('wklab'); if(el) el.innerHTML='Precision <b>'+(workletMode?'on':'off')+'</b>'; };
$('wkmode').addEventListener('change',async()=>{
  const want=$('wkmode').checked; $('wkmode').disabled=true;
  const ok=await setWorkletMode(want);
  if(!ok && want){ $('wkmode').checked=false; }   // load failed / unsupported — revert the switch
  $('wkmode').disabled=false; wkLabel();
});

// keys
addEventListener('keydown',e=>{ if(e.target.tagName==='INPUT'&&e.target.type!=='range')return;
  if(e.code==='Space'){e.preventDefault(); if(buffer)playing?pause():play();}
  else if(e.key==='l'||e.key==='L'){ $('loop').checked=!$('loop').checked; $('loop').onchange(); } });

// boot: restore a shared rack from the URL hash if present, otherwise a sensible starting chain
ensureCtx();
setPlayBtn(false);            // swap the static ▶ glyph for the SVG icon
(async()=>{
  let loaded=false;
  try{ loaded=await loadFromHash(); }catch(_){}
  if(loaded){ drawAll(); return; }          // a shared link already chose its own Precision setting — respect it
  addEffect('eq'); addEffect('comp'); addEffect('limiter');
  drawAll();                                // paint the default rack immediately, off the self-test's critical path
  // Self-test the AudioWorklet DSP; where it genuinely works, boot straight into Precision mode.
  try{
    if(await selftestWorklet() && await setWorkletMode(true)){ $('wkmode').checked=true; wkLabel(); drawAll(); }
  }catch(_){}
})();
