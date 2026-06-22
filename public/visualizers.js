"use strict";

// ============================================================ visualizers — canvas renderers + curve helpers
function drawLufs(cv, series, M, S, I, target){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const top=0, bot=-40, yOf=db=>clamp((top-db)/(top-bot)*h,0,h);
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let d=0;d>=-40;d-=6){ const y=yOf(d); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); g.fillText(d+'',3,y-1); }
  const ty=yOf(target);                                                                            // target reference line
  g.strokeStyle='rgba(102,187,106,.5)'; g.setLineDash([5,4]); g.beginPath(); g.moveTo(0,ty); g.lineTo(w,ty); g.stroke(); g.setLineDash([]);
  g.fillStyle='rgba(102,187,106,.85)'; g.fillText(target+' LUFS target', w-96, ty-3);
  for(const s of series){ const d=s.d, n=d.length; if(n<2) continue;                                // scrolling history line(s), newest at right
    g.strokeStyle=s.c; g.lineWidth=1.6; g.beginPath();
    for(let i=0;i<n;i++){ const x=w-(n-1-i), y=yOf(d[i]); i?g.lineTo(x,y):g.moveTo(x,y); }
    g.stroke();
    if(series.length===1){ g.lineTo(w,h); g.lineTo(w-(n-1),h); g.closePath(); g.globalAlpha=0.13; g.fillStyle=s.c; g.fill(); g.globalAlpha=1; }
  }
  const fmt=v=> (v<=-70||!isFinite(v))? '−∞' : v.toFixed(1);
  g.font='bold 13px system-ui';
  g.fillStyle='#8a96a6'; g.fillText('M '+fmt(M), 8, 16);
  g.fillStyle='#4fc3f7'; g.fillText('S '+fmt(S), 78, 16);
  g.fillStyle='#ffb74d'; g.fillText('I '+fmt(I), 158, 16);
  g.font='9px system-ui'; g.fillStyle='#5b6675'; g.fillText('LUFS', 232, 12);
}

