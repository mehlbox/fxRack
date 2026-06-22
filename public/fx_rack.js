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

// ============================================================ effect factories
// each returns {type,title,input,output,controls,[mount(el)],[frame()]}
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

function makeEQ(){
  const input=ctx.createGain(), output=ctx.createGain();
  const mkB=t=>{ const n=ctx.createBiquadFilter(); n.type=t; return n; };
  const n0=mkB('lowshelf'), n1=mkB('peaking'), n2=mkB('peaking'), n3=mkB('peaking'), n4=mkB('highshelf');
  input.connect(n0); n0.connect(n1); n1.connect(n2); n2.connect(n3); n3.connect(n4); n4.connect(output);
  const rta=ctx.createAnalyser(); rta.fftSize=4096; rta.smoothingTimeConstant=.82; n4.connect(rta); // post-EQ tap (off last filter, so rebuild() doesn't sever it)

  const LABEL={shelf:'Shelf', bell:'Bell', hp:'HPF', lp:'LPF'};
  const isPass=m=> m==='hp'||m==='lp';
  // push a band's stored values into its biquad. disabled: pass filters open up, others go to 0 dB.
  const applyBand=b=>{ const n=b.node;
    if(isPass(b.mode)){ n.type=b.mode==='hp'?'highpass':'lowpass'; n.frequency.value=b.enabled?b.freq:(b.mode==='hp'?10:22050); n.Q.value=b.q; }
    else { n.type=b.mode==='shelf'?b.shelfType:'peaking'; n.frequency.value=b.freq; n.Q.value=b.q; n.gain.value=b.enabled?b.gain:0; }
  };
  const setEnabled=(b,on)=>{ b.enabled=on; applyBand(b); };
  const cycleMode=b=>{ b.mode=b.modes[(b.modes.indexOf(b.mode)+1)%b.modes.length]; applyBand(b); };
  // shelf: no Q · hp/lp: no gain · bell: both — dim+disable the N/A control (kept visible), like the modulator
  const dimCtrl=(c,na)=>{ if(c._wrap){ c._wrap.style.opacity=na?0.4:1; if(c._input)c._input.disabled=na; } };
  const updateVis=b=>{ dimCtrl(b.gc, isPass(b.mode)); dimCtrl(b.qc, b.mode==='shelf'); };

  const mkBand=(name,color,node,shelfType,modes,fr,frMin,frMax,frStep)=>{
    const b={name,color,node,enabled:true,shelfType,modes,mode:modes[0],freq:fr,gain:0,q:1};
    b.fc=ctrl('Freq',frMin,frMax,frStep,fr, f.hz, v=>{b.freq=v; applyBand(b);});
    b.gc=ctrl('Gain',-18,18,.5,0, f.db, v=>{b.gain=v; applyBand(b);});
    b.qc=ctrl('Q',.3,8,.05,1, f.q, v=>{b.q=v; applyBand(b);});
    b.controls=[b.fc,b.gc,b.qc];
    return b;
  };
  const bands=[
    mkBand('Low','#ef5350', n0,'lowshelf',['shelf','bell','hp'], 100,20,500,1),
    mkBand('Low mid','#ffb74d', n1,null,['bell'], 350,60,2000,1),
    mkBand('Mid','#66bb6a', n2,null,['bell'], 1000,200,5000,1),
    mkBand('High mid','#4fc3f7', n3,null,['bell'], 3500,1000,12000,5),
    mkBand('High','#b388ff', n4,'highshelf',['shelf','bell','lp'], 9000,2000,20000,10),
  ];

  // each preset = 5 band specs [mode, freq, gain, Q, on]  (order: Low, Low mid, Mid, High mid, High)
  const PRESETS=[
    {name:'Flat',      b:[['shelf',100,0,1,1],['bell',350,0,1,1],['bell',1000,0,1,1],['bell',3500,0,1,1],['shelf',9000,0,1,1]]},
    {name:'Vocal',     b:[['hp',90,0,0.7,1],['bell',300,-3,1.2,1],['bell',1500,1.5,1,1],['bell',4500,3,1.5,1],['shelf',10000,3,1,1]]},
    {name:'Bass boost',b:[['shelf',90,5,1,1],['bell',220,2,1,1],['bell',1000,0,1,1],['bell',3500,0,1,1],['shelf',9000,0,1,1]]},
    {name:'Air',       b:[['shelf',100,0,1,1],['bell',350,0,1,1],['bell',1000,0,1,1],['bell',5000,2,1.2,1],['shelf',12000,5,1,1]]},
    {name:'Loudness',  b:[['shelf',90,4,1,1],['bell',300,0,1,1],['bell',900,-3,1,1],['bell',4000,0,1,1],['shelf',10000,4,1,1]]},
    {name:'Telephone', b:[['hp',400,0,0.7,1],['bell',800,2,1,1],['bell',1800,3,1.2,1],['bell',3000,0,1,1],['lp',3000,0,0.7,1]]},
  ];
  const applyPreset=p=>{
    bands.forEach((b,i)=>{ const s=p.b[i];
      b.mode=s[0]; b.enabled=!!s[4];
      b.freq=s[1]; b.fc.value=s[1];
      b.gain=s[2]; b.gc.value=s[2];
      b.q=s[3];    b.qc.value=s[3];
      applyBand(b);
    });
    renderChain();                 // rebuild card so band buttons / sliders / visibility match
    if(!playing) drawAll();
  };

  const outTrim=ctrl('Output',-12,12,.5,0, f.db, v=>output.gain.value=Math.pow(10,v/20));   // overall trim to offset boosts
  let cv=null;
  const fx={type:'eq', title:'Parametric EQ', input, output, bands, rta, rtaOn:true,
    controls: [...bands.flatMap(b=>b.controls), outTrim],    // flattened, for init
    buildBody(el){
      const pbar=document.createElement('div'); pbar.className='eqbar'; pbar.style.flexWrap='wrap';
      const plbl=document.createElement('span'); plbl.className='lbl'; plbl.textContent='Presets'; pbar.appendChild(plbl);
      PRESETS.forEach(p=>{ const b=document.createElement('button'); b.className='bandbtn'; b.textContent=p.name; b.onclick=()=>applyPreset(p); pbar.appendChild(b); });
      el.appendChild(pbar);

      const bar=document.createElement('div'); bar.className='eqbar';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent='Frequency response · drag dots';
      const sp=document.createElement('span'); sp.style.flex='1';
      const btn=document.createElement('button'); btn.className='icon'+(fx.rtaOn?' on':''); btn.textContent='RTA';
      btn.title='Real-time analyzer background (on/off)';
      btn.onclick=()=>{ fx.rtaOn=!fx.rtaOn; btn.classList.toggle('on',fx.rtaOn); if(!playing)drawAll(); };
      bar.append(lbl,sp,btn); el.appendChild(bar);
      cv=document.createElement('canvas'); cv.width=600; cv.height=COARSE?210:160; cv.style.cursor='crosshair';
      cv.style.touchAction='none';        // let pointer drags work instead of the page scrolling/zooming
      el.appendChild(cv);

      // ---- draggable band handles -------------------------------------------------
      const toCv=e=>{ const r=cv.getBoundingClientRect(); return [ (e.clientX-r.left)*(cv.width/r.width), (e.clientY-r.top)*(cv.height/r.height) ]; };
      const axis=()=>{ const fs=ctx.sampleRate,fmin=20,fmax=fmax2(fs),w=cv.width,h=cv.height; return {
        xOf:fr=>log10(fr/fmin)/log10(fmax/fmin)*w, dbY:db=>h/2-(db/18)*(h/2-6),
        freqOfX:x=>fmin*Math.pow(fmax/fmin,clamp(x/w,0,1)), dbOfY:y=>clamp((h/2-y)/(h/2-6)*18,-18,18) }; };
      const pick=(mx,my,tol=18)=>{ const a=axis(); let best=null,bd=tol*tol; bands.forEach(b=>{ if(!b.enabled)return;
        const x=a.xOf(b.freq), y=isPass(b.mode)?a.dbY(0):a.dbY(b.gain); const d=(x-mx)**2+(y-my)**2; if(d<bd){bd=d;best=b;} }); return best; };
      let drag=null;
      cv.addEventListener('pointerdown',e=>{ const [mx,my]=toCv(e);
        // finger-sized grab radius on touch/pen (~44px), precise on mouse
        const r=cv.getBoundingClientRect(), tol=e.pointerType==='mouse'?18:22*(cv.width/r.width);
        const b=pick(mx,my,tol); if(b){ drag=b; cv.setPointerCapture(e.pointerId); e.preventDefault(); } });
      cv.addEventListener('pointermove',e=>{ const [mx,my]=toCv(e);
        if(!drag){ cv.style.cursor=pick(mx,my)?'grab':'crosshair'; return; }
        const a=axis(); setCtrl(drag.fc, clamp(Math.round(a.freqOfX(mx)), drag.fc.min, drag.fc.max));
        if(!isPass(drag.mode)) setCtrl(drag.gc, Math.round(a.dbOfY(my)*2)/2);
        cv.style.cursor='grabbing'; drawEQ(cv,bands,fx); });
      const end=()=>{ drag=null; };
      cv.addEventListener('pointerup',end); cv.addEventListener('pointercancel',end);
      cv.addEventListener('wheel',e=>{ const [mx,my]=toCv(e); const b=pick(mx,my); if(!b)return; e.preventDefault();
        setCtrl(b.qc, clamp(Math.round(b.q*(e.deltaY<0?1.12:1/1.12)*100)/100, b.qc.min, b.qc.max)); drawEQ(cv,bands,fx); }, {passive:false});

      // ---- per-band columns -------------------------------------------------------
      const cols=document.createElement('div'); cols.className='eqcols';
      bands.forEach(b=>{
        const col=document.createElement('div'); col.className='eqcol'+(b.enabled?'':' off');
        const hd=document.createElement('div'); hd.className='eqcolh';
        const nm=document.createElement('span'); nm.className='bn'; nm.textContent=b.name; nm.style.color=b.color; hd.append(nm);
        const gap=document.createElement('span'); gap.style.flex='1'; hd.append(gap);
        if(b.modes.length>1){
          const mode=document.createElement('button'); mode.className='bandbtn'; mode.textContent=LABEL[b.mode]; mode.title='Shape: Shelf / Bell / cut filter';
          mode.onclick=()=>{ cycleMode(b); mode.textContent=LABEL[b.mode]; updateVis(b); if(!playing)drawAll(); };
          hd.append(mode);
        }
        const pw=document.createElement('button'); pw.className='bandbtn'+(b.enabled?' on':''); pw.innerHTML=ICON.power; pw.title='Band on/off';
        pw.onclick=()=>{ setEnabled(b,!b.enabled); pw.classList.toggle('on',b.enabled); col.classList.toggle('off',!b.enabled); if(!playing)drawAll(); };
        hd.append(pw);
        col.appendChild(hd);
        b.controls.forEach(c=>col.appendChild(buildControl(c)));
        updateVis(b);
        cols.appendChild(col);
      });
      el.appendChild(cols);
      const orow=document.createElement('div'); orow.className='grid'; orow.style.marginTop='10px';
      orow.appendChild(buildControl(outTrim)); el.appendChild(orow);
    },
    frame(){ if(cv) drawEQ(cv,bands,fx); }
  };
  return fx;
}

// The native DynamicsCompressor bakes in a fixed automatic makeup gain (not exposed by the API), so its
// output is louder than a pure-attenuation compressor. Measure it: a steady tone safely below the knee gets
// no compression, so the node's output/input ratio there is exactly that makeup. Returns the linear gain (>=1).
function measureCompMakeup(thr,ratio,knee){
  const sr=ctx.sampleRate, len=Math.max(1024,Math.ceil(sr*0.2)), off=new OfflineAudioContext(1,len,sr);
  const amp=Math.pow(10,(thr-knee/2-18)/20);                 // 18 dB below the knee -> uncompressed -> only makeup remains
  const osc=off.createOscillator(); osc.frequency.value=1000;
  const g=off.createGain(); g.gain.value=amp;
  const c=off.createDynamicsCompressor();
  c.threshold.value=thr; c.ratio.value=ratio; c.knee.value=knee; c.attack.value=.001; c.release.value=.05;
  osc.connect(g); g.connect(c); c.connect(off.destination); osc.start();
  return off.startRendering().then(b=>{
    const d=b.getChannelData(0); let s=0,n=0;
    for(let i=d.length>>1;i<d.length;i++){ s+=d[i]*d[i]; n++; }
    return clamp(Math.sqrt(s/n)/(amp/Math.SQRT2), 1, 16);    // out RMS / in RMS = automatic makeup
  });
}

