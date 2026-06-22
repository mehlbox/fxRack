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
let inputBus, masterGain, outBus, specAnalyser, splitter, anL, anR;
let startCtxTime=0, startOffset=0, rafId=0;
const effects=[];           // ordered chain
let nextId=1;

function ensureCtx(){
  if(ctx) return;
  ctx=new (window.AudioContext||window.webkitAudioContext)();
  inputBus  = ctx.createGain();
  masterGain= ctx.createGain();
  outBus    = ctx.createGain();
  specAnalyser=ctx.createAnalyser(); specAnalyser.fftSize=4096; specAnalyser.smoothingTimeConstant=.78;
  splitter  = ctx.createChannelSplitter(2);
  anL=ctx.createAnalyser(); anR=ctx.createAnalyser(); anL.fftSize=anR.fftSize=1024;

  setMasterGain(parseFloat($('mg').value));

  // fixed master path:  masterGain -> outBus -> destination (+ analysis taps)
  masterGain.connect(outBus); outBus.connect(ctx.destination);
  outBus.connect(specAnalyser);
  outBus.connect(splitter); splitter.connect(anL,0); splitter.connect(anR,1);
}

function setMasterGain(db){ masterGain.gain.value=Math.pow(10,db/20); }

// rebuild only the inter-module wiring; internal effect graphs are persistent
function rebuild(){
  if(!ctx) return;
  try{inputBus.disconnect();}catch(_){}
  effects.forEach(e=>{ try{e.output.disconnect();}catch(_){} });
  let prev=inputBus;
  effects.filter(e=>!e.bypass).forEach(e=>{ prev.connect(e.input); prev=e.output; });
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
