"use strict";
const $ = id => document.getElementById(id);
const log10 = Math.log10, clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
// coarse pointer (touch) — drives bigger hit targets / handles on mobile, no effect on desktop
const COARSE = typeof matchMedia==='function' && matchMedia('(pointer:coarse)').matches;

// Inline SVG glyphs that inherit currentColor — render identically and monochrome
// everywhere. (Android has no ⏻ power glyph, and shows ⏸/▶ as colored emoji.)
const ICON={
  play :'<svg class="i" viewBox="0 0 16 16"><path fill="currentColor" d="M4 2.5v11l9-5.5z"/></svg>',
  pause:'<svg class="i" viewBox="0 0 16 16"><path fill="currentColor" d="M4 2.5h3.1v11H4zM8.9 2.5H12v11H8.9z"/></svg>',
  power:'<svg class="i pw" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 3v7"/><path d="M7.4 6.6a7 7 0 1 0 9.2 0"/></svg>',
};
function setPlayBtn(isPlaying){ $('play').innerHTML=(isPlaying?ICON.pause:ICON.play)+' '+(isPlaying?'Pause':'Play'); }

// ============================================================ audio core
let ctx=null, buffer=null, source=null, playing=false;
let active=false;   // render loop animating — playing, or effects still loaded so analyzers (spectrogram, etc.) keep scrolling
let inputBus, masterGain, outBus, specAnalyser, splitter, anL, anR;
let startCtxTime=0, startOffset=0, rafId=0;
const effects=[];           // ordered chain
let nextId=1;

// "Precision mode" (the UI name) — AudioWorklet-backed. When on, the dynamics effects build worklet
// graphs with sample-accurate ballistics; when off, they use the native-node fallback. The default is
// decided at boot by a functional self-test (selftestWorklet): on where the DSP genuinely works, off
// otherwise. A shared link's explicit setting always wins. The module is loaded lazily the first time
// the mode is enabled (addModule is async + per-context).
let workletMode=false, workletReady=false, workletLoadP=null;

// The rack is deliberately a stereo processor. Web Audio up-mixes mono files and
// down-mixes larger layouts using its standard speaker interpretation before they
// reach any effect, meter, or goniometer.
function stereoBus(){
  const n=ctx.createGain();
  n.channelCount=2;
  n.channelCountMode='explicit';
  n.channelInterpretation='speakers';
  return n;
}

// UI events arrive on the main thread. A short native AudioParam ramp prevents
// discontinuities/zipper noise from direct value assignment during playback.
function setParamSmooth(param,value,seconds=.012){
  // Before the first user gesture the context is suspended, so scheduled ramps do
  // not advance. Apply the intrinsic value directly there; otherwise initial graphs
  // would show browser defaults (not the effect's declared defaults).
  if(!ctx || !Number.isFinite(value) || ctx.state!=='running' || seconds<=0){
    if(ctx) param.cancelScheduledValues(ctx.currentTime);
    param.value=value;
    return;
  }
  const t=ctx.currentTime;
  let held=false;
  if(typeof param.cancelAndHoldAtTime==='function'){
    try{ param.cancelAndHoldAtTime(t); held=true; }catch(_){}
  }
  if(!held){ param.cancelScheduledValues(t); param.setValueAtTime(param.value,t); }
  param.linearRampToValueAtTime(value,t+seconds);
}

function ensureCtx(){
  if(ctx) return;
  ctx=new (window.AudioContext||window.webkitAudioContext)();
  inputBus  = stereoBus();
  masterGain= stereoBus();
  outBus    = stereoBus();
  specAnalyser=ctx.createAnalyser(); specAnalyser.fftSize=4096; specAnalyser.smoothingTimeConstant=.78;
  splitter  = ctx.createChannelSplitter(2);
  anL=ctx.createAnalyser(); anR=ctx.createAnalyser(); anL.fftSize=anR.fftSize=1024;

  setMasterGain(parseFloat($('mg').value));

  // fixed master path:  masterGain -> outBus -> destination (+ analysis taps)
  masterGain.connect(outBus); outBus.connect(ctx.destination);
  outBus.connect(specAnalyser);
  outBus.connect(splitter); splitter.connect(anL,0); splitter.connect(anR,1);
}