function makeComp(){
  const input=ctx.createGain(), output=ctx.createGain();
  const comp=ctx.createDynamicsCompressor(), makeup=ctx.createGain();
  const autoComp=ctx.createGain();                                  // cancels the node's built-in automatic makeup
  const inTap=ctx.createAnalyser(); inTap.fftSize=1024;
  input.connect(inTap); input.connect(comp); comp.connect(autoComp); autoComp.connect(makeup); makeup.connect(output);
  let cv=null, tcv=null, bar=null, dbEl=null, inDb=-120, lastT=0;   // inDb = ballistic operating-point level (attack/release smoothed)
  // hold: the native DynamicsCompressor has no hold param, so we emulate one without a worklet —
  // while the level sits below threshold we pin release to the node's max (1 s) so its own gain
  // reduction barely decays ("held"), then hand back the user's release once the hold window ends.
  let relSec=.120, holdSec=0, holdUntil=0;
  // cancel the node's automatic makeup so Makeup=0 is unity (pure attenuation, matching the graph & pro gear);
  // re-measure when threshold/ratio/knee change (debounced — the makeup depends only on those three).
  let calibT=null;
  const calibrate=()=>measureCompMakeup(comp.threshold.value,comp.ratio.value,comp.knee.value)
    .then(am=>autoComp.gain.setTargetAtTime(1/am, ctx.currentTime, .02)).catch(()=>{});
  const scheduleCalib=()=>{ if(calibT)clearTimeout(calibT); calibT=setTimeout(calibrate,60); };
  const fx={type:'comp', title:'Compressor', input, output, comp,
    controls:[
      ctrl('Threshold',-60,0,.5,-10, f.db, v=>{comp.threshold.value=v; scheduleCalib();}),
      ctrl('Ratio',1,20,.1,4, f.x, v=>{comp.ratio.value=v; scheduleCalib();}),
      ctrl('Knee',0,40,.5,6, v=>v.toFixed(0)+' dB', v=>{comp.knee.value=v; scheduleCalib();}),
      ctrl('Attack',0,200,1,5, f.ms, v=>comp.attack.value=v/1000),
      ctrl('Hold',0,300,1,0, f.ms, v=>holdSec=v/1000),                 // holds the reduction after the level drops below threshold
      ctrl('Release',10,1000,1,120, f.ms, v=>{ relSec=v/1000; comp.release.value=relSec; }),
      ctrl('Makeup',0,24,.5,0, f.db, v=>makeup.gain.value=Math.pow(10,v/20)),
    ],
    buildBody(el){
      const row=document.createElement('div'); row.className='fxrow';
      const left=document.createElement('div'); left.className='left';
      cv=document.createElement('canvas'); cv.width=260; cv.height=260; cv.style.maxWidth='260px'; left.appendChild(cv);
      const w=document.createElement('div'); w.className='metrow'; w.style.marginTop='8px';
      w.innerHTML='<span style="width:auto">gain&nbsp;reduction</span><div class="meterbar gr" style="flex:1"><div></div></div><span class="db"></span>';
      left.appendChild(w); bar=w.querySelector('.meterbar>div'); dbEl=w.querySelector('.db');
      const right=document.createElement('div'); right.className='right';
      const grid=document.createElement('div'); grid.className='grid';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c)));
      right.appendChild(grid);
      row.append(left,right); el.appendChild(row);
      const tl=document.createElement('div'); tl.className='sub'; tl.style.margin='14px 0 6px';
      tl.textContent='Time domain · modeled step response · shaded = gain reduction (responds live to attack · hold · release)';
      el.appendChild(tl);
      tcv=document.createElement('canvas'); tcv.width=600; tcv.height=130; el.appendChild(tcv);
    },
    frame(){
      inTap.getFloatTimeDomainData(compBuf); let p=0; for(let i=0;i<compBuf.length;i++){const a=Math.abs(compBuf[i]); if(a>p)p=a;}
      const target = playing ? 20*log10(p+1e-9) : -120;
      const now=ctx.currentTime, dt=clamp(now-lastT,0,0.1); lastT=now;
      // hold: re-arm the window every frame the level is above threshold; while it stays armed pin
      // release to the node max so the native reduction is held, then restore the user's release.
      if(playing && target>comp.threshold.value) holdUntil = now + holdSec;
      const wantRel = now<holdUntil ? 1 : relSec;
      if(comp.release.value!==wantRel) comp.release.value=wantRel;
      // Move the operating point with the compressor's own ballistics instead of the raw amplitude:
      // a one-pole follower using attack when the level rises and the *current* release when it
      // falls — so a high release (or an active hold) makes the dot glide back slowly.
      const tau = target>inDb ? comp.attack.value : comp.release.value;
      inDb += (target-inDb) * (tau>0 ? 1-Math.exp(-dt/tau) : 1);
      const gr=-comp.reduction;
      if(bar){ bar.style.width=clamp(gr/24*100,0,100)+'%'; dbEl.textContent=gr<0.1?'0 dB':'-'+gr.toFixed(1)+' dB'; }
      if(cv) drawComp(cv,comp,makeup,inDb);
      if(tcv) drawCompTime(tcv,comp,makeup,relSec,holdSec);
    }
  };
  return fx;
}

function makeDeess(){
  // band-selective de-esser (all native nodes, no worklet -> no clicks):
  //   a peaking filter on the sibilance band whose cut is driven *down* by a side-chain
  //   envelope of that same band — so ONLY the sibilance ducks (not the whole signal), and
  //   the notch you hear is exactly the notch the graph draws (it renders this very filter).
  const input=ctx.createGain(), output=ctx.createGain();
  const peak=ctx.createBiquadFilter(); peak.type='peaking'; peak.Q.value=1.6; peak.gain.value=0;
  input.connect(peak); peak.connect(output);                  // main path: the dynamic notch

  // ---- side-chain detector on the sibilance band -> drives peak.gain ----
  const bp=ctx.createBiquadFilter(); bp.type='bandpass'; bp.Q.value=1.2;
  const rect=ctx.createWaveShaper(); rect.oversample='none';
  const NR=2048, rc=new Float32Array(NR); for(let i=0;i<NR;i++) rc[i]=Math.abs(i/(NR-1)*2-1); rect.curve=rc;  // |x|
  const det=ctx.createGain(); det.gain.value=2;               // rough mean->peak calibration
  const env=ctx.createBiquadFilter(); env.type='lowpass'; env.Q.value=0.6; env.frequency.value=20;  // ~8 ms envelope
  input.connect(bp); bp.connect(rect); rect.connect(det); det.connect(env);

  // ---- transfer: band envelope (dB) -> peaking cut (dB, <=0) ----
  let thDb=-34, ratio=6, maxCut=24;
  const shaper=ctx.createWaveShaper(); shaper.oversample='none';
  const NS=2048, sc=new Float32Array(NS);
  const buildCurve=()=>{ for(let i=0;i<NS;i++){
      const amp=Math.abs(i/(NS-1)*2-1), dB=20*log10(Math.max(1e-6,amp)), x=dB-thDb;
      sc[i]= x>0 ? -clamp((1-1/ratio)*x, 0, maxCut) : 0;       // above threshold: cut grows with the excess
    } shaper.curve=sc; };
  buildCurve();
  env.connect(shaper); shaper.connect(peak.gain);             // modulate the peaking gain (0 dB at rest)
  const cutTap=ctx.createAnalyser(); cutTap.fftSize=256; shaper.connect(cutTap);   // live cut, for meter + graph
  const cutBuf=new Float32Array(cutTap.fftSize);
  const viz=ctx.createBiquadFilter(); viz.type='peaking'; viz.Q.value=1.6;   // off-graph twin of peak, drawn by drawDeess

  const setFreq=v=>{ peak.frequency.value=v; bp.frequency.value=v; };
  const setReact=ms=>{ env.frequency.value=clamp(1000/(2*Math.PI*ms),1,500); };   // detector smoothing; 1 Hz floor, like the gate/expander
  let cv=null, bar=null, dbEl=null;
  const fx={type:'deess', title:'De-esser', input, output,
    controls:[
      ctrl('Frequency',2000,12000,10,6500, f.hz, setFreq),
      ctrl('Threshold',-60,0,.5,thDb, f.db, v=>{thDb=v; buildCurve();}),
      ctrl('Ratio',1,20,.1,ratio, f.x, v=>{ratio=v; buildCurve();}),
      ctrl('Range',3,30,1,24, v=>v+' dB', v=>{maxCut=v; buildCurve();}),  // max attenuation depth (was a hardcoded 24 dB)
      ctrl('Attack/Release',2,160,1,8, f.ms, setReact),  // symmetric detector — same time for ducking + recovery (bound)
    ],
    buildBody(el){
      const lbl=document.createElement('div'); lbl.className='sub'; lbl.style.margin='0 0 6px';
      lbl.textContent='Sibilance band · notch deepens as it ducks'; el.appendChild(lbl);
      cv=document.createElement('canvas'); cv.width=600; cv.height=130; el.appendChild(cv);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); el.appendChild(grid);
      const w=document.createElement('div'); w.className='metrow'; w.style.marginTop='10px';
      w.innerHTML='<span style="width:auto">sibilance&nbsp;reduction</span><div class="meterbar gr" style="flex:1"><div></div></div><span class="db"></span>';
      el.appendChild(w); bar=w.querySelector('.meterbar>div'); dbEl=w.querySelector('.db');
    },
    frame(){
      cutTap.getFloatTimeDomainData(cutBuf); let s=0; for(let i=0;i<cutBuf.length;i++)s+=cutBuf[i];
      const gr = playing ? clamp(-s/cutBuf.length,0,maxCut) : 0;   // current cut depth (dB), read off the side-chain
      if(bar){ bar.style.width=clamp(gr/24*100,0,100)+'%'; dbEl.textContent=gr<0.1?'0 dB':'-'+gr.toFixed(1)+' dB'; }
      if(cv) drawDeess(cv, viz, peak.frequency.value, gr, maxCut);
    }
  };
  return fx;
}

function makeDelay(){
  const input=ctx.createGain(), output=ctx.createGain();
  const dl=ctx.createDelay(2.0);
  const fbGain=ctx.createGain(); fbGain.gain.value=0;                 // regeneration (repeats)
  const tone=ctx.createBiquadFilter(); tone.type='lowpass'; tone.frequency.value=12000; tone.Q.value=0.7;  // damps each repeat
  const wet=ctx.createGain(), dry=ctx.createGain();
  input.connect(dl); dl.connect(wet); wet.connect(output);   // delayed tap
  dl.connect(tone); tone.connect(fbGain); fbGain.connect(dl); // feedback loop, damped by the tone filter
  input.connect(dry); dry.connect(output);                   // dry path
  const setMix=v=>{ wet.gain.value=v/100; dry.gain.value=1-v/100; };
  const C=343; // speed of sound (m/s) for ms↔meter conversion
  let unit='ms', cv=null, bpmOut=null;
  const timeCtrl=ctrl('Time',5,2000,1,320, v=> unit==='ms'? f.ms(v) : (v/1000*C).toFixed(2)+' m', v=>dl.delayTime.value=v/1000);
  const fx={type:'delay', title:'Delay', input, output,
    controls:[
      timeCtrl,
      ctrl('Feedback',0,95,1,35, f.pct, v=>fbGain.gain.value=v/100),
      ctrl('High cut',500,18000,10,12000, f.hz, v=>tone.frequency.value=v),
      ctrl('Mix',0,100,1,30, f.pct, setMix),
    ],
    buildBody(el){
      // tempo: tap to set the delay time; the resulting BPM (of a 1/4 note) is shown read-only
      const sbar=document.createElement('div'); sbar.className='eqbar'; sbar.style.flexWrap='wrap';
      const slbl=document.createElement('span'); slbl.className='lbl'; slbl.textContent='Sync'; sbar.appendChild(slbl);
      let taps=[];
      const tapBtn=document.createElement('button'); tapBtn.className='bandbtn'; tapBtn.textContent='Tap tempo'; tapBtn.title='Tap 2+ times in time to set the delay tempo';
      tapBtn.style.padding='7px 15px'; tapBtn.style.fontSize='12px'; tapBtn.style.fontWeight='600';
      tapBtn.onclick=()=>{ const t=performance.now();
        if(taps.length && t-taps[taps.length-1]>2500) taps=[];      // long gap -> start a fresh count
        taps.push(t); if(taps.length>6) taps.shift();               // average the most recent taps
        if(taps.length>=2){ let sum=0; for(let i=1;i<taps.length;i++) sum+=taps[i]-taps[i-1];
          const ms=sum/(taps.length-1), cbpm=clamp(Math.round(60000/ms),40,240);   // clamp tempo to a sane range
          setCtrl(timeCtrl, Math.round(clamp(60000/cbpm, timeCtrl.min, timeCtrl.max))); if(!playing)drawAll(); } };
      sbar.appendChild(tapBtn);
      bpmOut=document.createElement('span'); bpmOut.className='lbl'; bpmOut.style.textTransform='none'; bpmOut.style.letterSpacing='0'; bpmOut.style.marginLeft='6px'; bpmOut.style.fontSize='13px'; bpmOut.style.fontWeight='600';
      bpmOut.textContent=Math.round(60/dl.delayTime.value)+' BPM'; sbar.appendChild(bpmOut);
      el.appendChild(sbar);
      cv=document.createElement('canvas'); cv.width=600; cv.height=120; cv.style.marginTop='8px'; el.appendChild(cv);
      const grid=document.createElement('div'); grid.className='grid';
      fx.controls.forEach(c=>{
        const cel=buildControl(c);
        if(c===timeCtrl){
          const ub=document.createElement('button'); ub.className='unitbtn'; ub.textContent=unit; ub.title='Toggle ms / meters (distance sound travels)';
          ub.onclick=()=>{ unit = unit==='ms'?'m':'ms'; ub.textContent=unit; cel.querySelector('.val').textContent=c.fmt(c.value); };
          cel.querySelector('.top').insertBefore(ub, cel.querySelector('.val'));
        }
        grid.appendChild(cel);
      });
      el.appendChild(grid);
    },
    frame(){ if(bpmOut) bpmOut.textContent=Math.round(60/dl.delayTime.value)+' BPM';
      if(cv) drawDelay(cv, dl.delayTime.value, fbGain.gain.value, wet.gain.value, tone.frequency.value); }
  };
  return fx;
}