// ============================================================ EQ curve (per-band colors + white sum + RTA background)
function drawEQ(cv,bands,fx){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx.sampleRate, fmin=20, fmax=fmax2(fs);
  const xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w;
  const dbY=db=>h/2-(db/18)*(h/2-6);
  const N=256, freqs=new Float32Array(N);
  for(let i=0;i<N;i++) freqs[i]=fmin*Math.pow(fmax/fmin,i/(N-1));
  // grid
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  g.beginPath(); g.moveTo(0,h/2); g.lineTo(w,h/2); g.stroke();
  [100,1000,10000].forEach(fr=>{ const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke();
    g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  g.fillText('+18',2,10); g.fillText('-18',2,h-12);
  // RTA background
  if(fx.rtaOn && playing){
    fx.rta.getFloatFrequencyData(eqRtaBuf); const bins=fx.rta.frequencyBinCount;
    g.fillStyle='rgba(120,200,255,0.13)'; g.beginPath(); let started=false;
    for(let i=1;i<bins;i++){ const fr=i*fs/fx.rta.fftSize; if(fr<fmin||fr>fmax)continue;
      const x=xOf(fr), y=clamp(h-((eqRtaBuf[i]+100)/100)*h,0,h);
      if(!started){ g.moveTo(x,h); g.lineTo(x,y); started=true; } else g.lineTo(x,y); }
    g.lineTo(w,h); g.closePath(); g.fill();
  }
  // per-band curves (each its own color) + accumulate product for the sum
  const mag=new Float32Array(N), ph=new Float32Array(N), tot=new Float32Array(N).fill(1);
  bands.forEach(b=>{ b.node.getFrequencyResponse(freqs,mag,ph);
    g.strokeStyle=b.color; g.lineWidth=1.2; g.globalAlpha=b.enabled?.85:.22; g.beginPath();
    for(let i=0;i<N;i++){ tot[i]*=mag[i]; const x=xOf(freqs[i]), y=dbY(20*log10(mag[i]+1e-9)); i?g.lineTo(x,y):g.moveTo(x,y); }
    g.stroke();
  });
  g.globalAlpha=1;
  // summed response (white)
  g.strokeStyle='#ffffff'; g.lineWidth=2; g.beginPath();
  for(let i=0;i<N;i++){ const x=xOf(freqs[i]), y=dbY(20*log10(tot[i]+1e-9)); i?g.lineTo(x,y):g.moveTo(x,y); }
  g.stroke();
  // draggable band handles — larger on touch so they're easy to grab
  const hr=COARSE?8:5.5;
  bands.forEach(b=>{
    const pass=(b.mode==='hp'||b.mode==='lp');
    const x=xOf(b.freq), y=pass?dbY(0):dbY(clamp(b.gain,-18,18));
    g.globalAlpha=b.enabled?1:.3;
    g.fillStyle=b.color; g.beginPath(); g.arc(x,y,hr,0,7); g.fill();
    g.lineWidth=2; g.strokeStyle='#0a0d12'; g.stroke();
  });
  g.globalAlpha=1;
}
function fmax2(fs){ return Math.min(20000, fs/2); }

// ============================================================ graphic EQ summed response
function drawGEQ(cv,nodes){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx.sampleRate, fmin=20, fmax=fmax2(fs);
  const xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w, dbY=db=>h/2-(db/12)*(h/2-6);
  const N=256, freqs=new Float32Array(N); for(let i=0;i<N;i++) freqs[i]=fmin*Math.pow(fmax/fmin,i/(N-1));
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  g.beginPath(); g.moveTo(0,h/2); g.lineTo(w,h/2); g.stroke();
  [100,1000,10000].forEach(fr=>{ const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  g.fillText('+12',2,10); g.fillText('-12',2,h-12);
  const mag=new Float32Array(N), ph=new Float32Array(N), tot=new Float32Array(N).fill(1);
  nodes.forEach(n=>{ n.getFrequencyResponse(freqs,mag,ph); for(let i=0;i<N;i++) tot[i]*=mag[i]; });
  g.strokeStyle='#4fc3f7'; g.lineWidth=2; g.beginPath();
  for(let i=0;i<N;i++){ const x=xOf(freqs[i]), y=dbY(20*log10(tot[i]+1e-9)); i?g.lineTo(x,y):g.moveTo(x,y); }
  g.stroke();
}

// ============================================================ de-esser sibilance notch (frequency response; notch depth = live ducking)
function drawDeess(cv,viz,freq,gr,maxCut){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx.sampleRate, fmin=20, fmax=fmax2(fs), SCALE=30;   // fixed y-axis depth so the grid stays put when Range moves
  const xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w, yOf=db=>4+(-db/SCALE)*(h-8);
  // grid: dB cut lines (0 at top, downward) + frequency marks
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let d=-6;d>=-SCALE;d-=6){ const y=yOf(d); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); g.fillText(d+' dB',3,y-1); }
  [100,1000,10000].forEach(fr=>{ if(fr>fmax)return; const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  // draw the *actual* peaking notch (the same filter shape the audio applies) at a given cut depth
  const N=256, freqs=new Float32Array(N), mag=new Float32Array(N), ph=new Float32Array(N);
  for(let i=0;i<N;i++) freqs[i]=fmin*Math.pow(fmax/fmin,i/(N-1));
  viz.frequency.value=clamp(freq,fmin,fmax);
  const band=(depth,fill,stroke,lw,dash)=>{
    viz.gain.value=-depth; viz.getFrequencyResponse(freqs,mag,ph);
    if(fill){ g.fillStyle=fill; g.beginPath(); g.moveTo(xOf(freqs[0]),yOf(0));
      for(let i=0;i<N;i++) g.lineTo(xOf(freqs[i]), yOf(20*log10(mag[i]+1e-9))); g.lineTo(xOf(freqs[N-1]),yOf(0)); g.closePath(); g.fill(); }
    if(stroke){ g.strokeStyle=stroke; g.lineWidth=lw; g.setLineDash(dash||[]); g.beginPath();
      for(let i=0;i<N;i++){ const x=xOf(freqs[i]), y=yOf(20*log10(mag[i]+1e-9)); i?g.lineTo(x,y):g.moveTo(x,y); } g.stroke(); g.setLineDash([]); }
  };
  // static reference: the deepest notch the current Range allows (faint, neutral)
  band(maxCut,'rgba(130,150,170,0.09)','rgba(130,150,170,0.5)',1,[4,3]);
  // centre-frequency marker
  const cx=xOf(clamp(freq,fmin,fmax));
  g.strokeStyle='rgba(255,202,40,.28)'; g.setLineDash([3,4]); g.beginPath(); g.moveTo(cx,0); g.lineTo(cx,h); g.stroke(); g.setLineDash([]);
  // live notch: current sibilance ducking (yellow)
  band(clamp(gr,0,maxCut),'rgba(255,202,40,0.22)','#ffca28',1.8);
  g.fillStyle='#ffca28'; g.fillText(freq>=1000?(freq/1000).toFixed(1)+' kHz':Math.round(freq)+' Hz', clamp(cx+4,2,w-52), 10);
  viz.gain.value=0;
}

// ============================================================ compressor transfer curve (in→out, 1:1 diagonal, operating point)
function compCurve(L,T,R,W){
  if(W>0 && L>(T-W/2) && L<(T+W/2)){ const x=L-T+W/2; return L + (1/R-1)*x*x/(2*W); }
  return L<=T ? L : T+(L-T)/R;
}
function drawComp(cv,comp,makeup,inDb){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const lo=-60, hi=0, sp=hi-lo;
  const xOf=db=>(db-lo)/sp*w, yOf=db=>h-(db-lo)/sp*h;
  // grid
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let d=-48;d<0;d+=12){ const x=xOf(d); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); const y=yOf(d); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); }
  g.fillText('input →',w-42,h-3); g.save(); g.translate(9,40); g.rotate(-Math.PI/2); g.fillText('output →',0,0); g.restore();
  // 1:1 diagonal (no compression reference)
  g.strokeStyle='#3a4654'; g.setLineDash([4,4]); g.beginPath(); g.moveTo(xOf(lo),yOf(lo)); g.lineTo(xOf(hi),yOf(hi)); g.stroke(); g.setLineDash([]);
  const T=comp.threshold.value, R=comp.ratio.value, W=comp.knee.value, mk=20*log10(makeup.gain.value+1e-9);
  // threshold marker
  g.strokeStyle='rgba(239,83,80,.45)'; g.beginPath(); g.moveTo(xOf(T),0); g.lineTo(xOf(T),h); g.stroke();
  g.fillStyle='rgba(239,83,80,.8)'; g.fillText('thr', xOf(T)+3, 10);
  // transfer curve
  g.strokeStyle='#ffb74d'; g.lineWidth=2; g.beginPath();
  for(let i=0;i<=w;i++){ const Lin=lo+i/w*sp; const out=clamp(compCurve(Lin,T,R,W)+mk, lo-12, hi+12); i?g.lineTo(i,yOf(out)):g.moveTo(i,yOf(out)); }
  g.stroke();
  // live operating point: rides the transfer curve at the measured input level
  if(inDb>lo){ const Lin=clamp(inDb,lo,hi), out=clamp(compCurve(Lin,T,R,W)+mk,lo,hi);
    g.strokeStyle='rgba(79,195,247,.35)'; g.beginPath(); g.moveTo(xOf(Lin),h); g.lineTo(xOf(Lin),yOf(out)); g.lineTo(0,yOf(out)); g.stroke();
    g.fillStyle='#4fc3f7'; g.beginPath(); g.arc(xOf(Lin),yOf(out),3.6,0,7); g.fill();
  }
}

// ============================================================ compressor time-domain step response (input/output level + gain reduction over time)
// An illustrative one-pole burst response. The native DynamicsCompressorNode does not expose its
// internal detector, so this explains the controls without claiming a sample-exact trace.
// trueHold (AudioWorklet Mode): the processor performs a real sample-accurate hold, so the reduction
// stays perfectly flat across the hold window; native mode emulates Hold with a 1 s release decay.
function drawCompTime(cv,comp,makeup,relSec,holdSec,trueHold){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const xOf=i=>i/(w-1)*w;
  const T=comp.threshold.value, R=comp.ratio.value, W=comp.knee.value, atk=comp.attack.value, mk=20*log10(makeup.gain.value+1e-9);
  // test burst: quiet baseline, a loud sustain above threshold, then back to quiet.
  const loudDb=-1, quietDb=-24;
  const grQuiet=Math.max(0, quietDb-compCurve(quietDb,T,R,W));   // resting reduction; the envelope starts settled here
  // Attack and release are shown as one-pole time constants: ~63% of the change per constant.
  const aShow=Math.max(atk*5,.006), rShow=holdSec+Math.max(relSec*5,.008), pad=Math.max(.004,(aShow+rShow)*.04);
  const totalT=clamp(pad+aShow+rShow+pad, .03, 6), jumpT=pad, dropT=pad+aShow, relT=dropT+holdSec;
  // simulate the gain-reduction envelope, one step per pixel
  const N=w, dt=totalT/N, inA=new Float32Array(N), outA=new Float32Array(N);
  let grC=grQuiet, holdUntil=-1;
  for(let i=0;i<N;i++){
    const t=i*dt, inDb=(t<jumpT||t>=dropT)?quietDb:loudDb;
    const targetGR=Math.max(0, inDb-compCurve(inDb,T,R,W));
    if(targetGR>=grC) holdUntil=t+holdSec;
    const tau = targetGR>grC ? atk : (t<holdUntil ? (trueHold?Infinity:1) : relSec);   // hold: flat (worklet) vs 1 s decay (native)
    grC += (targetGR-grC) * (tau>0 ? 1-Math.exp(-dt/tau) : 1);                          // tau=Infinity → factor 0 → reduction held flat
    inA[i]=inDb; outA[i]=inDb-grC+mk;
  }
  // auto-fit the dB axis to the content so the output line stays on-screen under heavy gain reduction (or makeup boost)
  let dMin=99, dMax=-99;
  for(let i=0;i<N;i++){ const a=inA[i], b=outA[i]; if(a<dMin)dMin=a; if(b<dMin)dMin=b; if(a>dMax)dMax=a; if(b>dMax)dMax=b; }
  const lo=Math.min(quietDb-6, dMin-4), hi=Math.max(6, Math.ceil((dMax+4)/6)*6), sp=hi-lo;
  const yOf=db=>h-(clamp(db,lo,hi)-lo)/sp*h;
  // grid + dB labels (12 dB steps spanning the fitted range)
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let d=Math.floor(hi/12)*12; d>=lo; d-=12){ const y=yOf(d); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); g.fillText(d+' dB',3,y-2); }
  // time axis: vertical ticks at a "nice" interval, labelled in ms
  const niceStep=v=>{ const p=Math.pow(10,Math.floor(log10(v))), q=v/p; return (q<1.5?1:q<3.5?2:q<7.5?5:10)*p; };
  const step=niceStep(totalT/5); let ti=0;
  for(let t=step; t<totalT-step*.5; t+=step){ const x=t/totalT*w;
    g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke();
    g.fillText(Math.round(t*1000)+(ti++?'':' ms'), x+2, h-4); }
  // phase boundaries: attack start + signal drop
  g.strokeStyle='rgba(120,132,148,.22)';
  [jumpT,dropT].forEach(tt=>{ const x=tt/totalT*w; g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); });
  if(holdSec>0){ const x=relT/totalT*w; g.strokeStyle='rgba(120,132,148,.55)'; g.setLineDash([3,3]);
    g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); g.setLineDash([]); }
  // threshold reference
  g.strokeStyle='rgba(239,83,80,.45)'; g.setLineDash([4,4]); const ty=yOf(T); g.beginPath();g.moveTo(0,ty);g.lineTo(w,ty);g.stroke(); g.setLineDash([]);
  g.fillStyle='rgba(239,83,80,.8)'; g.fillText('thr',w-22,ty-2);
  // shaded gain-reduction band between input (upper) and output (lower)
  g.fillStyle='rgba(255,183,77,.15)'; g.beginPath();
  for(let i=0;i<N;i++){ i?g.lineTo(xOf(i),yOf(inA[i])):g.moveTo(xOf(i),yOf(inA[i])); }
  for(let i=N-1;i>=0;i--) g.lineTo(xOf(i),yOf(outA[i]));
  g.closePath(); g.fill();
  // input level (faint)
  g.strokeStyle='rgba(120,132,148,.85)'; g.lineWidth=1; g.beginPath();
  for(let i=0;i<N;i++){ i?g.lineTo(xOf(i),yOf(inA[i])):g.moveTo(xOf(i),yOf(inA[i])); }
  g.stroke();
  // output level (bright)
  g.strokeStyle='#ffb74d'; g.lineWidth=2; g.beginPath();
  for(let i=0;i<N;i++){ i?g.lineTo(xOf(i),yOf(outA[i])):g.moveTo(xOf(i),yOf(outA[i])); }
  g.stroke();
  // attack-time / release-time markers: a vertical line where each set time elapses (one time constant in)
  g.strokeStyle='rgba(79,195,247,.6)'; g.fillStyle='#4fc3f7'; g.lineWidth=1; g.setLineDash([2,3]);
  const mark=(tEnd,sec,lbl)=>{ const x=tEnd/totalT*w;
    g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke();
    const idx=clamp(Math.round(tEnd/totalT*(N-1)),0,N-1); g.beginPath();g.arc(x,yOf(outA[idx]),2.6,0,7);g.fill();
    const t=lbl+' '+Math.round(sec*1000)+'ms', tw=g.measureText(t).width; g.fillText(t, x+tw+4>w?x-tw-3:x+3, 21); };
  mark(jumpT+atk, atk, 'atk');
  mark(relT+relSec, relSec, 'rel');
  g.setLineDash([]);
  // phase captions (skip a label when its region is too narrow to fit the word)
  g.fillStyle='#7a8494';
  const cap=(t0,t1,txt)=>{ if((t1-t0)/totalT*w>26) g.fillText(txt, t0/totalT*w+3, 11); };
  cap(jumpT,dropT,'attack');
  if(holdSec>0){ cap(dropT,relT,'hold'); cap(relT,totalT,'release'); } else cap(dropT,totalT,'release');
  // in/out legend
  g.fillStyle='#5b6675'; g.fillText('input',5,h-4); g.fillStyle='#ffb74d'; g.fillText('output',38,h-4);
}