function setMasterGain(db){ setParamSmooth(masterGain.gain,Math.pow(10,db/20)); }

// Load the worklet module once (per context). Resolves true when 'dynamics' is registered and
// ready to instantiate, false if unsupported or the fetch fails — callers fall back to native.
function ensureWorklet(){
  if(workletReady) return Promise.resolve(true);
  if(!ctx || !ctx.audioWorklet) return Promise.resolve(false);
  if(!workletLoadP){
    workletLoadP = ctx.audioWorklet.addModule('worklets.js')
      .then(()=>{ workletReady=true; return true; })
      .catch(err=>{ workletLoadP=null; console.error('AudioWorklet load failed',err); return false; });
  }
  return workletLoadP;
}

// Functional self-test for the AudioWorklet DSP. The live context is suspended until the first user
// gesture, so a real "does it actually process audio" check has to run offline: render a full-scale
// (0 dBFS) tone through the 'dynamics' compressor inside an OfflineAudioContext — which renders without
// a gesture — and confirm the processor loaded, instantiated AND pulled the level down. Resolves true
// only when the DSP genuinely works here; the boot uses it to decide whether Precision mode defaults on.
async function selftestWorklet(){
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if(typeof OAC!=='function') return false;
  try{
    const sr=48000, len=Math.round(sr*0.3);
    const oc=new OAC(1,len,sr);
    if(!oc.audioWorklet) return false;
    await oc.audioWorklet.addModule('worklets.js');
    const osc=oc.createOscillator(); osc.frequency.value=220;          // full-scale tone, peak ≈ 0 dBFS
    const node=new AudioWorkletNode(oc,'dynamics',{
      numberOfInputs:1, numberOfOutputs:1, outputChannelCount:[1],
      channelCount:1, channelCountMode:'explicit', channelInterpretation:'speakers',
      processorOptions:{ mode:'compressor', maxLookahead:0 } });
    const P=node.parameters;
    P.get('threshold').value=-40; P.get('ratio').value=20; P.get('knee').value=0;
    P.get('attack').value=0.001;  P.get('release').value=0.05;
    osc.connect(node); node.connect(oc.destination); osc.start();
    const buf=await oc.startRendering();
    const d=buf.getChannelData(0);
    let pk=0;                                                          // peak over the settled back half
    for(let i=len>>1;i<len;i++){ const v=d[i]; if(!Number.isFinite(v)) return false; const a=v<0?-v:v; if(a>pk)pk=a; }
    // a -40 dB / 20:1 compressor must drag a 0 dBFS tone well down (≈ -38 dB) yet still pass signal —
    // proves the module loaded, the node instantiated, and process() actually ran the DSP.
    return pk>1e-5 && pk<0.5;
  }catch(err){ console.warn('AudioWorklet self-test failed',err); return false; }
}

// Build the 'dynamics' worklet node and make it quack like the native dynamics nodes the rest of the
// app reads: the same-named AudioParams (.threshold/.ratio/.knee/.attack/.release/.hold/.range) plus a
// live .reduction in dB (negative, like DynamicsCompressorNode.reduction), updated from the processor.
function createDynNode(mode,opts){
  opts=opts||{};
  const node=new AudioWorkletNode(ctx,'dynamics',{
    numberOfInputs:1, numberOfOutputs:1,
    outputChannelCount:[ mode==='deesser'?1:2 ],            // de-esser emits a mono dB control signal
    channelCount:2, channelCountMode:'explicit', channelInterpretation:'speakers',
    processorOptions:{ mode, maxLookahead:opts.maxLookahead||0 }   // ring sized to the max; 'lookahead' param picks the read offset
  });
  ['threshold','ratio','knee','attack','release','hold','range','lookahead'].forEach(p=>{ node[p]=node.parameters.get(p); });
  node.reduction=0;                                         // dB (<=0); the processor posts its current value
  node.port.onmessage=e=>{ node.reduction=e.data; };
  return node;
}