function makeReverb(){
  const input=ctx.createGain(), output=ctx.createGain();
  const convA=ctx.createConvolver(), convB=ctx.createConvolver(), wet=ctx.createGain(), dry=ctx.createGain(), pre=ctx.createDelay(.5);
  const gA=ctx.createGain(), gB=ctx.createGain(); gA.gain.value=1; gB.gain.value=0; let active='A';   // two IRs crossfaded so changes don't reset the tail
  // wet tone: low cut (HPF) + high cut (LPF) shape the tail before the width stage
  const loCut=ctx.createBiquadFilter(); loCut.type='highpass'; loCut.frequency.value=20; loCut.Q.value=0.7;
  const hiCut=ctx.createBiquadFilter(); hiCut.type='lowpass';  hiCut.frequency.value=20000; hiCut.Q.value=0.7;
  // stereo width on the wet (mid/side), like the imager
  const wsplit=ctx.createChannelSplitter(2), wmerge=ctx.createChannelMerger(2);
  const wmid=ctx.createGain(); wmid.gain.value=0.5;
  const wsideInv=ctx.createGain(); wsideInv.gain.value=-1;
  const wside=ctx.createGain(); wside.gain.value=0.5;
  const wsideW=ctx.createGain(); wsideW.gain.value=1;          // width scale
  const wLsum=ctx.createGain(), wRsum=ctx.createGain(), wswInv=ctx.createGain(); wswInv.gain.value=-1;
  input.connect(pre); pre.connect(convA); pre.connect(convB); convA.connect(gA); convB.connect(gB); gA.connect(loCut); gB.connect(loCut); loCut.connect(hiCut); hiCut.connect(wsplit);
  wsplit.connect(wmid,0); wsplit.connect(wmid,1);
  wsplit.connect(wside,0); wsplit.connect(wsideInv,1); wsideInv.connect(wside);
  wside.connect(wsideW);
  wmid.connect(wLsum); wsideW.connect(wLsum);                  // L' = M + wS
  wmid.connect(wRsum); wsideW.connect(wswInv); wswInv.connect(wRsum);  // R' = M - wS
  wLsum.connect(wmerge,0,0); wRsum.connect(wmerge,0,1);
  wmerge.connect(wet); wet.connect(output);
  input.connect(dry); dry.connect(output);
  const BUILDMAX=0.12; // s — onset build-up time at Build-up = 100%
  const buildTime=b=>(b/100)*BUILDMAX;
  // diffusion = reflection density via velvet noise: high % packs many reflections per second
  // (smooth wash), low % spaces them out so you hear discrete, grainy early echoes.
  const genIR=(secs,decay,buildP,diffP,damp)=>{
    const rate=ctx.sampleRate, len=Math.max(1,Math.floor(secs*rate)), build=Math.max(1,Math.floor(buildTime(buildP)*rate));
    const buf=ctx.createBuffer(2,len,rate), dAmt=damp/100;
    const Tmax=Math.max(2,Math.round(rate*0.012));                          // sparsest grid ≈ 12 ms between reflections
    const Td=Math.max(1,Math.round(Math.pow(Tmax,1-diffP/100))), amp=Math.sqrt(Td);  // grid spacing: 1 (dense) .. Tmax (sparse)
    for(let ch=0;ch<2;ch++){ const d=buf.getChannelData(ch); let lp=0;
      for(let cell=0; cell*Td<len; cell++){ const pos=cell*Td + (Td>1?Math.floor(Math.random()*Td):0); if(pos<len) d[pos]=(Math.random()<0.5?-1:1)*amp; }  // one random reflection per grid cell
      for(let i=0;i<len;i++){ const t=i/len, coef=1-dAmt*t;    // HF damp: one-pole LP whose cutoff falls over the tail (highs die first)
        lp += (d[i]-lp)*coef;
        const bu=Math.min(1,i/build); d[i]= lp*Math.pow(1-t,decay)*bu; } }
    const idle = active==='A'?convB:convA, idleG = active==='A'?gB:gA, actG = active==='A'?gA:gB;
    idle.buffer = buf;
    const t=ctx.currentTime, X=0.06;                          // 60 ms crossfade to the new IR (old tail rings through it)
    idleG.gain.cancelScheduledValues(t); actG.gain.cancelScheduledValues(t);
    idleG.gain.setValueAtTime(idleG.gain.value, t); idleG.gain.linearRampToValueAtTime(1, t+X);
    actG.gain.setValueAtTime(actG.gain.value, t);  actG.gain.linearRampToValueAtTime(0, t+X);
    active = active==='A'?'B':'A';
  };
  let secs=2.2, decay=3, bld=30, dif=70, damp=0;   // bld chosen so the default onset matches the prior reverb; HF damp off
  genIR(secs,decay,bld,dif,damp);
  // equal-power crossfade: the wet tail is decorrelated from dry, so power adds as √(a²+b²) — a linear
  // blend would drop the level (≈−3 dB mid-mix). sin/cos keeps perceived level ~constant.
  const setMix=v=>{ const x=v/100*Math.PI/2; wet.gain.value=Math.sin(x); dry.gain.value=Math.cos(x); };
  setMix(28);
  // named controls so presets can drive them
  const cDec=ctrl('Decay',0.2,6,.1,secs, f.s, v=>{secs=v;}, v=>genIR(secs,decay,bld,dif,damp));
  const cDmp=ctrl('Decay curve',1,8,.1,decay, v=>v.toFixed(1), v=>{decay=v;}, v=>genIR(secs,decay,bld,dif,damp));
  const cHFD=ctrl('HF Damp',0,100,1,damp, f.pct, v=>{damp=v;}, v=>genIR(secs,decay,bld,dif,damp));   // highs decay faster (baked into IR)
  const cBld=ctrl('Build-up',0,100,1,bld, f.pct, v=>{bld=v;}, v=>genIR(secs,decay,bld,dif,damp));     // onset ramp time (higher = slower swell)
  const cDif=ctrl('Diffusion',0,100,1,dif, f.pct, v=>{dif=v;}, v=>genIR(secs,decay,bld,dif,damp));     // reflection density (higher = smoother)
  const cPre=ctrl('Pre-delay',0,200,1,15, f.ms, v=>pre.delayTime.value=v/1000);
  const cLoC=ctrl('Low cut',20,500,1,20, v=> v<=20?'off':f.hz(v), v=>loCut.frequency.value=v);
  const cHiC=ctrl('High cut',2000,20000,10,20000, v=> v>=20000?'off':f.hz(v), v=>hiCut.frequency.value=v);
  const cWid=ctrl('Width',0,200,1,100, f.pct, v=>wsideW.gain.value=v/100);
  const cMix=ctrl('Mix',0,100,1,28, f.pct, setMix);
  const PRESETS=[   // name, decay, decay-curve, build-up, pre, mix, diffusion
    ['Ambience', 0.5, 5.0, 65,  3, 16, 55],
    ['Room',     0.9, 4.0, 40,  8, 22, 70],
    ['Plate',    1.8, 1.6,  8,  4, 30, 96],
    ['Hall',     2.8, 2.6, 22, 24, 30, 85],
    ['Cathedral',5.2, 2.2, 30, 45, 36, 80],
  ];
  const applyPreset=p=>{
    setCtrl(cDec,p[1]); setCtrl(cDmp,p[2]); setCtrl(cBld,p[3]); setCtrl(cPre,p[4]); setCtrl(cMix,p[5]); setCtrl(cDif,p[6]);
    genIR(secs,decay,bld,dif,damp);     // one regen after all values are set
    if(!playing) drawAll();
  };
  let cv=null, cv2=null, cv3=null;
  const fx={type:'reverb', title:'Reverb', input, output,
    controls:[cDec,cDmp,cHFD,cBld,cDif,cPre,cLoC,cHiC,cWid,cMix],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar'; bar.style.flexWrap='wrap';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent='Presets'; bar.appendChild(lbl);
      PRESETS.forEach(p=>{ const b=document.createElement('button'); b.className='bandbtn'; b.textContent=p[0]; b.onclick=()=>applyPreset(p); bar.appendChild(b); });
      el.appendChild(bar);
      const tlbl=document.createElement('div'); tlbl.className='sub'; tlbl.style.margin='10px 0 4px'; tlbl.textContent='Decay envelope — build-up · decay · diffusion texture'; el.appendChild(tlbl);
      cv=document.createElement('canvas'); cv.width=600; cv.height=120; el.appendChild(cv);
      const flbl=document.createElement('div'); flbl.className='sub'; flbl.style.margin='10px 0 4px'; flbl.textContent='Wet tone — low/high cut · HF damp'; el.appendChild(flbl);
      cv2=document.createElement('canvas'); cv2.width=600; cv2.height=110; el.appendChild(cv2);
      const wlbl=document.createElement('div'); wlbl.className='sub'; wlbl.style.margin='10px 0 4px'; wlbl.textContent='Stereo width'; el.appendChild(wlbl);
      cv3=document.createElement('canvas'); cv3.width=600; cv3.height=30; el.appendChild(cv3);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c)));
      el.appendChild(grid);
    },
    frame(){
      if(cv) drawReverb(cv, pre.delayTime.value, secs, decay, buildTime(bld), dif);
      if(cv2) drawReverbFreq(cv2, loCut, hiCut, damp);
      if(cv3) drawReverbWidth(cv3, wsideW.gain.value*100);
    }
  };
  return fx;
}

function makeUtil(){
  const input=ctx.createGain(), output=ctx.createGain(), pan=ctx.createStereoPanner();
  const pol=ctx.createGain();                                  // polarity (±1)
  input.connect(pol); pol.connect(pan);
  // stereo path vs mono-sum path, crossfaded by the Mono toggle
  const stereoG=ctx.createGain(), monoG=ctx.createGain(); monoG.gain.value=0;
  pan.connect(stereoG); stereoG.connect(output);
  const msplit=ctx.createChannelSplitter(2), msum=ctx.createGain(); msum.gain.value=0.5;
  pan.connect(msplit); msplit.connect(msum,0); msplit.connect(msum,1);   // 0.5(L+R) -> mono, upmixed back to both out channels
  msum.connect(monoG); monoG.connect(output);
  let inv=false, mono=false;
  const fx={type:'util', title:'Gain / Pan', input, output,
    controls:[
      ctrl('Gain',-36,12,.5,0, f.db, v=>input.gain.value=Math.pow(10,v/20)),
      ctrl('Pan',-1,1,.01,0, f.pan, v=>pan.pan.value=v),
    ],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar';
      const mk=(label,on,fn,title)=>{ const b=document.createElement('button'); b.className='bandbtn'+(on?' on':''); b.textContent=label; if(title)b.title=title;
        b.onclick=()=>b.classList.toggle('on',fn()); return b; };
      bar.append(
        mk('∅ Polarity', inv, ()=>{ inv=!inv; pol.gain.value=inv?-1:1; return inv; }, 'Invert phase (180°)'),
        mk('Mono', mono, ()=>{ mono=!mono; stereoG.gain.value=mono?0:1; monoG.gain.value=mono?1:0; return mono; }, 'Sum L+R to mono')
      );
      el.appendChild(bar);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); el.appendChild(grid);
    }
  };
  return fx;
}