// ============================================================ native peak-compressor transfer curve (not a brickwall)
function drawLimiter(cv,lim,inDb,useWk){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const lo=-60, hi=0, sp=hi-lo;
  const xOf=db=>(db-lo)/sp*w, yOf=db=>h-(db-lo)/sp*h;
  const T=lim.threshold.value, R=lim.ratio.value, W=lim.knee.value;
  // grid + axis labels
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let d=-48;d<0;d+=12){ const x=xOf(d); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); const y=yOf(d); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); }
  g.fillText('input →',w-42,h-3); g.save(); g.translate(9,40); g.rotate(-Math.PI/2); g.fillText('output →',0,0); g.restore();
  // compression zone — the native 20:1 curve still rises above threshold
  g.fillStyle='rgba(239,83,80,0.07)'; g.fillRect(0,0,w,yOf(T));
  // 1:1 diagonal (no-limiting reference)
  g.strokeStyle='#3a4654'; g.setLineDash([4,4]); g.beginPath(); g.moveTo(xOf(lo),yOf(lo)); g.lineTo(xOf(hi),yOf(hi)); g.stroke(); g.setLineDash([]);
  // threshold / ceiling line
  g.strokeStyle='rgba(239,83,80,.5)'; g.setLineDash([5,3]); g.beginPath(); g.moveTo(0,yOf(T)); g.lineTo(w,yOf(T)); g.stroke(); g.setLineDash([]);
  g.fillStyle='rgba(239,83,80,.85)'; g.fillText(useWk?'ceiling':'threshold', 3, yOf(T)-3);
  // transfer curve
  g.strokeStyle='#ef5350'; g.lineWidth=2; g.beginPath();
  for(let i=0;i<=w;i++){ const Lin=lo+i/w*sp; const out=clamp(compCurve(Lin,T,R,W), lo-12, hi+12); i?g.lineTo(i,yOf(out)):g.moveTo(i,yOf(out)); }
  g.stroke();
  // live operating point: rides the transfer curve at the measured input level
  if(inDb>lo){ const Lin=clamp(inDb,lo,hi), out=clamp(compCurve(Lin,T,R,W),lo,hi);
    g.strokeStyle='rgba(79,195,247,.35)'; g.beginPath(); g.moveTo(xOf(Lin),h); g.lineTo(xOf(Lin),yOf(out)); g.lineTo(0,yOf(out)); g.stroke();
    g.fillStyle='#4fc3f7'; g.beginPath(); g.arc(xOf(Lin),yOf(out),3.6,0,7); g.fill();
  }
}