// Each effect keeps a permanent native dry/wet wrapper. Bypassing becomes a short
// crossfade and its internal state remains warm instead of being disconnected.
function initEffectRouting(fx){
  fx.chainInput=stereoBus();
  fx.chainOutput=stereoBus();
  fx._wetRoute=stereoBus();
  fx._dryRoute=stereoBus();
  fx.chainInput.connect(fx.input);
  fx.chainInput.connect(fx._dryRoute);
  fx.output.connect(fx._wetRoute);
  fx._wetRoute.connect(fx.chainOutput);
  fx._dryRoute.connect(fx.chainOutput);
  setEffectBypass(fx,false,true);
}

function setEffectBypass(fx,on,immediate=false){
  fx.bypass=on;
  const time=immediate?0:.012;
  setParamSmooth(fx._wetRoute.gain,on?0:1,time);
  setParamSmooth(fx._dryRoute.gain,on?1:0,time);
}

// rebuild only the inter-module wiring; internal effect graphs are persistent
function rebuild(){
  if(!ctx) return;
  try{inputBus.disconnect();}catch(_){}
  effects.forEach(e=>{ try{e.chainOutput.disconnect();}catch(_){} });
  let prev=inputBus;
  effects.forEach(e=>{ prev.connect(e.chainInput); prev=e.chainOutput; });
  prev.connect(masterGain);
}

// ============================================================ shared analysis scratch buffers
const eqRtaBuf=new Float32Array(2048);   // EQ RTA background (drawEQ)
const compBuf=new Float32Array(1024);    // compressor / limiter input-peak tap

// ============================================================ control model + value formatters
// each control = {label,min,max,step,value,fmt,apply,[commit]}
function ctrl(label,min,max,step,value,fmt,apply,commit){
  return {label,min,max,step,value,fmt,apply,commit};
}
const f={
  hz:v=> v>=1000? (v/1000).toFixed(v<10000?2:1)+' kHz' : Math.round(v)+' Hz',
  db:v=> (v>0?'+':'')+v.toFixed(1)+' dB',
  ms:v=> v>=1000? (v/1000).toFixed(2)+' s' : Math.round(v)+' ms',
  s:v=> v.toFixed(2)+' s',
  pct:v=> Math.round(v)+' %',
  q:v=> 'Q '+v.toFixed(2),
  x:v=> v.toFixed(1)+':1',
  pan:v=> v===0?'C':(v<0? 'L'+Math.round(-v*100):'R'+Math.round(v*100)),
  amt:v=> v.toFixed(0)
};

// ============================================================ control DOM (slider widget)
function buildControl(c){
  const wrap=document.createElement('label'); wrap.className='ctrl';
  const top=document.createElement('div'); top.className='top';
  const name=document.createElement('span'); name.className='name'; name.textContent=c.label;
  const val=document.createElement('span'); val.className='val'; val.textContent=c.fmt(c.value);
  top.append(name,val);
  const inp=document.createElement('input'); inp.type='range'; inp.min=c.min; inp.max=c.max; inp.step=c.step; inp.value=c.value;
  inp.addEventListener('input',()=>{ const v=parseFloat(inp.value); c.value=v; val.textContent=c.fmt(v); c.apply(v); if(!playing)drawAll(); });
  if(c.commit) inp.addEventListener('change',()=>c.commit(parseFloat(inp.value)));
  wrap.append(top,inp);
  c._input=inp; c._val=val; c._wrap=wrap;   // refs so the graph can drive / hide the slider
  return wrap;
}
// set a control programmatically (from the graph): updates slider + label + node
function setCtrl(c,v){ c.value=v; if(c._input)c._input.value=v; if(c._val)c._val.textContent=c.fmt(v); c.apply(v); }