const GEQ10=[31,63,125,250,500,1000,2000,4000,8000,16000];
const GEQ31=[20,25,31.5,40,50,63,80,100,125,160,200,250,315,400,500,630,800,1000,1250,1600,2000,2500,3150,4000,5000,6300,8000,10000,12500,16000,20000];
const GEQ_ANCHOR=new Set([31,31.5,63,125,250,500,1000,2000,4000,8000,16000]);  // octave marks for 31-band labels
const geqLab=fr=> fr>=1000?(fr/1000)+'k':(''+Math.round(fr));

function makeGEQ(FREQS,Q,title,type){
  // graphic EQ: fixed ISO peaking filters in series, one vertical fader each
  const input=ctx.createGain(), output=ctx.createGain();
  const nodes=[]; let prev=input;
  FREQS.forEach(fr=>{ const n=ctx.createBiquadFilter(); n.type='peaking'; n.frequency.value=fr; n.Q.value=Q; n.gain.value=0; prev.connect(n); prev=n; nodes.push(n); });
  prev.connect(output);
  const compact=FREQS.length>16;
  const bands=FREQS.map((fr,i)=>({fr, node:nodes[i], c:ctrl('',-12,12,.5,0, f.db, v=>nodes[i].gain.value=v)}));
  const outTrim=ctrl('Output',-12,12,.5,0, f.db, v=>output.gain.value=Math.pow(10,v/20));   // overall trim to offset boosts
  let cv=null;
  const fx={type, title, input, output,
    controls: [...bands.map(b=>b.c), outTrim],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent=FREQS.length+'-band · double-click a fader to reset';
      const sp=document.createElement('span'); sp.style.flex='1';
      const flat=document.createElement('button'); flat.className='bandbtn'; flat.textContent='Flatten'; flat.title='Reset all bands to 0 dB';
      bar.append(lbl,sp,flat); el.appendChild(bar);
      cv=document.createElement('canvas'); cv.width=600; cv.height=130; el.appendChild(cv);
      const row=document.createElement('div'); row.className='geqrow'+(compact?' compact':''); const els=[];
      bands.forEach(b=>{
        const col=document.createElement('div'); col.className='geqband';
        const val=document.createElement('div'); val.className='geqval'; if(compact) val.style.display='none'; val.textContent=(b.c.value>0?'+':'')+b.c.value;
        const inp=document.createElement('input'); inp.type='range'; inp.className='vert'+(compact?' c':''); inp.min=-12; inp.max=12; inp.step=.5; inp.value=b.c.value; inp.title=geqLab(b.fr)+' Hz';
        const set=v=>{ b.c.value=v; b.node.gain.value=v; if(!compact) val.textContent=(v>0?'+':'')+v; if(!playing)drawAll(); };
        inp.addEventListener('input',()=>set(parseFloat(inp.value)));
        inp.addEventListener('dblclick',()=>{ inp.value=0; set(0); });
        const lab=document.createElement('div'); lab.className='geqlab'; lab.textContent=(!compact||GEQ_ANCHOR.has(b.fr))?geqLab(b.fr):'';
        col.append(val,inp,lab); row.appendChild(col); els.push({inp,val});
      });
      el.appendChild(row);
      const orow=document.createElement('div'); orow.className='grid'; orow.style.marginTop='10px';
      orow.appendChild(buildControl(outTrim)); el.appendChild(orow);
      flat.onclick=()=>{ bands.forEach((b,i)=>{ b.c.value=0; b.node.gain.value=0; els[i].inp.value=0; if(!compact) els[i].val.textContent='0'; }); if(!playing)drawAll(); };
    },
    frame(){ if(cv) drawGEQ(cv,nodes); }
  };
  return fx;
}

function makeSpectro(){
  // historical RTA heatmap (scrolling spectrogram): FFT per frame -> colored column, canvas shifts left.
  // analysis-only: audio passes through untouched; the analyser is just a tap off the input.
  const input=ctx.createGain(), output=ctx.createGain();
  input.connect(output);
  const an=ctx.createAnalyser(); an.fftSize=16384; an.smoothingTimeConstant=0; an.minDecibels=-90; an.maxDecibels=-10;  // large FFT = finer low-freq resolution
  input.connect(an);                       // tap off input (rebuild() never disconnects e.input)
  const bins=an.frequencyBinCount, buf=new Uint8Array(bins);
  const heat=v=>{ const t=v/255, k=Math.min(1,t*3);   // jet-ish colormap, fades to black at the bottom
    return [ clamp(1.5-Math.abs(4*t-3),0,1)*k*255, clamp(1.5-Math.abs(4*t-2),0,1)*k*255, clamp(1.5-Math.abs(4*t-1),0,1)*k*255 ]; };
  let cv=null, c2=null, W=0, H=0, row=null, frameDiv=0;
  const SCROLL_EVERY=3;   // advance one row every Nth animation frame (slower scroll)
  const fx={type:'spectro', title:'Spectrogram', input, output,
    controls:[
      ctrl('Floor',-120,-40,1,-90, v=>v+' dB', v=>{ an.minDecibels=Math.min(v, an.maxDecibels-1); }),
      ctrl('Ceiling',-40,0,1,-10, v=>v+' dB', v=>{ an.maxDecibels=Math.max(v, an.minDecibels+1); }),
    ],
    buildBody(el){
      const lbl=document.createElement('div'); lbl.className='sub'; lbl.style.margin='0 0 4px'; lbl.textContent='Scrolling spectrogram · time ↑'; el.appendChild(lbl);
      const wrap=document.createElement('div'); wrap.style.position='relative';
      cv=document.createElement('canvas'); cv.width=600; cv.height=220; cv.style.cssText='display:block;border-radius:8px';
      const ov=document.createElement('canvas'); ov.width=600; ov.height=220; ov.style.cssText='position:absolute;left:0;top:0;pointer-events:none;background:transparent;border:0';
      wrap.append(cv,ov); el.appendChild(wrap);
      c2=cv.getContext('2d'); W=cv.width; H=cv.height; c2.fillStyle='#000'; c2.fillRect(0,0,W,H); row=c2.createImageData(W,1);
      // overlay: static frequency axis (horizontal) + interactive cursor/click readout (not scrolled)
      const o=ov.getContext('2d'), fs=ctx.sampleRate, fmin=20, fmax=Math.min(20000,fs/2);
      const xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*W, frOf=x=>fmin*Math.pow(fmax/fmin,clamp(x/W,0,1));
      const fmt=fr=> fr>=1000?(fr/1000).toFixed(2)+' kHz':Math.round(fr)+' Hz';
      const drawAxis=(mx,fr)=>{
        o.clearRect(0,0,W,H);
        o.font='9px system-ui'; o.fillStyle='rgba(230,237,243,.7)'; o.strokeStyle='rgba(255,255,255,.1)'; o.lineWidth=1;
        [50,100,200,500,1000,2000,5000,10000].forEach(f0=>{ if(f0>fmax)return; const x=xOf(f0); o.beginPath();o.moveTo(x,0);o.lineTo(x,H);o.stroke(); o.fillText(f0>=1000?(f0/1000)+'k':f0,x+2,11); });
        if(mx!=null){ o.strokeStyle='rgba(255,255,255,.85)'; o.lineWidth=0.5; const xx=Math.round(mx)+0.5; o.beginPath(); o.moveTo(xx,0); o.lineTo(xx,H); o.stroke();
          const t=fmt(fr); o.font='bold 11px system-ui'; const tw=o.measureText(t).width, tx=clamp(mx+6,2,W-tw-6);
          o.fillStyle='rgba(0,0,0,.72)'; o.fillRect(tx-4,H-18,tw+8,15); o.fillStyle='#fff'; o.fillText(t,tx,H-7); }
      };
      drawAxis(); cv.style.cursor='crosshair';
      let lockX=null;
      const atX=e=>{ const r=cv.getBoundingClientRect(); return clamp((e.clientX-r.left)*(W/r.width),0,W); };
      cv.addEventListener('mousemove',e=>{ const x=atX(e); drawAxis(x,frOf(x)); });
      cv.addEventListener('click',e=>{ lockX=atX(e); drawAxis(lockX,frOf(lockX)); });
      cv.addEventListener('mouseleave',()=>{ lockX!=null?drawAxis(lockX,frOf(lockX)):drawAxis(); });
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); el.appendChild(grid);
    },
    frame(){
      if(!cv||!playing) return;
      if(frameDiv++ % SCROLL_EVERY) return;   // throttle scroll speed
      an.getByteFrequencyData(buf);
      const fs=ctx.sampleRate, fmin=20, fmax=Math.min(20000,fs/2);
      for(let x=0;x<W;x++){
        const fr=fmin*Math.pow(fmax/fmin, x/W), bin=clamp(Math.round(fr*an.fftSize/fs),0,bins-1);
        const c=heat(buf[bin]), p=x*4; row.data[p]=c[0]; row.data[p+1]=c[1]; row.data[p+2]=c[2]; row.data[p+3]=255;
      }
      c2.drawImage(cv,0,-1);          // scroll up 1px
      c2.putImageData(row,0,H-1);     // draw newest row at the bottom
    }
  };
  return fx;
}

function makeRTA(){
  // real-time analyzer — analysis only: audio passes straight through, an analyser taps the
  // input, so dropping it anywhere in the chain shows the spectrum AT THAT POINT. Instantaneous
  // line (vs the Spectrogram's scrolling history), with decaying peak-hold + a freq/level cursor.
  const input=ctx.createGain(), output=ctx.createGain();
  input.connect(output);
  const an=ctx.createAnalyser(); an.fftSize=8192; an.smoothingTimeConstant=0.7; an.minDecibels=-100; an.maxDecibels=-10;
  input.connect(an);                       // tap off input (rebuild() never disconnects e.input)
  const bins=an.frequencyBinCount, buf=new Float32Array(bins), peaks=new Float32Array(bins).fill(-Infinity);
  const peakHold=new Float32Array(bins);   // per-bin seconds left to hold a peak before it falls
  let holdOn=true, cv=null, hoverX=null, lockX=null, lastT=0, tilt=0;
  const fx={type:'rta', title:'Analyzer (RTA)', input, output,
    controls:[
      ctrl('Smoothing',0,95,1,70, f.pct, v=>an.smoothingTimeConstant=v/100),
      ctrl('Floor',-120,-40,1,-100, v=>v+' dB', v=>an.minDecibels=Math.min(v,an.maxDecibels-1)),
      ctrl('Ceiling',-40,0,1,-10, v=>v+' dB', v=>an.maxDecibels=Math.max(v,an.minDecibels+1)),
      ctrl('Tilt',0,6,.5,0, v=> v? '+'+v.toFixed(1)+' dB/oct':'off', v=>{tilt=v;}),   // display slope; ~4.5 reads pink noise flat
    ],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent='Spectrum · log frequency · hover to read';
      const sp=document.createElement('span'); sp.style.flex='1';
      const hb=document.createElement('button'); hb.className='icon'+(holdOn?' on':''); hb.textContent='Peak hold'; hb.title='Decaying peak-hold overlay (click to reset)';
      hb.onclick=()=>{ holdOn=!holdOn; hb.classList.toggle('on',holdOn); peaks.fill(-Infinity); peakHold.fill(0); if(!playing)drawAll(); };
      bar.append(lbl,sp,hb); el.appendChild(bar);
      cv=document.createElement('canvas'); cv.width=600; cv.height=220; cv.style.cursor='crosshair'; el.appendChild(cv);
      const W=cv.width, redraw=()=>{ if(!playing) fx.frame(); };
      const atX=e=>{ const r=cv.getBoundingClientRect(); return clamp((e.clientX-r.left)*(W/r.width),0,W); };
      cv.addEventListener('mousemove',e=>{ hoverX=atX(e); redraw(); });
      cv.addEventListener('mouseleave',()=>{ hoverX=null; redraw(); });
      cv.addEventListener('click',e=>{ lockX = lockX==null? atX(e) : null; redraw(); });
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); el.appendChild(grid);
    },
    frame(){ if(!cv) return; const now=ctx.currentTime, dt=clamp(now-lastT,0,0.1); lastT=now;
      drawRTA(cv,an,buf,peaks,peakHold,holdOn, hoverX!=null?hoverX:lockX, playing, dt, tilt); }
  };
  return fx;
}