// ============================================================ limiter time-domain — look-ahead vs overshoot
// Modeled transient hitting the ceiling. AudioWorklet Mode: look-ahead pulls the gain down BEFORE the
// peak lands, so the output clamps flat at the ceiling. Native: no look-ahead, so the fast-attack gain
// reduction only starts once the peak arrives → a brief overshoot above the ceiling (highlighted red)
// before it settles. (Illustrative, not a sample-exact capture.)
function drawLimiterTime(cv, lim, useWk, relSec, laSec){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const ceil=lim.threshold.value;
  const LA = useWk ? Math.max(0,laSec||0) : 0;             // look-ahead (s), from the slider
  const atk = useWk ? Math.max(LA*0.2,0.0003) : 0.002;     // gain-reduction attack (s), tied to the window (matches the processor)
  const rel = clamp(relSec,0.005,0.5);
  const quietDb = ceil-16, loudDb = ceil+9;                // a transient that punches 9 dB over the ceiling
  const pre=0.008, loud=0.030, relShow=Math.min(rel*3,0.06);
  const jumpT=pre+LA, dropT=jumpT+loud;                    // peak placed so the look-ahead pre-ramp fits on-screen
  const totalT=clamp(jumpT+loud+LA+relShow+0.008,.04,.2);
  const inDbAt=t=>(t<jumpT||t>=dropT)?quietDb:loudDb;
  const N=w, dt=totalT/N, inA=new Float32Array(N), outA=new Float32Array(N);
  let gr=0, holdUntil=-1;
  for(let i=0;i<N;i++){
    const t=i*dt, det=inDbAt(t+LA), tgt=Math.max(0,det-ceil);   // look-ahead: detector sees the signal LA early
    if(tgt>=gr){ gr+=(tgt-gr)*(atk>0?1-Math.exp(-dt/atk):1); holdUntil=t+LA; }   // hold across the look-ahead window
    else if(t>=holdUntil) gr+=(tgt-gr)*(rel>0?1-Math.exp(-dt/rel):1);
    inA[i]=inDbAt(t); outA[i]=inDbAt(t)-gr;
  }
  const lo=Math.min(quietDb-3, ceil-18), hi=loudDb+3, sp=hi-lo;
  const yOf=db=>h-(clamp(db,lo,hi)-lo)/sp*h, xOf=i=>i/(N-1)*w;
  // grid + dB labels
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let d=Math.ceil(hi/6)*6; d>=lo; d-=6){ const y=yOf(d); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); g.fillText(d+' dB',3,y-2); }
  // time ticks (ms)
  const niceStep=v=>{ const p=Math.pow(10,Math.floor(log10(v))), q=v/p; return (q<1.5?1:q<3.5?2:q<7.5?5:10)*p; };
  const step=niceStep(totalT/5); let ti=0;
  for(let t=step;t<totalT-step*.5;t+=step){ const x=t/totalT*w; g.strokeStyle='#1c232d'; g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke();
    g.fillStyle='#5b6675'; g.fillText(Math.round(t*1000)+(ti++?'':' ms'),x+2,h-4); }
  // ceiling line
  const cy=yOf(ceil); g.strokeStyle='rgba(239,83,80,.6)'; g.setLineDash([5,3]); g.beginPath();g.moveTo(0,cy);g.lineTo(w,cy);g.stroke(); g.setLineDash([]);
  g.fillStyle='rgba(239,83,80,.9)'; g.fillText('ceiling',w-40,cy-3);
  // gain-reduction band (between input above and output below)
  g.fillStyle='rgba(255,183,77,.13)'; g.beginPath();
  for(let i=0;i<N;i++){ i?g.lineTo(xOf(i),yOf(inA[i])):g.moveTo(xOf(i),yOf(inA[i])); }
  for(let i=N-1;i>=0;i--) g.lineTo(xOf(i),yOf(outA[i])); g.closePath(); g.fill();
  // overshoot highlight: wherever the output rises above the ceiling (native), fill red up to the ceiling
  g.fillStyle='rgba(239,83,80,.40)';
  for(let i=0;i<N;i++){ if(outA[i]>ceil){ const y=yOf(outA[i]); g.fillRect(xOf(i),y,Math.ceil(w/N)+1,cy-y); } }
  // input (faint) + output (red)
  g.strokeStyle='rgba(120,132,148,.85)'; g.lineWidth=1; g.beginPath();
  for(let i=0;i<N;i++){ i?g.lineTo(xOf(i),yOf(inA[i])):g.moveTo(xOf(i),yOf(inA[i])); } g.stroke();
  g.strokeStyle='#ef5350'; g.lineWidth=2; g.beginPath();
  for(let i=0;i<N;i++){ i?g.lineTo(xOf(i),yOf(outA[i])):g.moveTo(xOf(i),yOf(outA[i])); } g.stroke();
  // caption + legend
  g.fillStyle='#7a8494'; g.font='9px system-ui';
  g.fillText(!useWk ? 'no look-ahead · transient overshoots, then settles'
            : LA>0 ? 'look-ahead '+Math.round(LA*1000)+' ms · output clamps flat at the ceiling'
                   : 'look-ahead 0 ms · no anticipation → transient overshoots', 6, 11);
  g.fillStyle='#5b6675'; g.fillText('input',5,h-4); g.fillStyle='#ef5350'; g.fillText('output',38,h-4);
}