function makeLimiter(){
  // brickwall-style limiter: fast compressor with hard knee + high ratio. place last to catch peaks.
  const input=ctx.createGain(), output=ctx.createGain();
  const lim=ctx.createDynamicsCompressor();
  lim.knee.value=0; lim.ratio.value=20; lim.attack.value=.002; lim.release.value=.12;
  const inGain=ctx.createGain();                    // drive level into the fixed ceiling (loudness)
  const inTap=ctx.createAnalyser(); inTap.fftSize=1024;
  input.connect(inGain); inGain.connect(inTap); inGain.connect(lim); lim.connect(output);   // meter the driven level
  let cv=null, bar=null, dbEl=null, inDb=-120, lastT=0;   // inDb = ballistic operating-point level
  const fx={type:'limiter', title:'Limiter', input, output, comp:lim,
    controls:[
      ctrl('Gain',0,24,.5,0, f.db, v=>inGain.gain.value=Math.pow(10,v/20)),   // input drive into the ceiling
      ctrl('Threshold',-24,0,.1,-0.3, f.db, v=>lim.threshold.value=v),
      ctrl('Release',10,500,1,120, f.ms, v=>lim.release.value=v/1000),
    ],
    buildBody(el){
      const row=document.createElement('div'); row.className='fxrow';
      const left=document.createElement('div'); left.className='left';
      cv=document.createElement('canvas'); cv.width=260; cv.height=260; cv.style.maxWidth='260px'; left.appendChild(cv);
      const w=document.createElement('div'); w.className='metrow'; w.style.marginTop='8px';
      w.innerHTML='<span style="width:auto">gain&nbsp;reduction</span><div class="meterbar gr" style="flex:1"><div></div></div><span class="db"></span>';
      left.appendChild(w); bar=w.querySelector('.meterbar>div'); dbEl=w.querySelector('.db');
      const right=document.createElement('div'); right.className='right';
      const grid=document.createElement('div'); grid.className='grid';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c)));
      right.appendChild(grid);
      row.append(left,right); el.appendChild(row);
    },
    frame(){
      inTap.getFloatTimeDomainData(compBuf); let p=0; for(let i=0;i<compBuf.length;i++){const a=Math.abs(compBuf[i]); if(a>p)p=a;}
      const target = playing ? 20*log10(p+1e-9) : -120;
      // ride the operating point with the limiter's own ballistics (attack up, release down)
      const now=ctx.currentTime, dt=clamp(now-lastT,0,0.1); lastT=now;
      const tau = target>inDb ? lim.attack.value : lim.release.value;
      inDb += (target-inDb) * (tau>0 ? 1-Math.exp(-dt/tau) : 1);
      if(bar){ const gr=-lim.reduction; bar.style.width=clamp(gr/24*100,0,100)+'%'; dbEl.textContent=gr<0.1?'0 dB':'-'+gr.toFixed(1)+' dB'; }
      if(cv) drawLimiter(cv,lim,inDb);
    }
  };
  return fx;
}

// Native downward-dynamics engine (no worklet) behind the Noise Gate.
//   detector:  input -> WaveShaper(|x|) -> lowpass            = envelope follower
//   transfer:  envelope -> WaveShaper(expansion curve) -> drives a VCA gain (AudioParam)
// Above the threshold the gain sits at unity; below it the gain drops by up to 'Range' dB,
// with a slope set by 'Ratio' (a hard knee + high ratio = a gate; a soft knee = an expander).
function dynEngine(knee, meterLabel){
  const input=ctx.createGain(), output=ctx.createGain(), vca=ctx.createGain();
  const wet=ctx.createGain(), dry=ctx.createGain();
  input.connect(vca); vca.connect(wet); wet.connect(output);   // processed path
  input.connect(dry); dry.connect(output);                     // dry blend
  vca.gain.value=0;                                            // gain comes entirely from the control signal

  // ---- detector / sidechain (all native) ----
  const rect=ctx.createWaveShaper(); rect.oversample='none';
  const NR=2048, rc=new Float32Array(NR);
  for(let i=0;i<NR;i++) rc[i]=Math.abs(i/(NR-1)*2-1);          // |x| rectifier
  rect.curve=rc;
  const det=ctx.createGain(); det.gain.value=1.5;              // rough mean->peak calibration
  const env=ctx.createBiquadFilter(); env.type='lowpass'; env.Q.value=0.6;  // envelope smoother
  const shaper=ctx.createWaveShaper(); shaper.oversample='none';
  input.connect(rect); rect.connect(det); det.connect(env); env.connect(shaper); shaper.connect(vca.gain);
  const ctlTap=ctx.createAnalyser(); ctlTap.fftSize=256; shaper.connect(ctlTap);   // tap control for the meter
  const ctlBuf=new Float32Array(ctlTap.fftSize);
  const inTap=ctx.createAnalyser(); inTap.fftSize=1024; input.connect(inTap);      // input peak, for the ballistic operating-point dot
  const inBuf=new Float32Array(inTap.fftSize);

  // ---- expansion transfer curve:  envelope amplitude -> gain (0..1) ----
  let thDb=-45, rangeDb=-16, ratio=3;
  const NS=2048, sc=new Float32Array(NS);
  const buildCurve=()=>{
    for(let i=0;i<NS;i++){
      const amp=Math.abs(i/(NS-1)*2-1), dB=20*log10(Math.max(1e-6,amp)), x=dB-thDb;
      let gDb;
      if(x>=knee/2) gDb=0;                                     // above threshold: unity
      else if(x<=-knee/2) gDb=(ratio-1)*x;                     // full downward-expansion slope
      else gDb=-(ratio-1)*Math.pow(knee/2-x,2)/(2*knee);       // quadratic soft knee
      sc[i]=Math.pow(10, Math.max(rangeDb,gDb)/20);            // clamp to max attenuation (Range)
    }
    shaper.curve=sc;
  };
  buildCurve();
  // "Release" sets the detector smoothing. Floor the cutoff at 1 Hz: a sub-Hz biquad on a
  // 44/48 kHz stream is ill-conditioned (slow DC drift) and so sluggish it latches near the
  // loud level — which is what used to drag the operating point up to the top-right corner.
  let relMs=25;
  const setReact=ms=>{ relMs=ms; env.frequency.value=clamp(1000/(2*Math.PI*ms),1,500); };  // ms -> cutoff Hz
  const setMix=v=>{ wet.gain.value=v/100; dry.gain.value=1-v/100; };
  setReact(25); setMix(100);

  // operating-point follower: symmetric one-pole matching the biquad detector that drives the gain,
  // so the dot moves the way the audio actually does. converges to the input peak, never drifts past it.
  let opDb=-120, lastT=0;
  let bar=null, dbEl=null;
  return { input, output,
    setTh:v=>{thDb=v; buildCurve();}, setRange:v=>{rangeDb=v; buildCurve();}, setRatio:v=>{ratio=v; buildCurve();},
    setReact, setMix,
    // current transfer-curve parameters, for the visualizer
    getState:()=>({thDb,rangeDb,ratio,knee}),
    // live operating-point level (dB), smoothed the same (symmetric) way as the gain detector
    // so the dot reflects the actual audio — and never latches in the corner
    getInDb(){
      if(!playing){ opDb=-120; lastT=ctx.currentTime; return -120; }
      inTap.getFloatTimeDomainData(inBuf);
      let p=0; for(let i=0;i<inBuf.length;i++){ const a=Math.abs(inBuf[i]); if(a>p)p=a; }
      const target=20*log10(p+1e-9);
      const now=ctx.currentTime, dt=clamp(now-lastT,0,0.1); lastT=now;
      const tau = relMs/1000;     // symmetric: attack and release are bound to the one knob, like the audio
      opDb += (target-opDb) * (tau>0 ? 1-Math.exp(-dt/tau) : 1);
      return opDb;
    },
    mount(el){ const w=document.createElement('div'); w.className='metrow'; w.style.marginTop='10px';
      w.innerHTML='<span style="width:auto">'+meterLabel+'</span><div class="meterbar gr" style="flex:1"><div></div></div><span class="db"></span>';
      el.appendChild(w); bar=w.querySelector('.meterbar>div'); dbEl=w.querySelector('.db'); },
    frame(){ if(!bar)return; ctlTap.getFloatTimeDomainData(ctlBuf);
      let s=0; for(let i=0;i<ctlBuf.length;i++)s+=ctlBuf[i]; const g=clamp(s/ctlBuf.length,0,1);
      const r=playing? clamp(-20*log10(g+1e-9),0,60):0;
      bar.style.width=clamp(r/24*100,0,100)+'%'; dbEl.textContent=r<0.1?'0 dB':'-'+r.toFixed(1)+' dB'; }
  };
}

function makeGate(){
  // noise gate: near-hard knee + steep slope -> effectively cuts everything below threshold
  const e=dynEngine(1.5,'gain&nbsp;reduction'); e.setRatio(20);
  let cv=null;
  const fx={type:'gate', title:'Noise Gate', input:e.input, output:e.output,
    controls:[
      ctrl('Threshold',-80,0,.5,-45, f.db, e.setTh),
      ctrl('Range',-80,0,1,-60, f.db, e.setRange),      // depth of cut (−80 ≈ full mute)
      ctrl('Attack/Release',2,160,1,15, f.ms, e.setReact),  // one symmetric detector smooths both ways (bound); capped at ~160 ms (1 Hz floor)
    ],
    buildBody(el){
      const row=document.createElement('div'); row.className='fxrow';
      const left=document.createElement('div'); left.className='left';
      cv=document.createElement('canvas'); cv.width=260; cv.height=260; cv.style.maxWidth='260px'; left.appendChild(cv);
      e.mount(left);            // gain-reduction meter under the transfer curve
      const right=document.createElement('div'); right.className='right';
      const grid=document.createElement('div'); grid.className='grid';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c)));
      right.appendChild(grid);
      row.append(left,right); el.appendChild(row);
    },
    frame(){ e.frame(); if(cv) drawGate(cv, e.getState(), e.getInDb()); }
  };
  return fx;
}

function makeExpander(){
  // downward expander: the same engine as the gate but with a soft knee and a gentle, user-set
  // ratio — quiet passages are pushed down (rather than slammed shut), widening dynamic range.
  // Range caps how deep the expansion goes. Shares the gate's transfer-curve drawing.
  const e=dynEngine(12,'gain&nbsp;reduction');
  let cv=null;
  const fx={type:'expander', title:'Expander', input:e.input, output:e.output,
    controls:[
      ctrl('Threshold',-80,0,.5,-40, f.db, e.setTh),
      ctrl('Ratio',1,8,.1,2, f.x, e.setRatio),          // slope below threshold (gate ≈ 20:1)
      ctrl('Range',-60,0,1,-30, f.db, e.setRange),       // max downward expansion (depth)
      ctrl('Attack/Release',2,160,1,60, f.ms, e.setReact),  // one symmetric detector smooths both ways (bound); capped at ~160 ms (1 Hz floor)
    ],
    buildBody(el){
      const row=document.createElement('div'); row.className='fxrow';
      const left=document.createElement('div'); left.className='left';
      cv=document.createElement('canvas'); cv.width=260; cv.height=260; cv.style.maxWidth='260px'; left.appendChild(cv);
      e.mount(left);            // gain-reduction meter under the transfer curve
      const right=document.createElement('div'); right.className='right';
      const grid=document.createElement('div'); grid.className='grid';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c)));
      right.appendChild(grid);
      row.append(left,right); el.appendChild(row);
    },
    frame(){ e.frame(); if(cv) drawGate(cv, e.getState(), e.getInDb()); }
  };
  return fx;
}

function makeImager(){
  // stereo width via mid/side, all native nodes:
  //   split L/R -> build M=0.5(L+R) and S=0.5(L-R) with summing gains -> scale S by 'width'
  //   -> recombine L'=M+wS, R'=M-wS -> merge. width 0 = mono, 1 = unchanged, 2 = exaggerated.
  const input=ctx.createGain(), output=ctx.createGain();
  const split=ctx.createChannelSplitter(2), merge=ctx.createChannelMerger(2);
  input.connect(split);
  const polL=ctx.createGain(), polR=ctx.createGain();        // per-channel polarity (±1)
  split.connect(polL,0); split.connect(polR,1);
  const mid=ctx.createGain(); mid.gain.value=0.5;            // M = 0.5(L+R)
  polL.connect(mid); polR.connect(mid);
  const sideInv=ctx.createGain(); sideInv.gain.value=-1;     // -R
  const side=ctx.createGain(); side.gain.value=0.5;          // S = 0.5(L-R)
  polL.connect(side); polR.connect(sideInv); sideInv.connect(side);
  const sideW=ctx.createGain(); sideW.gain.value=1;          // width-scaled side
  const sideHP=ctx.createBiquadFilter(); sideHP.type='highpass'; sideHP.frequency.value=20; sideHP.Q.value=0.7;  // bass-mono: remove side below cutoff
  side.connect(sideHP); sideHP.connect(sideW);
  const Lsum=ctx.createGain(), Rsum=ctx.createGain(), swInv=ctx.createGain(); swInv.gain.value=-1;
  mid.connect(Lsum); sideW.connect(Lsum);                    // L' = M + wS
  mid.connect(Rsum); sideW.connect(swInv); swInv.connect(Rsum);   // R' = M - wS
  const Lbal=ctx.createGain(), Rbal=ctx.createGain();        // L/R balance trim
  Lsum.connect(Lbal); Lbal.connect(merge,0,0); Rsum.connect(Rbal); Rbal.connect(merge,0,1);
  merge.connect(output);
  // analysis taps off merge (internal node -> rebuild() never severs them) for the goniometer
  const post=ctx.createChannelSplitter(2);
  const gL=ctx.createAnalyser(), gR=ctx.createAnalyser(); gL.fftSize=gR.fftSize=2048;
  merge.connect(post); post.connect(gL,0); post.connect(gR,1);
  const bL=new Float32Array(gL.fftSize), bR=new Float32Array(gR.fftSize);

  let cv=null, corrCv=null, corr=0, invL=false, invR=false;
  const fx={type:'imager', title:'Stereo Imager', input, output,
    controls:[
      ctrl('Width',0,200,1,100, f.pct, v=>sideW.gain.value=v/100),
      ctrl('Bass mono',20,500,1,20, v=> v<=20?'off':f.hz(v), v=>sideHP.frequency.value=v),   // mono below this freq
      ctrl('Balance',-1,1,.01,0, f.pan, v=>{ Lbal.gain.value=v<=0?1:1-v; Rbal.gain.value=v>=0?1:1+v; }),
    ],
    buildBody(el){
      const row=document.createElement('div'); row.className='fxrow';
      const left=document.createElement('div'); left.className='left';
      cv=document.createElement('canvas'); cv.width=260; cv.height=260; cv.style.maxWidth='260px'; left.appendChild(cv);
      corrCv=document.createElement('canvas'); corrCv.width=260; corrCv.height=34; corrCv.style.maxWidth='260px'; corrCv.style.marginTop='8px'; left.appendChild(corrCv);
      const right=document.createElement('div'); right.className='right';
      const pbar=document.createElement('div'); pbar.className='eqbar';
      const plbl=document.createElement('span'); plbl.className='lbl'; plbl.textContent='Polarity'; pbar.appendChild(plbl);
      const mk=(label,fn,title)=>{ const b=document.createElement('button'); b.className='bandbtn'; b.textContent=label; b.title=title; b.onclick=()=>b.classList.toggle('on',fn()); return b; };
      pbar.append(
        mk('∅ L', ()=>{ invL=!invL; polL.gain.value=invL?-1:1; return invL; }, 'Invert left channel phase'),
        mk('∅ R', ()=>{ invR=!invR; polR.gain.value=invR?-1:1; return invR; }, 'Invert right channel phase'));
      right.appendChild(pbar);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='10px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c)));
      right.appendChild(grid);
      const note=document.createElement('div'); note.className='small'; note.style.marginTop='12px'; note.style.lineHeight='1.6';
      note.innerHTML='Dot-cloud = the stereo field.<br>Vertical line ↑ = mono · wide spread = stereo · tilted to the horizontal = out-of-phase.<br>Correlation +1 = mono-safe · 0 = wide · −1 = cancels in mono.';
      right.appendChild(note);
      row.append(left,right); el.appendChild(row);
    },
    frame(){
      if(!cv) return;
      gL.getFloatTimeDomainData(bL); gR.getFloatTimeDomainData(bR);
      let sLR=0,sLL=0,sRR=0; for(let i=0;i<bL.length;i++){ const l=bL[i],r=bR[i]; sLR+=l*r; sLL+=l*l; sRR+=r*r; }
      const c=(sLL>1e-7&&sRR>1e-7)? sLR/Math.sqrt(sLL*sRR):0;
      corr += ((playing?c:0)-corr)*0.2;          // smooth the needle
      drawGonio(cv,bL,bR,playing); drawCorr(corrCv,corr);
    }
  };
  return fx;
}

// WaveShaper oversampling (2x/4x) adds latency on the processed path — the up/down-sampling FIRs —
// while a plain gain (dry) path has none, so blending them comb-filters. The amount is
// implementation-defined, so measure it once per context: push a unit impulse through an identical
// 4x shaper offline; the impulse's peak position is the group delay. Cached as a promise.
let _osLatencyP=null;
function wsOversampleLatency(){
  if(_osLatencyP) return _osLatencyP;
  const sr=ctx.sampleRate, len=4096, off=new OfflineAudioContext(1,len,sr);
  const ib=off.createBuffer(1,len,sr); ib.getChannelData(0)[0]=0.5;          // small impulse -> stays in the curve's linear region
  const src=off.createBufferSource(); src.buffer=ib;
  const ws=off.createWaveShaper(); ws.oversample='4x';
  const c=new Float32Array(2048); for(let i=0;i<2048;i++) c[i]=i/2047*2-1;   // identity curve: pass-through, same latency
  ws.curve=c; src.connect(ws); ws.connect(off.destination); src.start();
  _osLatencyP=off.startRendering().then(b=>{ const d=b.getChannelData(0);
    let pi=0,pv=0; for(let i=0;i<d.length;i++){ const a=d[i]<0?-d[i]:d[i]; if(a>pv){pv=a;pi=i;} }
    const y0=pi>0?Math.abs(d[pi-1]):0, y2=pi<d.length-1?Math.abs(d[pi+1]):0;  // parabolic sub-sample peak refine
    const den=y0-2*pv+y2, frac=den? (y0-y2)/(2*den) : 0;
    return (pi+frac)/sr;
  }).catch(()=>0);
  return _osLatencyP;
}

function makeSaturator(){
  // waveshaper drive — the curve we DRAW is the exact curve the audio passes through.
  // 'bias' shifts the input before shaping (adds even harmonics); its DC is subtracted so the
  // output isn't just offset. modes pick the shaping character (smooth / clip / foldback).
  const input=ctx.createGain(), output=ctx.createGain();
  const shaper=ctx.createWaveShaper(); shaper.oversample='4x';
  const post=ctx.createGain();                  // output trim / makeup
  const wet=ctx.createGain(), dry=ctx.createGain();
  input.connect(shaper); shaper.connect(post); post.connect(wet); wet.connect(output);
  const dryDelay=ctx.createDelay(0.05);                 // delays dry to match the shaper's 4x-oversampling latency (kills the wet/dry comb on Mix)
  input.connect(dry); dry.connect(dryDelay); dryDelay.connect(output);
  wsOversampleLatency().then(t=>{ dryDelay.delayTime.value=t; });
  const inTap=ctx.createAnalyser(); inTap.fftSize=1024; input.connect(inTap);                 // input peak -> exercised range
  const harm=ctx.createAnalyser(); harm.fftSize=4096; harm.smoothingTimeConstant=.6; post.connect(harm);  // harmonic content (off internal node)
  const inBuf=new Float32Array(inTap.fftSize), harmBuf=new Float32Array(harm.frequencyBinCount);

  let drive=6, bias=0, mode='soft';
  const N=2048, curve=new Float32Array(N);
  const shape=x=> mode==='hard'? clamp(x,-1,1) : mode==='fold'? Math.sin(x*1.5) : Math.tanh(x);
  // drive x, offset by the bias (asymmetry -> even harmonics), subtract the value at x=0 so
  // silence stays silent, then normalise by the curve's ACTUAL peak so the output spans ~±1.
  // Normalising by the peak (not the endpoint) is what keeps Hard smooth: its endpoint saturates,
  // so an endpoint-based norm collapses to ~0 as bias rises and the gain explodes / snaps.
  const buildCurve=()=>{
    const k=Math.pow(10,drive/20), b=k*bias, dc=shape(b);
    let peak=1e-6;
    for(let i=0;i<N;i++){ const y=shape(k*(i/(N-1)*2-1)+b)-dc; curve[i]=y; const a=y<0?-y:y; if(a>peak)peak=a; }
    const g=1/peak;
    for(let i=0;i<N;i++){ const v=curve[i]*g; curve[i]=v>1?1:v<-1?-1:v; }
    shaper.curve=curve;
  };
  buildCurve();
  const setMix=v=>{ wet.gain.value=v/100; dry.gain.value=1-v/100; };
  setMix(100);

  let cv=null, hcv=null;
  const fx={type:'saturator', title:'Saturator', input, output, curve,
    controls:[
      ctrl('Drive',0,48,.5,drive, f.db, v=>{drive=v; buildCurve();}),
      ctrl('Bias',-100,100,1,0, f.pct, v=>{bias=v/100*0.9; buildCurve();}),
      ctrl('Mix',0,100,1,100, f.pct, setMix),
      ctrl('Output',-24,12,.5,0, f.db, v=>post.gain.value=Math.pow(10,v/20)),
    ],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent='Character'; bar.appendChild(lbl);
      const btns={};
      [['soft','Soft'],['hard','Hard'],['fold','Fold']].forEach(([m,label])=>{ const b=document.createElement('button'); b.className='bandbtn'+(mode===m?' on':''); b.textContent=label;
        b.onclick=()=>{ mode=m; Object.values(btns).forEach(x=>x.classList.remove('on')); b.classList.add('on'); buildCurve(); if(!playing)drawAll(); }; btns[m]=b; bar.appendChild(b); });
      el.appendChild(bar);
      const row=document.createElement('div'); row.className='fxrow';
      const left=document.createElement('div'); left.className='left';
      cv=document.createElement('canvas'); cv.width=240; cv.height=240; cv.style.maxWidth='240px'; left.appendChild(cv);
      const right=document.createElement('div'); right.className='right';
      const grid=document.createElement('div'); grid.className='grid';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); right.appendChild(grid);
      const hl=document.createElement('div'); hl.className='sub'; hl.style.margin='14px 0 6px'; hl.textContent='Harmonic content · output spectrum'; right.appendChild(hl);
      hcv=document.createElement('canvas'); hcv.width=600; hcv.height=96; right.appendChild(hcv);
      row.append(left,right); el.appendChild(row);
    },
    frame(){
      let pk=0; if(playing){ inTap.getFloatTimeDomainData(inBuf); for(let i=0;i<inBuf.length;i++){const a=Math.abs(inBuf[i]); if(a>pk)pk=a;} }
      if(cv) drawSaturator(cv,curve,pk);
      if(hcv) drawHarmonics(hcv,harm,harmBuf);
    }
  };
  return fx;
}