// ============================================================ noise-gate transfer curve (in→out, downward expansion below threshold)
// reduction (dB) applied at a given input level — mirrors dynEngine's buildCurve()
function gateGainDb(L,st){
  const x=L-st.thDb, k=st.knee;
  let gDb;
  if(x>=k/2) gDb=0;                                       // above threshold: open (unity)
  else if(x<=-k/2) gDb=(st.ratio-1)*x;                    // below: steep downward-expansion slope
  else gDb=-(st.ratio-1)*Math.pow(k/2-x,2)/(2*k);         // quadratic soft knee
  return Math.max(st.rangeDb, gDb);                       // clamp to max attenuation (Range)
}
function drawGate(cv,st,inDb){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const lo=-80, hi=0, sp=hi-lo;
  const xOf=db=>(db-lo)/sp*w, yOf=db=>h-(db-lo)/sp*h;
  // grid + axis labels
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let d=lo+16;d<hi;d+=16){ const x=xOf(d); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); const y=yOf(d); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); }
  g.fillText('input →',w-42,h-3); g.save(); g.translate(9,40); g.rotate(-Math.PI/2); g.fillText('output →',0,0); g.restore();
  // shaded "gate closed" zone (input below threshold)
  g.fillStyle='rgba(239,83,80,0.06)'; g.fillRect(0,0,xOf(st.thDb),h);
  // 1:1 diagonal (gate-open reference)
  g.strokeStyle='#3a4654'; g.setLineDash([4,4]); g.beginPath(); g.moveTo(xOf(lo),yOf(lo)); g.lineTo(xOf(hi),yOf(hi)); g.stroke(); g.setLineDash([]);
  // threshold marker
  g.strokeStyle='rgba(239,83,80,.45)'; g.beginPath(); g.moveTo(xOf(st.thDb),0); g.lineTo(xOf(st.thDb),h); g.stroke();
  g.fillStyle='rgba(239,83,80,.8)'; g.fillText('thr', xOf(st.thDb)+3, 10);
  // transfer curve
  g.strokeStyle='#66bb6a'; g.lineWidth=2; g.beginPath();
  for(let i=0;i<=w;i++){ const Lin=lo+i/w*sp; const out=clamp(Lin+gateGainDb(Lin,st), lo-12, hi+12); i?g.lineTo(i,yOf(out)):g.moveTo(i,yOf(out)); }
  g.stroke();
  // live operating point: rides the curve at the measured input level
  if(inDb>lo){ const Lin=clamp(inDb,lo,hi), out=clamp(Lin+gateGainDb(Lin,st),lo,hi);
    g.strokeStyle='rgba(79,195,247,.35)'; g.beginPath(); g.moveTo(xOf(Lin),h); g.lineTo(xOf(Lin),yOf(out)); g.lineTo(0,yOf(out)); g.stroke();
    g.fillStyle='#4fc3f7'; g.beginPath(); g.arc(xOf(Lin),yOf(out),3.6,0,7); g.fill();
  }
}