function makeMod(){
  // modulation: flanger (a short LFO-swept delay + feedback = moving comb filter) and phaser
  // (a cascade of LFO-swept allpass stages + feedback = moving notches). one effect, two modes;
  // both sub-graphs are built once and the inactive one is muted with a selector gain.
  const input=ctx.createGain(), output=ctx.createGain();
  const dry=ctx.createGain(); input.connect(dry); dry.connect(output);
  const split=ctx.createChannelSplitter(2); input.connect(split);
  const STAGES=6, FMOD=0.003, PMOD=750;   // swing: 3 ms delay / 750 Hz allpass-centre

  // ---- flanger / chorus: per-channel swept delay ----
  const dL=ctx.createDelay(0.05), dR=ctx.createDelay(0.05);
  split.connect(dL,0); split.connect(dR,1);
  const fbL=ctx.createGain(), fbR=ctx.createGain(); fbL.gain.value=0; fbR.gain.value=0;
  dL.connect(fbL); fbL.connect(dL); dR.connect(fbR); fbR.connect(dR);
  const fMerge=ctx.createChannelMerger(2); dL.connect(fMerge,0,0); dR.connect(fMerge,0,1);
  const fWet=ctx.createGain(), fSel=ctx.createGain(); fSel.gain.value=1;
  fMerge.connect(fWet); fWet.connect(fSel); fSel.connect(output);
  const fLfo=ctx.createOscillator(); fLfo.type='sine';
  const fGainL=ctx.createGain(), fGainR=ctx.createGain();
  fLfo.connect(fGainL); fLfo.connect(fGainR); fGainL.connect(dL.delayTime); fGainR.connect(dR.delayTime); fLfo.start();

  // ---- phaser: per-channel allpass cascade ----
  const pInL=ctx.createGain(), pInR=ctx.createGain();
  split.connect(pInL,0); split.connect(pInR,1);
  const apsL=[], apsR=[]; let pl=pInL, pr=pInR;
  for(let i=0;i<STAGES;i++){
    const aL=ctx.createBiquadFilter(); aL.type='allpass'; aL.Q.value=0.7; aL.frequency.value=900; pl.connect(aL); pl=aL; apsL.push(aL);
    const aR=ctx.createBiquadFilter(); aR.type='allpass'; aR.Q.value=0.7; aR.frequency.value=900; pr.connect(aR); pr=aR; apsR.push(aR);
  }
  const pMerge=ctx.createChannelMerger(2); pl.connect(pMerge,0,0); pr.connect(pMerge,0,1);
  const pWet=ctx.createGain(), pSel=ctx.createGain(); pSel.gain.value=0;
  pMerge.connect(pWet); pWet.connect(pSel); pSel.connect(output);
  const pFbL=ctx.createGain(), pFbR=ctx.createGain(); pFbL.gain.value=0; pFbR.gain.value=0;
  pl.connect(pFbL); pFbL.connect(apsL[0]); pr.connect(pFbR); pFbR.connect(apsR[0]);
  const pLfo=ctx.createOscillator(); pLfo.type='sine';
  const pGainL=ctx.createGain(), pGainR=ctx.createGain();
  pLfo.connect(pGainL); pLfo.connect(pGainR); apsL.forEach(a=>pGainL.connect(a.frequency)); apsR.forEach(a=>pGainR.connect(a.frequency)); pLfo.start();

  let mode='flanger', rate=0.4, depth=60, fb=30, mix=50, spread=0, manual=40;
  const fBaseSec=()=> (mode==='chorus'? 10+manual/100*20 : 3.5+manual/100*6)/1000;   // base delay (kept > swing so it never underflows 0)
  const pBaseHz =()=> 600+manual/100*1800;                                           // allpass centre
  const applyDepth=()=>{ const fm=depth/100*FMOD, pm=depth/100*PMOD, sf=1-2*(spread/100);   // R factor: +1 mono -> -1 anti-phase
    fGainL.gain.value=fm; fGainR.gain.value=fm*sf; pGainL.gain.value=pm; pGainR.gain.value=pm*sf; };
  const applyRate =()=>{ fLfo.frequency.value=rate; pLfo.frequency.value=rate; };
  const applyFb   =()=>{ const g=(mode==='chorus'?0:fb/100*0.9); fbL.gain.value=g; fbR.gain.value=g; pFbL.gain.value=g; pFbR.gain.value=g; };  // chorus is feedback-free
  const applyMix  =()=>{ fWet.gain.value=mix/100; pWet.gain.value=mix/100; dry.gain.value=1-mix/100; };
  const applyManual=()=>{ if(mode==='phaser'){ const f0=pBaseHz(); apsL.forEach(a=>a.frequency.value=f0); apsR.forEach(a=>a.frequency.value=f0); }
    else { const b=fBaseSec(); dL.delayTime.value=b; dR.delayTime.value=b; } };
  const cFb=ctrl('Feedback',0,95,1,fb, f.pct, v=>{fb=v; applyFb();});
  const updateModeUI=()=>{ if(cFb._wrap){ const na=mode==='chorus'; cFb._wrap.style.opacity=na?0.4:1; if(cFb._input)cFb._input.disabled=na; } };  // Feedback N/A in chorus
  const setMode=m=>{ mode=m; const fl=(m!=='phaser'); fSel.gain.value=fl?1:0; pSel.gain.value=fl?0:1; applyManual(); applyFb(); updateModeUI(); };
  applyDepth(); applyRate(); applyFb(); applyMix(); applyManual();

  // viz phase integrator: mirrors the oscillators (the modulated AudioParam value can't be read back)
  let phase=0, lastT=0, cv=null;
  const fx={type:'mod', title:'Modulation', input, output,
    controls:[
      ctrl('Rate',0.05,6,.01,rate, v=>v.toFixed(2)+' Hz', v=>{rate=v; applyRate();}),
      ctrl('Depth',0,100,1,depth, f.pct, v=>{depth=v; applyDepth();}),
      ctrl('Manual',0,100,1,manual, f.pct, v=>{manual=v; applyManual();}),
      ctrl('Spread',0,100,1,spread, f.pct, v=>{spread=v; applyDepth();}),
      cFb,
      ctrl('Mix',0,100,1,mix, f.pct, v=>{mix=v; applyMix();}),
    ],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent='Mode'; bar.appendChild(lbl);
      const btns={};
      [['flanger','Flanger'],['chorus','Chorus'],['phaser','Phaser']].forEach(([m,label])=>{ const b=document.createElement('button'); b.className='bandbtn'+(mode===m?' on':''); b.textContent=label;
        b.onclick=()=>{ setMode(m); Object.values(btns).forEach(x=>x.classList.remove('on')); b.classList.add('on'); if(!playing)drawAll(); }; btns[m]=b; bar.appendChild(b); });
      const sp=document.createElement('span'); sp.style.flex='1'; bar.appendChild(sp);
      const tip=document.createElement('span'); tip.className='lbl'; tip.style.textTransform='none'; tip.style.letterSpacing='0'; tip.textContent='notches sweep with the LFO'; bar.appendChild(tip);
      el.appendChild(bar);
      cv=document.createElement('canvas'); cv.width=600; cv.height=150; el.appendChild(cv);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); el.appendChild(grid);
      updateModeUI();
    },
    frame(){
      const now=ctx.currentTime, dt=clamp(now-lastT,0,0.1); lastT=now;
      if(playing) phase+=2*Math.PI*rate*dt;
      if(cv) drawMod(cv, mode, {lfo:Math.sin(phase), depth:depth/100, fb:(mode==='chorus'?0:fb/100*0.9), mix:mix/100,
        fBase:fBaseSec(), fMod:FMOD, pBase:pBaseHz(), pMod:PMOD, stages:STAGES});
    }
  };
  return fx;
}

// LUFS loudness meter (ITU-R BS.1770 / EBU R128 — approximate), all native: K-weighting via two
// biquads, per-channel mean-square from analysers, momentary (400 ms) + short-term (3 s) windows +
// gated integrated. Pass-through (meter only). Short-term history scrolls right→left.
function makeLoudness(){
  const input=ctx.createGain(), output=ctx.createGain();
  input.connect(output);                                                                           // pass-through
  const hp=ctx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=38; hp.Q.value=0.5;    // RLB high-pass
  const hs=ctx.createBiquadFilter(); hs.type='highshelf'; hs.frequency.value=1500; hs.gain.value=4;// K-weighting high-shelf
  input.connect(hp); hp.connect(hs);
  const ksplit=ctx.createChannelSplitter(2); hs.connect(ksplit);
  const anL=ctx.createAnalyser(), anR=ctx.createAnalyser(); anL.fftSize=anR.fftSize=1024;
  ksplit.connect(anL,0); ksplit.connect(anR,1);
  const bL=new Float32Array(anL.fftSize), bR=new Float32Array(anR.fftSize);

  const OFF=-0.691;                                                                                // BS.1770 calibration offset
  const lufs=p=> p>1e-12 ? OFF+10*Math.log10(p) : -70;
  let blocks=[], gate=[], histM=[], histS=[], histI=[], integ=-70, lastG=0, lastH=0, target=-14;
  const histOn={M:false, S:true, I:false};   // which readouts to plot in the history (multi-select)
  const recompInteg=()=>{                                                                          // two-pass gating
    const pAbs=Math.pow(10,(-70-OFF)/10);                                                          // -70 LUFS absolute gate (power)
    let s=0,c=0; for(const p of gate){ if(p>pAbs){s+=p;c++;} }
    if(!c){ integ=-70; return; }
    const pRel=(s/c)*0.1;                                                                          // relative gate = ungated mean − 10 LU
    let s2=0,c2=0; for(const p of gate){ if(p>pAbs && p>=pRel){s2+=p;c2++;} }
    integ = c2? OFF+10*Math.log10(s2/c2) : -70;
  };
  let cv=null;
  const fx={type:'lufs', title:'Loudness (LUFS)', input, output,
    controls:[ ctrl('Target',-31,-9,1,-14, v=>v+' LUFS', v=>{target=v;}) ],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent='Loudness'; bar.appendChild(lbl);
      const hlbl=document.createElement('span'); hlbl.className='lbl'; hlbl.style.marginLeft='8px'; hlbl.textContent='History'; bar.appendChild(hlbl);
      [['M','Momentary'],['S','Short-term'],['I','Integrated']].forEach(([k,t])=>{ const b=document.createElement('button'); b.className='bandbtn'+(histOn[k]?' on':''); b.textContent=k; b.title='Show '+t+' in the history';
        b.onclick=()=>{ histOn[k]=!histOn[k]; b.classList.toggle('on',histOn[k]); if(!playing)drawAll(); }; bar.appendChild(b); });
      const sp=document.createElement('span'); sp.style.flex='1'; bar.appendChild(sp);
      const rst=document.createElement('button'); rst.className='bandbtn'; rst.textContent='Reset'; rst.title='Restart integrated measurement & history';
      rst.onclick=()=>{ gate=[]; histM=[]; histS=[]; histI=[]; integ=-70; if(!playing)drawAll(); };
      bar.append(rst); el.appendChild(bar);
      cv=document.createElement('canvas'); cv.width=600; cv.height=200; el.appendChild(cv);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); el.appendChild(grid);
    },
    frame(){
      if(!cv) return;
      const now=ctx.currentTime;
      if(playing){
        anL.getFloatTimeDomainData(bL); anR.getFloatTimeDomainData(bR);
        let sL=0,sR=0; for(let i=0;i<bL.length;i++){ sL+=bL[i]*bL[i]; sR+=bR[i]*bR[i]; }
        blocks.push({t:now, p:sL/bL.length + sR/bR.length});                                       // L+R K-weighted power
        while(blocks.length && blocks[0].t < now-3) blocks.shift();
      }
      let sM=0,nM=0,sS=0,nS=0;
      for(const b of blocks){ if(b.t>=now-0.4){sM+=b.p;nM++;} sS+=b.p; nS++; }
      const M=nM?lufs(sM/nM):-70, S=nS?lufs(sS/nS):-70;
      if(playing && now-lastG>=0.1){ lastG=now; if(nM){ gate.push(sM/nM); if(gate.length>36000) gate.shift(); } recompInteg(); }
      if(playing && now-lastH>=0.1){ lastH=now; histM.push(M); histS.push(S); histI.push(integ);
        if(histM.length>600){ histM.shift(); histS.shift(); histI.shift(); } }
      const series=[]; if(histOn.M)series.push({d:histM,c:'#8a96a6'}); if(histOn.S)series.push({d:histS,c:'#4fc3f7'}); if(histOn.I)series.push({d:histI,c:'#ffb74d'});
      drawLufs(cv, series, M, S, integ, target);
    }
  };
  return fx;
}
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
function addEffect(type){
  ensureCtx();
  if(!canAdd(type)) return;          // enforce per-type (3) and total (10) caps
  const fx=FACTORY[type]();
  fx.id=nextId++; fx.bypass=false;
  fx.controls.forEach(c=>c.apply(c.value));   // initialise node values
  effects.push(fx);
  renderChain(); rebuild();
}
function removeEffect(id){ const i=effects.findIndex(e=>e.id===id); if(i<0)return; effects.splice(i,1); renderChain(); rebuild(); }
function moveEffect(id,dir){ const i=effects.findIndex(e=>e.id===id); const j=i+dir;
  if(j<0||j>=effects.length)return; [effects[i],effects[j]]=[effects[j],effects[i]]; renderChain(); rebuild(); }
function toggleBypass(id){ const e=effects.find(x=>x.id===id); if(e){e.bypass=!e.bypass; renderChain(); rebuild();} }

function renderChain(){
  updatePalette();                   // grey out palette buttons that are at their limit
  const root=$('chain'); root.innerHTML='';
  if(!effects.length){ const d=document.createElement('div'); d.className='empty';
    d.textContent='Chain is empty — add effects below. Signal passes straight through to the master.'; root.appendChild(d); return; }
  effects.forEach((e,i)=>{
    if(i>0){ const a=document.createElement('div'); a.className='arrow'; a.textContent='▼'; root.appendChild(a); }
    root.appendChild(buildCard(e,i));
  });
  if(ctx&&!playing) drawAll();
}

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

// ============================================================ transport
function startSource(off){
  source=ctx.createBufferSource(); source.buffer=buffer; source.loop=$('loop').checked;
  source.connect(inputBus);
  source.onended=()=>{ if(playing && !source.loop) stop(); };
  source.start(0, off); startCtxTime=ctx.currentTime; startOffset=off;
}
function play(){ if(!buffer) return; ensureCtx(); if(ctx.state==='suspended')ctx.resume(); if(playing)return;
  rebuild(); startSource(startOffset % buffer.duration); playing=true; setPlayBtn(true); tick(); }
function pause(){ if(!playing)return; startOffset=pos(); source.onended=null; source.stop(); source=null; playing=false; setPlayBtn(false); }
function stop(){ if(source){source.onended=null; try{source.stop();}catch(_){} source=null;} playing=false; startOffset=0;
  setPlayBtn(false); updateSeek(0); cancelAnimationFrame(rafId); drawAll(); }
function pos(){ if(!buffer)return 0; if(!playing)return startOffset; let p=startOffset+(ctx.currentTime-startCtxTime);
  if(source&&source.loop)p%=buffer.duration; return Math.min(p,buffer.duration); }

let seeking=false;
function updateSeek(t){ if(!buffer)return; if(!seeking)$('seek').value=Math.round(t/buffer.duration*1000)||0;
  $('time').textContent=fmtT(t)+' / '+fmtT(buffer.duration); }

// ============================================================ render loop
function tick(){ if(playing&&!seeking)updateSeek(pos()); drawAll(); rafId=requestAnimationFrame(tick); }
function drawAll(){ drawSpec(); drawMeters(); effects.forEach(e=>e.frame&&e.frame()); }

const specBuf=new Float32Array(2048);
const eqRtaBuf=new Float32Array(2048);
const compBuf=new Float32Array(1024);
function drawSpec(){
  const cv=$('spec'), g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const fs=ctx?ctx.sampleRate:48000, fmin=20, fmax=fs/2;
  const xOf=fr=>log10(fr/fmin)/log10(fmax/fmin)*w;
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  [100,1000,10000].forEach(fr=>{ if(fr>fmax)return; const x=xOf(fr); g.beginPath();g.moveTo(x,0);g.lineTo(x,h-11);g.stroke();
    g.fillText(fr>=1000?(fr/1000)+'k':fr,x+2,h-2); });
  if(!ctx||!playing)return;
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
  const L=playing?read(anL):0, R=playing?read(anR):0;
  pkL=Math.max(L,pkL*0.92); pkR=Math.max(R,pkR*0.92);
  const map=p=>{ const db=20*log10(p+1e-9); return {w:clamp((db+60)/60*100,0,100), db}; };
  const a=map(pkL), b=map(pkR);
  $('mL').style.width=a.w+'%'; $('mR').style.width=b.w+'%';
  $('dbL').textContent=a.db<-59?'-∞':a.db.toFixed(1);
  $('dbR').textContent=b.db<-59?'-∞':b.db.toFixed(1);
}

// ============================================================ file load
async function loadFile(file){
  ensureCtx();
  const fi=$('fileinfo'); fi.style.display='block'; fi.innerHTML='Decoding <span class="filename">'+esc(file.name)+'</span> …';
  try{
    const buf=await ctx.decodeAudioData(await file.arrayBuffer());
    if(playing)stop();
    buffer=buf; startOffset=0;
    fi.innerHTML='<span class="filename">'+esc(file.name)+'</span> · '+buf.numberOfChannels+' ch · '+buf.sampleRate.toLocaleString()+' Hz · '+fmtT(buf.duration);
    ['play','stop','seek'].forEach(id=>$(id).disabled=false);
    updateSeek(0); drawAll();
  }catch(err){ fi.innerHTML='<span style="color:var(--bad)">Could not decode this file.</span> '+esc(String(err.message||err)); }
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
// A synthetic burst (quiet → loud above threshold → quiet) pushed through the SAME gain-computer +
// attack/hold/release ballistics the audio uses — so the graph always responds to the controls,
// playing or not, and visibly shows the attack ramp, the hold plateau, and the release tail.
function drawCompTime(cv,comp,makeup,relSec,holdSec){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const xOf=i=>i/(w-1)*w;
  const T=comp.threshold.value, R=comp.ratio.value, W=comp.knee.value, atk=comp.attack.value, mk=20*log10(makeup.gain.value+1e-9);
  // test burst: quiet baseline, a loud sustain above threshold, then back to quiet.
  const loudDb=-1, quietDb=-24;
  const grQuiet=Math.max(0, quietDb-compCurve(quietDb,T,R,W));   // resting reduction; the envelope starts settled here
  // professional ballistics: a one-pole exponential drives the reduction toward the target at each instant.
  // attack & release are time CONSTANTS — ~63% of the step in one time, ~99% after ~5× — exactly how analog
  // and most digital comp gear (and the native DynamicsCompressor) behave. Hold pins release to its 1 s max.
  const aShow=Math.max(atk*5,.006), rShow=holdSec+Math.max(relSec*5,.008), pad=Math.max(.004,(aShow+rShow)*.04);
  const totalT=clamp(pad+aShow+rShow+pad, .03, 6), jumpT=pad, dropT=pad+aShow, relT=dropT+holdSec;
  // simulate the gain-reduction envelope, one step per pixel
  const N=w, dt=totalT/N, inA=new Float32Array(N), outA=new Float32Array(N);
  let grC=grQuiet, holdUntil=-1;
  for(let i=0;i<N;i++){
    const t=i*dt, inDb=(t<jumpT||t>=dropT)?quietDb:loudDb;
    const targetGR=Math.max(0, inDb-compCurve(inDb,T,R,W));
    if(targetGR>=grC) holdUntil=t+holdSec;                    // re-arm while the reduction is rising/at target; start the countdown the moment it would fall
    const tau = targetGR>grC ? atk : (t<holdUntil ? 1 : relSec);   // attack rising, release falling; hold pins release to 1 s
    grC += (targetGR-grC) * (tau>0 ? 1-Math.exp(-dt/tau) : 1);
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
  // phase boundaries: attack start + signal drop (hold start)
  g.strokeStyle='rgba(120,132,148,.22)';
  [jumpT,dropT].forEach(tt=>{ const x=tt/totalT*w; g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); });
  // dedicated hold → release divider (only when there is a hold window)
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

// ============================================================ limiter transfer curve (brickwall: 1:1 up to the ceiling, then flat)
function drawLimiter(cv,lim,inDb){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const lo=-60, hi=0, sp=hi-lo;
  const xOf=db=>(db-lo)/sp*w, yOf=db=>h-(db-lo)/sp*h;
  const T=lim.threshold.value, R=lim.ratio.value, W=lim.knee.value;
  // grid + axis labels
  g.strokeStyle='#1c232d'; g.fillStyle='#5b6675'; g.font='9px system-ui'; g.lineWidth=1;
  for(let d=-48;d<0;d+=12){ const x=xOf(d); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); const y=yOf(d); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); }
  g.fillText('input →',w-42,h-3); g.save(); g.translate(9,40); g.rotate(-Math.PI/2); g.fillText('output →',0,0); g.restore();
  // "limited" zone — output can never rise above the ceiling
  g.fillStyle='rgba(239,83,80,0.07)'; g.fillRect(0,0,w,yOf(T));
  // 1:1 diagonal (no-limiting reference)
  g.strokeStyle='#3a4654'; g.setLineDash([4,4]); g.beginPath(); g.moveTo(xOf(lo),yOf(lo)); g.lineTo(xOf(hi),yOf(hi)); g.stroke(); g.setLineDash([]);
  // ceiling line (the brickwall cap)
  g.strokeStyle='rgba(239,83,80,.5)'; g.setLineDash([5,3]); g.beginPath(); g.moveTo(0,yOf(T)); g.lineTo(w,yOf(T)); g.stroke(); g.setLineDash([]);
  g.fillStyle='rgba(239,83,80,.85)'; g.fillText('ceiling', 3, yOf(T)-3);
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
  const env=t=> (build>0? Math.min(1,t/build):1) * Math.pow(Math.max(0,1-t/T),dec); // build-up × decay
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
  g.fillText(T.toFixed(2)+' s decay'+(pre>0?'  ·  '+Math.round(pre*1000)+' ms pre':'')+(build>0?'  ·  '+Math.round(build*1000)+' ms build':''), 6, 12);
}
// reverb wet-tone response: low cut (HPF) × high cut (LPF) × an approx HF-damp high rolloff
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
  const dAmt=damp/100, dampMag=fr=>1 - dAmt*clamp(Math.log2(fr/1000)/Math.log2(12000/1000),0,1);  // tail darkening (approx)
  g.beginPath();
  for(let i=0;i<N;i++){ const mag=(loOn?m1[i]:1)*(hiOn?m2[i]:1)*dampMag(freqs[i]), x=xOf(freqs[i]), y=yOf(20*log10(mag+1e-9)); i?g.lineTo(x,y):g.moveTo(x,y); }
  g.strokeStyle='#b388ff'; g.lineWidth=1.7; g.stroke();
  g.lineTo(xOf(freqs[N-1]),h); g.lineTo(xOf(freqs[0]),h); g.closePath();
  g.fillStyle='rgba(179,136,255,0.16)'; g.fill();
  g.fillStyle='#8a96a6'; g.fillText('wet tone'+(dAmt>0?' · +HF damp':''), 6, 12);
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

// ============================================================ saturator transfer curve (the exact waveshaper curve)
function drawSaturator(cv,curve,pk){
  const g=cv.getContext('2d'), w=cv.width, h=cv.height; g.clearRect(0,0,w,h);
  const xOf=x=>(x+1)/2*w, yOf=y=>h-(y+1)/2*h;       // -1..1 -> px
  g.strokeStyle='#1c232d'; g.lineWidth=1;
  for(let v=-1;v<=1.001;v+=0.5){ const x=xOf(v); g.beginPath();g.moveTo(x,0);g.lineTo(x,h);g.stroke(); const y=yOf(v); g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke(); }
  g.fillStyle='#5b6675'; g.font='9px system-ui'; g.fillText('input →',w-44,h-4); g.save(); g.translate(9,44); g.rotate(-Math.PI/2); g.fillText('output →',0,0); g.restore();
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
      if(buf[i]>=peaks[i]){ peaks[i]=buf[i]; peakHold[i]=HOLD; }            // new peak: latch and arm the hold timer
      else if((peakHold[i]-=dt)<=0){ peakHold[i]=0; peaks[i]-=FALL*dt; }   // hold elapsed: decay
    }
    g.strokeStyle='rgba(255,202,40,.9)'; g.lineWidth=1; g.beginPath(); trace(i=> peaks[i]<floor? null : yOf(tdb(peaks[i],i*fs/an.fftSize))); g.stroke(); }
  // cursor: vertical line + dot + freq/level readout
  if(cursorX!=null){ const fr=fmin*Math.pow(fmax/fmin,clamp(cursorX/w,0,1)), bin=clamp(Math.round(fr*an.fftSize/fs),0,bins-1), db=buf[bin];
    const xx=Math.round(cursorX)+0.5; g.strokeStyle='rgba(255,255,255,.55)'; g.lineWidth=1; g.beginPath(); g.moveTo(xx,0); g.lineTo(xx,h); g.stroke();
    g.fillStyle='#fff'; g.beginPath(); g.arc(xOf(fr),yOf(tdb(db,fr)),3,0,7); g.fill();
    const t=(fr>=1000?(fr/1000).toFixed(2)+' kHz':Math.round(fr)+' Hz')+'  ·  '+(isFinite(db)?db.toFixed(1):'-∞')+' dB';
    g.font='bold 11px system-ui'; const tw=g.measureText(t).width, tx=clamp(cursorX+6,2,w-tw-6);
    g.fillStyle='rgba(0,0,0,.72)'; g.fillRect(tx-4,4,tw+8,15); g.fillStyle='#fff'; g.fillText(t,tx,15); }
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
  items.forEach(([t,label])=>{ const b=document.createElement('button'); b.innerHTML='<b>+</b>'+label; b.onclick=()=>addEffect(t); rowEl.appendChild(b); paletteBtns[t]=b; });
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
$('clear').onclick=()=>{ effects.length=0; renderChain(); rebuild(); };

// file
$('drop').onclick=()=>$('file').click();
$('file').onchange=()=>{ if($('file').files[0])loadFile($('file').files[0]); };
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

// keys
addEventListener('keydown',e=>{ if(e.target.tagName==='INPUT'&&e.target.type!=='range')return;
  if(e.code==='Space'){e.preventDefault(); if(buffer)playing?pause():play();}
  else if(e.key==='l'||e.key==='L'){ $('loop').checked=!$('loop').checked; $('loop').onchange(); } });

// boot: a sensible starting chain
ensureCtx();
setPlayBtn(false);            // swap the static ▶ glyph for the SVG icon
addEffect('eq'); addEffect('comp'); addEffect('limiter');
drawAll();