// ============================================================ reverb decay envelope (build-up = diffusion, then decay)
// delay: decaying echo taps on a time axis — dry at t=0, wet repeats at n·Time fading by Feedback
function drawDelay(cv, timeSec, fb, mix, toneHz){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const pad=22, base=h-15, topY=12;
  let nTaps=1; if(fb>0.01) nTaps=Math.min(16, Math.ceil(Math.log(0.01)/Math.log(Math.min(fb,0.98))));
  const span=Math.max(timeSec*nTaps*1.08, timeSec*1.5, 0.15);
  const xOf=t=> pad + t/span*(w-pad-8), ampY=a=> base - clamp(a,0,1)*(base-topY);
  // time grid (nice step)
  const raw=span/6, mag=Math.pow(10,Math.floor(Math.log10(raw))), r=raw/mag, step=mag*(r>=5?5:r>=2?2:1);
  g.font='9px system-ui'; g.lineWidth=1;
  g.strokeStyle='#26303c'; g.beginPath(); g.moveTo(pad,base); g.lineTo(w,base); g.stroke();
  for(let t=0;t<=span+1e-6;t+=step){ const x=xOf(t); g.strokeStyle='#1c232d'; g.beginPath(); g.moveTo(x,topY-6); g.lineTo(x,base); g.stroke();
    g.fillStyle='#5b6675'; g.fillText(t<1? Math.round(t*1000)+'ms' : t.toFixed(2)+'s', x+2, base+12); }
  // dry tap at t=0 — orange so it reads clearly and stays distinct from the cyan repeats
  const dry=1-mix;
  if(dry>0.002){ g.strokeStyle='#ffb74d'; g.lineWidth=3; g.beginPath(); g.moveTo(xOf(0),base); g.lineTo(xOf(0),ampY(dry)); g.stroke();
    g.fillStyle='#ffb74d'; g.beginPath(); g.arc(xOf(0),ampY(dry),3,0,7); g.fill(); }
  // wet repeats (later taps dimmer to hint at the tone damping)
  for(let n=1;n<=nTaps;n++){ const a=mix*Math.pow(fb,n-1); if(a<0.004)break;
    const x=xOf(timeSec*n), y=ampY(a), dim=clamp(1-(n-1)*0.06,0.3,1);
    g.strokeStyle='rgba(79,195,247,'+dim+')'; g.lineWidth=3; g.beginPath(); g.moveTo(x,base); g.lineTo(x,y); g.stroke();
    g.fillStyle='rgba(79,195,247,'+dim+')'; g.beginPath(); g.arc(x,y,3,0,7); g.fill(); }
  g.fillStyle='#8a96a6'; g.font='9px system-ui';
  g.fillText((timeSec*1000<1000? Math.round(timeSec*1000)+' ms':timeSec.toFixed(2)+' s')+' · fb '+Math.round(fb*100)+'% · hi-cut '+(toneHz>=1000?(toneHz/1000).toFixed(1)+'k':Math.round(toneHz))+' Hz', 6, 10);
}
function drawReverb(cv,pre,T,dec,build,diff){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const total=Math.max(.05, pre+T), xOf=t=>t/total*w;
  const env=t=> (build>0? Math.min(1,t/build):1) * Math.pow(10,-3*Math.pow(t/T,dec)); // build-up × T60 tail curve
  // diffusion texture: low diffusion -> jagged tail (discrete echoes), high -> smooth. deterministic so it doesn't shimmer.
  const wig=(diff!=null?1-diff/100:0), jit=i=>{ const s=Math.sin(i*12.9898+i*i*0.017)*43758.5453; return 1 + wig*0.16*((s-Math.floor(s))*2-1); };
  const yEnv=(t,i)=> h - Math.min(1, env(t)*jit(i))*(h-5);
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  const step=Math.max(.1, Math.round(total/5*10)/10);
  for(let t=0;t<=total+1e-6;t+=step){ const x=xOf(t); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); g.fillText(t.toFixed(1)+'s',x+2,h-2); }
  if(pre>0){ g.fillStyle='rgba(179,136,255,0.10)'; g.fillRect(0,0,xOf(pre),h); }              // pre-delay region
  if(build>0){ g.fillStyle='rgba(102,187,106,0.12)'; g.fillRect(xOf(pre),0,xOf(pre+build)-xOf(pre),h); } // build-up region
  const M=240;
  g.fillStyle='rgba(179,136,255,0.25)'; g.beginPath(); g.moveTo(xOf(pre),h);
  for(let i=0;i<=M;i++){ const t=i/M*T; g.lineTo(xOf(pre+t), yEnv(t,i)); }
  g.lineTo(xOf(pre+T),h); g.closePath(); g.fill();
  g.strokeStyle='#b388ff'; g.lineWidth=1.7; g.beginPath();
  for(let i=0;i<=M;i++){ const t=i/M*T, x=xOf(pre+t), y=yEnv(t,i); i?g.lineTo(x,y):g.moveTo(x,y); }
  g.stroke();
  g.fillStyle='#8a96a6';
  g.fillText(T.toFixed(2)+' s T60'+(pre>0?'  ·  '+Math.round(pre*1000)+' ms pre':'')+(build>0?'  ·  '+Math.round(build*1000)+' ms build':''), 6, 12);
}
// Reverb wet-EQ response: low/high cuts plus a late-tail HF-damp preview. The real
// IR damping changes over time; this uses the same one-pole cutoff at 75% of the tail
// so the graph makes the control's tonal consequence visible without claiming a static filter.
function drawReverbFreq(cv,loCut,hiCut,damp){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx.sampleRate, fmin=20, fmax=fmax2(fs), xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w;
  const top=3, bot=-36, yOf=db=>clamp((top-db)/(top-bot)*h,0,h);
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  [0,-12,-24].forEach(db=>{ const y=yOf(db); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); g.fillText(db+' dB',3,y-1); });
  [100,1000,10000].forEach(fr=>{ if(fr>fmax)return; const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  const N=256, freqs=new Float32Array(N), m1=new Float32Array(N), m2=new Float32Array(N), ph=new Float32Array(N);
  for(let i=0;i<N;i++) freqs[i]=fmin*Math.pow(fmax/fmin,i/(N-1));
  loCut.getFrequencyResponse(freqs,m1,ph); hiCut.getFrequencyResponse(freqs,m2,ph);
  const loOn=loCut.frequency.value>20, hiOn=hiCut.frequency.value<20000;   // a cut parked at its extreme is "off" → draw it flat (no edge roll-off)
  const dAmt=damp/100, previewProgress=.75;
  const dampMag=fr=>{
    if(!dAmt)return 1;
    const cutoff=18000*Math.pow(1500/18000,dAmt*previewProgress);
    const a=1-Math.exp(-2*Math.PI*cutoff/fs), b=1-a, w0=2*Math.PI*fr/fs;
    return a/Math.sqrt(1+b*b-2*b*Math.cos(w0));
  };
  g.beginPath();
  for(let i=0;i<N;i++){ const mag=(loOn?m1[i]:1)*(hiOn?m2[i]:1)*dampMag(freqs[i]), x=xOf(freqs[i]), y=yOf(20*log10(mag+1e-9)); i?g.lineTo(x,y):g.moveTo(x,y); }
  g.strokeStyle='#b388ff'; g.lineWidth=1.7; g.stroke();
  g.lineTo(xOf(freqs[N-1]),h); g.lineTo(xOf(freqs[0]),h); g.closePath();
  g.fillStyle='rgba(179,136,255,0.16)'; g.fill();
  g.fillStyle='#8a96a6'; g.fillText('wet EQ'+(damp>0?' · HF damp @ 75% tail':' · HF damp off'), 6, 12);
}
// reverb stereo width: a centre-out gauge (mono = collapsed, 100% = half, 200% = full)
function drawReverbWidth(cv,wPct){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height, cx=w/2, cy=h/2; g.clearRect(0,0,w,h);
  g.strokeStyle='#1c232d'; g.lineWidth=1; g.beginPath(); g.moveTo(0,cy); g.lineTo(w,cy); g.stroke();
  g.strokeStyle='#2a3340'; g.beginPath(); g.moveTo(cx,3); g.lineTo(cx,h-3); g.stroke();   // centre = mono
  const half=clamp(wPct/200,0,1)*(w/2-6);
  g.fillStyle='rgba(179,136,255,0.30)'; g.fillRect(cx-half, cy-5, half*2, 10);
  g.strokeStyle='#b388ff'; g.lineWidth=2; g.beginPath(); g.moveTo(cx-half,cy); g.lineTo(cx+half,cy); g.stroke();
  g.fillStyle='#b388ff'; g.beginPath(); g.arc(cx-half,cy,3,0,7); g.arc(cx+half,cy,3,0,7); g.fill();
  g.fillStyle='#8a96a6'; g.font='9px system-ui'; g.fillText('width '+Math.round(wPct)+'%', 4, 11);
}

// ============================================================ stereo goniometer (rotated Lissajous: mono = vertical line)
function drawGonio(cv,L,R,live){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height, cx=w/2, cy=h/2, R0=Math.min(cx,cy)-6;
  if(live){ g.fillStyle='rgba(10,13,18,0.30)'; g.fillRect(0,0,w,h); }   // phosphor persistence trail
  else g.clearRect(0,0,w,h);
  g.strokeStyle='#1c232d'; g.lineWidth=1;
  g.beginPath(); g.moveTo(cx,cy-R0); g.lineTo(cx,cy+R0); g.moveTo(cx-R0,cy); g.lineTo(cx+R0,cy);  // M (vertical) / S (horizontal)
  g.moveTo(cx-R0*0.7,cy-R0*0.7); g.lineTo(cx+R0*0.7,cy+R0*0.7); g.moveTo(cx+R0*0.7,cy-R0*0.7); g.lineTo(cx-R0*0.7,cy+R0*0.7); g.stroke();
  g.strokeStyle='#161d27'; g.beginPath(); g.arc(cx,cy,R0,0,7); g.stroke();
  g.fillStyle='#5b6675'; g.font='9px system-ui';
  g.fillText('M',cx+4,cy-R0+11); g.fillText('+S',cx+R0-15,cy-4);
  g.fillText('L',cx-R0+3,cy-R0+11); g.fillText('R',cx+R0-9,cy-R0+11);
  if(!live) return;
  const s=R0*0.48;                                  // L=R=1 -> top edge; L=1,R=-1 -> right edge
  g.fillStyle='rgba(79,195,247,0.55)';
  for(let i=0;i<L.length;i++){ const x=cx+(R[i]-L[i])*s, y=cy-(L[i]+R[i])*s; g.fillRect(x,y,1.4,1.4); }
}
// phase-correlation strip: +1 (mono-safe) .. 0 (wide) .. -1 (cancels)
function drawCorr(cv,corr){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const pad=4, x0=pad, x1=w-pad, mid=(x0+x1)/2, y=h-11;
  const xOf=v=>mid+v*(x1-mid);
  g.fillStyle='rgba(239,83,80,0.16)'; g.fillRect(x0,y-6,mid-x0,12);
  g.fillStyle='rgba(102,187,106,0.16)'; g.fillRect(mid,y-6,x1-mid,12);
  g.strokeStyle='#2b333f'; g.strokeRect(x0,y-6,x1-x0,12);
  g.strokeStyle='#5b6675'; g.beginPath(); g.moveTo(mid,y-8); g.lineTo(mid,y+8); g.stroke();
  const nx=xOf(clamp(corr,-1,1)); g.fillStyle=corr<0?'#ef5350':'#66bb6a';
  g.beginPath(); g.moveTo(nx,y-8); g.lineTo(nx-4,y-15); g.lineTo(nx+4,y-15); g.closePath(); g.fill();
  g.fillStyle='#5b6675'; g.font='9px system-ui'; g.fillText('-1',x0,9); g.fillText('correlation',mid-30,9); g.fillText('+1',x1-12,9);
  g.fillStyle='#e6edf3'; g.font='10px system-ui'; g.fillText(corr.toFixed(2),mid-9,h-1);
}

// ============================================================ saturator transfer curve (waveshaper before its DC blocker)
function drawSaturator(cv,curve,pk,autoDb){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const xOf=x=>(x+1)/2*w, yOf=y=>h-(y+1)/2*h;       // -1..1 -> px
  g.strokeStyle='#1c232d'; g.lineWidth=1;
  for(let v=-1;v<=1.001;v+=0.5){ const x=xOf(v); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); const y=yOf(v); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); }
  g.fillStyle='#5b6675'; g.font='9px system-ui'; g.fillText('input →',w-44,h-4); g.save(); g.translate(9,44); g.rotate(-Math.PI/2); g.fillText('output →',0,0); g.restore();
  if(autoDb!=null){ g.fillStyle='#8a96a6'; g.fillText('auto gain '+(autoDb>=0?'+':'')+autoDb.toFixed(1)+' dB', 4, 10); }
  g.strokeStyle='#3a4654'; g.setLineDash([4,4]); g.beginPath(); g.moveTo(xOf(-1),yOf(-1)); g.lineTo(xOf(1),yOf(1)); g.stroke(); g.setLineDash([]);  // 1:1 reference
  if(pk>0.001){ g.fillStyle='rgba(79,195,247,0.08)'; g.fillRect(xOf(-pk),0,xOf(pk)-xOf(-pk),h);   // exercised input range
    g.strokeStyle='rgba(79,195,247,.3)'; [pk,-pk].forEach(v=>{ const x=xOf(v); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); }); }
  g.strokeStyle='#ffb74d'; g.lineWidth=2; g.beginPath();
  const N=curve.length;
  for(let i=0;i<N;i++){ const x=i/(N-1)*2-1, px=xOf(x), py=yOf(clamp(curve[i],-1.1,1.1)); i?g.lineTo(px,py):g.moveTo(px,py); }
  g.stroke();
}
// live output spectrum — harmonics stack up as you drive (even harmonics appear with bias)
function drawHarmonics(cv,an,buf){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx.sampleRate, fmin=20, fmax=fmax2(fs), xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w;
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  [100,1000,10000].forEach(fr=>{ if(fr>fmax)return; const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h-11);g.stroke(); g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  if(!playing) return;
  an.getFloatFrequencyData(buf); const bins=an.frequencyBinCount;
  const yOf=v=>clamp(h-((v+100)/100)*h,0,h);
  g.fillStyle='rgba(255,183,77,0.16)'; g.beginPath(); g.moveTo(xOf(fmin),h); let started=false;
  for(let i=1;i<bins;i++){ const fr=i*fs/an.fftSize; if(fr<fmin||fr>fmax)continue; const x=xOf(fr),y=yOf(buf[i]); g.lineTo(x,y); started=true; }
  if(started){ g.lineTo(xOf(fmax),h); g.closePath(); g.fill(); }
  g.strokeStyle='#ffb74d'; g.lineWidth=1.3; g.beginPath(); started=false;
  for(let i=1;i<bins;i++){ const fr=i*fs/an.fftSize; if(fr<fmin||fr>fmax)continue; const x=xOf(fr),y=yOf(buf[i]); started?g.lineTo(x,y):(g.moveTo(x,y),started=true); }
  g.stroke();
}

// ============================================================ modulation: live comb / phaser response with sweeping notches
function drawMod(cv,mode,p){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx.sampleRate, fmin=20, fmax=fmax2(fs), xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w;
  const dbTop=6, dbBot=-30, yOf=db=>clamp((dbTop-db)/(dbTop-dbBot)*h,0,h);
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  [0,-6,-12,-18,-24].forEach(db=>{ const y=yOf(db); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); g.fillText(db+' dB',3,y-1); });
  [100,1000,10000].forEach(fr=>{ if(fr>fmax)return; const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  const wet=p.mix, dryg=1-p.mix, flanger=mode!=='phaser';   // flanger + chorus both draw as a comb
  const magdb=fr=>{ let Hr,Hi;
    if(flanger){ const D=p.fBase+p.lfo*p.depth*p.fMod, wt=2*Math.PI*fr*D, c=Math.cos(wt), s=Math.sin(wt);
      const dr=1-p.fb*c, di=p.fb*s, dd=dr*dr+di*di;                  // wet = e^{-jωD}/(1 - fb·e^{-jωD})
      const hr=(c*dr+(-s)*di)/dd, hi=((-s)*dr-c*di)/dd; Hr=dryg+wet*hr; Hi=wet*hi;
    } else { const f0=p.pBase+p.lfo*p.depth*p.pMod, r=fr/f0, phi=-2*Math.atan2(r/0.7,1-r*r), Phi=p.stages*phi;
      Hr=dryg+wet*Math.cos(Phi); Hi=wet*Math.sin(Phi);              // allpass mag = 1, notches where Φ ≈ π
    }
    return 20*log10(Math.sqrt(Hr*Hr+Hi*Hi)+1e-6);
  };
  // one response line, no fill. each column is a mean magnitude (stable -> no aliasing/flicker), and as
  // the teeth stop resolving (< a few px/period) they fade into the comb's flat average instead of
  // bunching up. the line also tapers thinner toward HF.
  const color=flanger?'#4fc3f7':'#b388ff';
  const ys=new Float32Array(w+1);
  if(flanger){
    const D=p.fBase+p.lfo*p.depth*p.fMod, lnr=Math.log(fmax/fmin);
    const combLin=th=>{ const c=Math.cos(th), s=Math.sin(th), dr=1-p.fb*c, di=p.fb*s, dd=dr*dr+di*di;
      const hr=(c*dr-s*di)/dd, hi=(-s*dr-c*di)/dd, Hr=dryg+wet*hr, Hi=wet*hi; return Math.sqrt(Hr*Hr+Hi*Hi); };
    let gSum=0; for(let s=0;s<256;s++) gSum+=combLin(6.2831853*s/256); const gMean=gSum/256;   // flat average over a full period
    for(let x=0;x<=w;x++){ const fr=fmin*Math.pow(fmax/fmin,x/w), fr1=fmin*Math.pow(fmax/fmin,Math.min(1,(x+1)/w));
      let sum=0; for(let s=0;s<8;s++) sum+=combLin(2*Math.PI*fr*Math.pow(fr1/fr,s/7)*D); const pm=sum/8;
      const a=clamp((w/(D*fr*lnr)-1)/3,0,1);   // px-per-period -> 0 (unresolved: use flat avg) .. 1 (resolved: trace teeth)
      ys[x]=yOf(20*log10(a*pm+(1-a)*gMean+1e-9)); }
  } else {
    for(let x=0;x<=w;x++){ const fr0=fmin*Math.pow(fmax/fmin,x/w), fr1=fmin*Math.pow(fmax/fmin,Math.min(1,(x+1)/w));
      let sum=0; for(let s=0;s<8;s++) sum+=Math.pow(10, magdb(fr0*Math.pow(fr1/fr0,s/7))/20); ys[x]=yOf(20*log10(sum/8+1e-9)); }
  }
  g.strokeStyle=color; g.lineCap='round'; g.lineJoin='round';
  for(let x=1;x<=w;x++){ g.lineWidth=2.0-1.55*(x/w);   // ~2 px at low freq tapering to ~0.45 px at HF
    g.beginPath(); g.moveTo(x-1,ys[x-1]); g.lineTo(x,ys[x]); g.stroke(); }
}

// ============================================================ RTA: live log-frequency spectrum + decaying peak-hold + cursor
function drawRTA(cv,an,buf,peaks,peakHold,holdOn,cursorX,live,dt,tilt){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx.sampleRate, fmin=20, fmax=fmax2(fs), floor=an.minDecibels, ceil=an.maxDecibels;
  const xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w, yOf=db=>clamp(h-(db-floor)/(ceil-floor)*h,0,h);
  // grid: dB rows (every 12 dB) + frequency marks
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let db=Math.ceil(ceil/12)*12; db>=floor; db-=12){ const y=yOf(db); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); g.fillText(db+' dB',3,y-1); }
  [50,100,200,500,1000,2000,5000,10000].forEach(fr=>{ if(fr>fmax)return; const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h-11);g.stroke(); g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  if(!ctx||!live){ g.fillStyle='#5b6675'; g.font='11px system-ui'; g.fillText('— play to analyze —', w/2-46, h/2); return; }
  an.getFloatFrequencyData(buf); const bins=an.frequencyBinCount;
  const REF=1000, tdb=(db,fr)=> db + (tilt||0)*Math.log2(fr/REF);   // display slope: +tilt dB per octave above 1 kHz
  const trace=fn=>{ let started=false; for(let i=1;i<bins;i++){ const fr=i*fs/an.fftSize; if(fr<fmin||fr>fmax)continue;
    const y=fn(i); if(y==null)continue; const x=xOf(fr); started?g.lineTo(x,y):(g.moveTo(x,y),started=true); } return started; };
  // filled spectrum — anchor the polygon to the baseline (first/last bin x) so its bottom edge
  // stays on h; tracing's own moveTo starts a fresh subpath, which would lift the closing edge.
  g.fillStyle='rgba(79,195,247,0.12)'; g.beginPath(); let fx0=null,fx1=0;
  for(let i=1;i<bins;i++){ const fr=i*fs/an.fftSize; if(fr<fmin||fr>fmax)continue; const x=xOf(fr),y=yOf(tdb(buf[i],fr));
    fx0==null?(fx0=x, g.moveTo(x,h), g.lineTo(x,y)):g.lineTo(x,y); fx1=x; }
  if(fx0!=null){ g.lineTo(fx1,h); g.closePath(); g.fill(); }
  // spectrum line
  g.strokeStyle='#4fc3f7'; g.lineWidth=1.4; g.beginPath(); trace(i=>yOf(tdb(buf[i],i*fs/an.fftSize))); g.stroke();
  // peak-hold (decaying maxima)
  if(holdOn){ const HOLD=1.5, FALL=12;   // hold a peak 1.5 s, then let it fall 12 dB/s (frame-rate independent via dt)
    for(let i=0;i<bins;i++){
      if(buf[i]>=peaks[i]){ peaks[i]=buf[i]; peakHold[i]=HOLD; }                       // new peak: latch and arm the hold timer
      else if((peakHold[i]-=dt)<=0){ peakHold[i]=0; peaks[i]=Math.max(floor, peaks[i]-FALL*dt); }   // hold elapsed: decay, resting at the floor (not below)
    }
    // draw every bin (yOf clamps a peak at/under the floor to the bottom) so the line falls all the way
    // down instead of going null mid-band — null points would bridge across, leaving the trace elevated
    g.strokeStyle='rgba(255,202,40,.9)'; g.lineWidth=1; g.beginPath(); trace(i=> yOf(tdb(peaks[i],i*fs/an.fftSize))); g.stroke(); }
  // cursor: vertical line + dot + freq/level readout
  if(cursorX!=null){ const fr=fmin*Math.pow(fmax/fmin,clamp(cursorX/w,0,1)), bin=clamp(Math.round(fr*an.fftSize/fs),0,bins-1), db=buf[bin];
    const xx=Math.round(cursorX)+0.5; g.strokeStyle='rgba(255,255,255,.55)'; g.lineWidth=1; g.beginPath(); g.moveTo(xx,0); g.lineTo(xx,h); g.stroke();
    g.fillStyle='#fff'; g.beginPath(); g.arc(xOf(fr),yOf(tdb(db,fr)),3,0,7); g.fill();
    const t=(fr>=1000?(fr/1000).toFixed(2)+' kHz':Math.round(fr)+' Hz')+'  ·  '+(isFinite(db)?db.toFixed(1):'-∞')+' dB';
    g.font='bold 11px system-ui'; const tw=g.measureText(t).width, tx=clamp(cursorX+6,2,w-tw-6);
    g.fillStyle='rgba(0,0,0,.72)'; g.fillRect(tx-4,4,tw+8,15); g.fillStyle='#fff'; g.fillText(t,tx,15); }
}
