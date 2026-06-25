"use strict";

// Rectified-mean → peak calibration. Lowpassing |x| yields the average of the rectified
// signal (2/π·peak for a sine); scaling by π/2 restores the peak, so detector thresholds
// read in true peak dBFS for tonal/in-band content. Shared by the dynamics engine (gate /
// expander) and the de-esser so their thresholds are calibrated consistently. The detector
// is still an averaging type, so broadband/percussive material reads below true peak by its
// crest factor — expected behaviour for an RMS-style detector.
const RECT2PEAK = Math.PI/2;

// ============================================================ effect factories
// each returns {type,title,input,output,controls,[buildBody(el)|mount(el)],[frame()]}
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
    if(isPass(b.mode)){ n.type=b.mode==='hp'?'highpass':'lowpass'; setParamSmooth(n.frequency,b.enabled?b.freq:(b.mode==='hp'?10:22050)); setParamSmooth(n.Q,b.q); }
    else { n.type=b.mode==='shelf'?b.shelfType:'peaking'; setParamSmooth(n.frequency,b.freq); setParamSmooth(n.Q,b.q); setParamSmooth(n.gain,b.enabled?b.gain:0); }
  };
  const setEnabled=(b,on)=>{ b.enabled=on; applyBand(b); };
  const cycleMode=b=>{ b.mode=b.modes[(b.modes.indexOf(b.mode)+1)%b.modes.length]; applyBand(b); };
  // shelf: no Q · hp/lp: no gain · bell: both — dim+disable the N/A control (kept visible), like the modulator
  const dimCtrl=(c,na)=>{ if(c._wrap){ c._wrap.style.opacity=na?0.4:1; if(c._input)c._input.disabled=na; } };
  const updateVis=b=>{ dimCtrl(b.gc, isPass(b.mode)); dimCtrl(b.qc, b.mode==='shelf');
    if(b.invBtn) b.invBtn.disabled=isPass(b.mode); };   // nothing to invert when the band is a hp/lp cut filter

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
      b.freq=clamp(s[1],b.fc.min,b.fc.max); b.fc.value=b.freq;   // clamp to each band's range so the slider can't desync from the node
      b.gain=clamp(s[2],b.gc.min,b.gc.max); b.gc.value=b.gain;
      b.q   =clamp(s[3],b.qc.min,b.qc.max); b.qc.value=b.q;
      applyBand(b);
    });
    // rebuild only THIS card's body (not the whole rack) so band buttons / sliders / visibility
    // match — leaves every other card's canvas (e.g. the Spectrogram's scrolling history) intact
    if(bodyEl){ bodyEl.innerHTML=''; fx.buildBody(bodyEl); }
    if(!playing) drawAll();
  };

  const outTrim=ctrl('Output',-12,12,.5,0, f.db, v=>setParamSmooth(output.gain,Math.pow(10,v/20)));   // overall trim to offset boosts
  let cv=null, bodyEl=null;
  const fx={type:'eq', title:'Parametric EQ', input, output, bands, rta, rtaOn:true,
    controls: [...bands.flatMap(b=>b.controls), outTrim],    // flattened, for init
    buildBody(el){
      bodyEl=el;                 // remembered so applyPreset can re-render just this card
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
        col.style.borderColor=b.color+'66'; col.style.background=b.color+'12';   // tint the box in the band's own colour so the slider→channel link is obvious
        const hd=document.createElement('div'); hd.className='eqcolh';
        const nm=document.createElement('span'); nm.className='bn'; nm.textContent=b.name; nm.style.color=b.color; hd.append(nm);
        const gap=document.createElement('span'); gap.style.flex='1'; hd.append(gap);
        // invert: flip the sign of this band's gain (N/A for hp/lp cuts — disabled by updateVis)
        const inv=document.createElement('button'); inv.className='bandbtn'; inv.textContent='±'; inv.title='Invert this band’s gain';
        inv.onclick=()=>{ setCtrl(b.gc, clamp(-b.gain, b.gc.min, b.gc.max)); if(!playing)drawAll(); };
        b.invBtn=inv; hd.append(inv);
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
    frame(){ if(cv) drawEQ(cv,bands,fx); },
    // band shape (shelf/bell/hp/lp) and on/off aren't slider controls, so carry them for share links
    serialize:()=>({ bm:bands.map(b=>b.mode), be:bands.map(b=>b.enabled?1:0), rta:fx.rtaOn?1:0 }),
    restore(o){ if(!o)return;
      bands.forEach((b,i)=>{ if(o.bm && b.modes.includes(o.bm[i])) b.mode=o.bm[i];
        if(o.be) b.enabled=!!o.be[i]; applyBand(b); });
      if('rta' in o) fx.rtaOn=!!o.rta; }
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
  const useWk = workletMode && workletReady;                        // AudioWorklet Mode: real attack/hold/release ballistics
  const comp = useWk ? createDynNode('compressor') : ctx.createDynamicsCompressor();
  const makeup=ctx.createGain();
  const autoComp=ctx.createGain();                                  // cancels the NATIVE node's automatic makeup (the worklet has none, so this stays unity)
  const inTap=ctx.createAnalyser(); inTap.fftSize=1024;
  input.connect(inTap); input.connect(comp); comp.connect(autoComp); autoComp.connect(makeup); makeup.connect(output);
  let cv=null, tcv=null, bar=null, dbEl=null, inDb=-120, lastT=0;   // inDb = ballistic operating-point level (attack/release smoothed)
  // Hold is implemented with the longest release the native compressor exposes while
  // the hold window is armed. When it ends, the selected release takes over again.
  let thresholdDb=-10, kneeDb=6, relSec=.120, holdSec=0, holdUntil=0, activeRelease=comp.release.value;
  const setRelease=v=>{ if(Math.abs(v-activeRelease)<1e-6)return; activeRelease=v; setParamSmooth(comp.release,v,.004); };
  // cancel the node's automatic makeup so Makeup=0 is unity (pure attenuation, matching the graph & pro gear);
  // re-measure when threshold/ratio/knee change (debounced — the makeup depends only on those three).
  let calibT=null;
  const calibrate=()=>measureCompMakeup(comp.threshold.value,comp.ratio.value,comp.knee.value)
    .then(am=>autoComp.gain.setTargetAtTime(1/am, ctx.currentTime, .02)).catch(()=>{});
  // the worklet compressor already applies pure attenuation (no automatic makeup), so calibration is a no-op there
  const scheduleCalib = useWk ? ()=>{} : (()=>{ if(calibT)clearTimeout(calibT); calibT=setTimeout(calibrate,60); });
  const fx={type:'comp', title:'Compressor', input, output, comp,
    controls:[
      ctrl('Threshold',-60,0,.5,-10, f.db, v=>{thresholdDb=v; setParamSmooth(comp.threshold,v); scheduleCalib();}),
      ctrl('Ratio',1,20,.1,4, f.x, v=>{setParamSmooth(comp.ratio,v); scheduleCalib();}),
      ctrl('Knee',0,40,.5,6, v=>v.toFixed(0)+' dB', v=>{kneeDb=v; setParamSmooth(comp.knee,v); scheduleCalib();}),
      ctrl('Attack',0,200,1,5, f.ms, v=>setParamSmooth(comp.attack,v/1000)),
      ctrl('Hold',0,300,1,0, f.ms, v=>{ holdSec=v/1000; if(useWk) setParamSmooth(comp.hold,v/1000); }),
      ctrl('Release',10,1000,1,120, f.ms, v=>{ relSec=v/1000; if(useWk) setParamSmooth(comp.release,v/1000); else if(ctx.currentTime>=holdUntil)setRelease(relSec); }),
      ctrl('Makeup',0,24,.5,0, f.db, v=>setParamSmooth(makeup.gain,Math.pow(10,v/20))),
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
      tl.textContent='Time domain · modeled step response · shaded = gain reduction (attack · hold · release)';
      el.appendChild(tl);
      tcv=document.createElement('canvas'); tcv.width=600; tcv.height=130; el.appendChild(tcv);
    },
    frame(){
      inTap.getFloatTimeDomainData(compBuf); let p=0; for(let i=0;i<compBuf.length;i++){const a=Math.abs(compBuf[i]); if(a>p)p=a;}
      const target = playing ? 20*log10(p+1e-9) : -120;
      const now=ctx.currentTime, dt=clamp(now-lastT,0,0.1); lastT=now;
      // Native mode emulates Hold by stretching the release to the node's 1 s maximum while the
      // window is armed; AudioWorklet mode does a true sample-accurate hold inside the processor.
      if(!useWk){
        if(playing && holdSec>0 && target>thresholdDb-kneeDb/2) holdUntil=now+holdSec;
        const holding=playing && holdSec>0 && now<holdUntil;
        setRelease(holding?1:relSec);
      }
      // Move the operating point with the compressor's own ballistics instead of the raw amplitude:
      // a one-pole follower using attack when the level rises and the active release when it falls.
      const tau = target>inDb ? comp.attack.value : (useWk ? comp.release.value : activeRelease);
      inDb += (target-inDb) * (tau>0 ? 1-Math.exp(-dt/tau) : 1);
      const gr=-comp.reduction;
      if(bar){ bar.style.width=clamp(gr/24*100,0,100)+'%'; dbEl.textContent=gr<0.1?'0 dB':'-'+gr.toFixed(1)+' dB'; }
      if(cv) drawComp(cv,comp,makeup,inDb);
      if(tcv) drawCompTime(tcv,comp,makeup,relSec,holdSec,useWk);
    }
  };
  return fx;
}

function makeDeess(){
  // Native dynamic-notch de-esser. This is deliberately labelled as a dynamic EQ
  // rather than pretending to be a conventional split-band/wideband de-esser.
  //   a peaking filter on the sibilance band whose cut is driven *down* by a side-chain
  //   envelope of that same band — so ONLY the sibilance ducks (not the whole signal), and
  //   the notch you hear is exactly the notch the graph draws (it renders this very filter).
  const input=ctx.createGain(), output=ctx.createGain();
  const peak=ctx.createBiquadFilter(); peak.type='peaking'; peak.Q.value=1.6; peak.gain.value=0;
  input.connect(peak); peak.connect(output);                  // main path: the dynamic notch

  // ---- side-chain detector on the sibilance band -> drives peak.gain (the cut, in dB) ----
  const useWk = workletMode && workletReady;                  // AudioWorklet Mode: real sidechain ballistics
  const bp=ctx.createBiquadFilter(); bp.type='bandpass'; bp.Q.value=1.6;
  input.connect(bp);
  let thDb=-34, ratio=6, maxCut=24;                           // also read by the visualizer
  const NS=2048, sc=new Float32Array(NS);
  let rect, det, env, shaper, wk;
  const buildCurve=()=>{ if(useWk) return;                    // worklet evaluates this cut curve per-sample
    for(let i=0;i<NS;i++){
      const amp=Math.abs(i/(NS-1)*2-1), dB=20*log10(Math.max(1e-6,amp)), x=dB-thDb;
      sc[i]= x>0 ? -clamp((1-1/ratio)*x, 0, maxCut) : 0;       // above threshold: cut grows with the excess
    } shaper.curve=sc; };
  const cutTap=ctx.createAnalyser(); cutTap.fftSize=256;       // live cut (dB), for meter + graph
  const cutBuf=new Float32Array(cutTap.fftSize);
  if(useWk){
    wk=createDynNode('deesser'); wk.knee.value=0; wk.ratio.value=ratio; wk.threshold.value=thDb; wk.range.value=-maxCut;
    bp.connect(wk); wk.connect(peak.gain); wk.connect(cutTap); // worklet emits the cut (dB) straight onto the peaking gain
  } else {
    rect=ctx.createWaveShaper(); rect.oversample='none';
    const NR=2048, rc=new Float32Array(NR); for(let i=0;i<NR;i++) rc[i]=Math.abs(i/(NR-1)*2-1); rect.curve=rc;  // |x|
    det=ctx.createGain(); det.gain.value=RECT2PEAK;            // rectified-mean → peak (bandpass passband is unity-gain)
    env=ctx.createBiquadFilter(); env.type='lowpass'; env.Q.value=0.6; env.frequency.value=20;  // ~8 ms envelope
    shaper=ctx.createWaveShaper(); shaper.oversample='none';
    bp.connect(rect); rect.connect(det); det.connect(env);
    buildCurve();
    env.connect(shaper); shaper.connect(peak.gain);           // modulate the peaking gain (0 dB at rest)
    shaper.connect(cutTap);
  }
  const viz=ctx.createBiquadFilter(); viz.type='peaking'; viz.Q.value=1.6;   // off-graph twin of peak, drawn by drawDeess

  const setFreq=v=>{ setParamSmooth(peak.frequency,v); setParamSmooth(bp.frequency,v); };
  const setWidth=v=>{ setParamSmooth(peak.Q,v); setParamSmooth(bp.Q,v); viz.Q.value=v; };
  const setReact=ms=>{ if(useWk){ const t=ms/1000; setParamSmooth(wk.attack,t); setParamSmooth(wk.release,t); }   // symmetric (ducking == recovery)
                       else setParamSmooth(env.frequency,clamp(1000/(2*Math.PI*ms),1,500)); };   // native detector smoothing; 1 Hz floor
  // de-essing is downward compression on the band, so the mapping is direct: Attack = ducking onset, Release = recovery
  const setAttack =ms=>{ if(useWk) setParamSmooth(wk.attack ,ms/1000); };
  const setRelease=ms=>{ if(useWk) setParamSmooth(wk.release,ms/1000); };
  let cv=null, bar=null, dbEl=null;
  const fx={type:'deess', title:'De-esser', input, output,
    controls:[
      ctrl('Frequency',2000,12000,10,6500, f.hz, setFreq),
      ctrl('Band Q',0.5,4,.1,1.6, f.q, setWidth),
      ctrl('Detector threshold',-60,0,.5,thDb, f.db, v=>{thDb=v; if(useWk)setParamSmooth(wk.threshold,v); else buildCurve();}),
      ctrl('Ratio',1,20,.1,ratio, f.x, v=>{ratio=v; if(useWk)setParamSmooth(wk.ratio,v); else buildCurve();}),
      ctrl('Range',3,30,1,24, v=>v+' dB', v=>{maxCut=v; if(useWk)setParamSmooth(wk.range,-v); else buildCurve();}),  // max attenuation depth
      ...(useWk
        ? [ ctrl('Attack',1,100,1,8, f.ms, setAttack),     // ducking onset
            ctrl('Release',5,300,1,8, f.ms, setRelease) ]  // recovery
        : [ ctrl('Response',2,160,1,8, f.ms, setReact) ]), // native: one symmetric detector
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
      if(bar){ bar.style.width=clamp(gr/maxCut*100,0,100)+'%'; dbEl.textContent=gr<0.1?'0 dB':'-'+gr.toFixed(1)+' dB'; }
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
  const setMix=v=>{ setParamSmooth(wet.gain,v/100); setParamSmooth(dry.gain,1-v/100); };
  const C=343; // speed of sound (m/s) for ms↔meter conversion
  let unit='ms', cv=null, bpmOut=null;
  const timeCtrl=ctrl('Time',5,2000,1,320, v=> unit==='ms'? f.ms(v) : (v/1000*C).toFixed(2)+' m', v=>setParamSmooth(dl.delayTime,v/1000));
  const fx={type:'delay', title:'Delay', input, output,
    controls:[
      timeCtrl,
      ctrl('Feedback',0,95,1,35, f.pct, v=>setParamSmooth(fbGain.gain,v/100)),
      ctrl('High cut',500,18000,10,12000, f.hz, v=>setParamSmooth(tone.frequency,v)),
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
  // The generated IR has controlled energy, so do not let browser normalization alter
  // level or tone whenever its duration/diffusion changes.
  convA.normalize=false; convB.normalize=false;
  const gA=ctx.createGain(), gB=ctx.createGain(); gA.gain.value=1; gB.gain.value=0; let active='A';   // two IRs crossfaded so changes don't reset the tail
  // wet tone: low cut (HPF) + high cut (LPF) shape the tail before the width stage
  const loCut=ctx.createBiquadFilter(); loCut.type='highpass'; loCut.frequency.value=20; loCut.Q.value=0.7;
  const hiCut=ctx.createBiquadFilter(); hiCut.type='lowpass';  hiCut.frequency.value=20000; hiCut.Q.value=0.7;
  // Disconnected twins keep the displayed response at the selected target while the
  // audible filters glide there over a short click-free AudioParam ramp.
  const vizLoCut=ctx.createBiquadFilter(), vizHiCut=ctx.createBiquadFilter();
  vizLoCut.type='highpass'; vizLoCut.frequency.value=20; vizLoCut.Q.value=.7;
  vizHiCut.type='lowpass'; vizHiCut.frequency.value=20000; vizHiCut.Q.value=.7;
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
  // Diffusion is reflection density via deterministic velvet noise: high % packs many
  // reflections per second, low % spaces them out. A stable hash keeps the room character
  // repeatable across every regeneration.
  const noise=(cell,ch,salt=0)=>{
    let x=(cell*0x9e3779b1+ch*0x85ebca6b+salt*0xc2b2ae35+0x27d4eb2d)>>>0;
    x^=x>>>16; x=Math.imul(x,0x7feb352d); x^=x>>>15; x=Math.imul(x,0x846ca68b); x^=x>>>16;
    return (x>>>0)/4294967296;
  };
  const genIR=(secs,decay,buildP,diffP,damp)=>{
    const rate=ctx.sampleRate, len=Math.max(1,Math.floor(secs*rate)), build=Math.max(1,Math.floor(buildTime(buildP)*rate));
    const buf=ctx.createBuffer(2,len,rate), dAmt=damp/100;
    const Tmax=Math.max(2,Math.round(rate*0.012));                          // sparsest grid ≈ 12 ms between reflections
    const Td=Math.max(1,Math.round(Math.pow(Tmax,1-diffP/100))), amp=Math.sqrt(Td);  // grid spacing: 1 (dense) .. Tmax (sparse)
    for(let ch=0;ch<2;ch++){ const d=buf.getChannelData(ch); let lp=0, energy=0;
      for(let cell=0; cell*Td<len; cell++){ const pos=cell*Td + (Td>1?Math.floor(noise(cell,ch)*Td):0); if(pos<len) d[pos]=(noise(cell,ch,1)<.5?-1:1)*amp; }
      for(let i=0;i<len;i++){
        const t=i/rate, progress=i/Math.max(1,len-1);
        let v=d[i];
        if(dAmt){ const cutoff=18000*Math.pow(1500/18000,dAmt*progress), a=1-Math.exp(-2*Math.PI*cutoff/rate); lp+=(v-lp)*a; v=lp; }
        const bu=Math.min(1,i/build), tail=Math.pow(10,-3*Math.pow(t/secs,decay)); // -60 dB at T60
        d[i]=v*bu*tail; energy+=d[i]*d[i];
      }
      const scale=Math.sqrt(.5/Math.max(energy,1e-12));
      for(let i=0;i<len;i++) d[i]*=scale;
    }
    const idle = active==='A'?convB:convA, idleG = active==='A'?gB:gA, actG = active==='A'?gA:gB;
    idle.buffer = buf;
    const X=0.06;                                              // 60 ms crossfade to the new IR (old tail rings through it)
    setParamSmooth(idleG.gain,1,X); setParamSmooth(actG.gain,0,X);
    active = active==='A'?'B':'A';
  };
  let secs=2.2, decay=3, bld=30, dif=70, damp=0;   // T60, tail curve, build-up, diffusion, HF damp
  genIR(secs,decay,bld,dif,damp);
  // equal-power crossfade: the wet tail is decorrelated from dry, so power adds as √(a²+b²) — a linear
  // blend would drop the level (≈−3 dB mid-mix). sin/cos keeps perceived level ~constant.
  const setMix=v=>{ const x=v/100*Math.PI/2; setParamSmooth(wet.gain,Math.sin(x)); setParamSmooth(dry.gain,Math.cos(x)); };
  setMix(28);
  // named controls so presets can drive them
  const cDec=ctrl('T60',0.2,6,.1,secs, f.s, v=>{secs=v;}, v=>genIR(secs,decay,bld,dif,damp));
  const cDmp=ctrl('Tail curve',1,8,.1,decay, v=>v.toFixed(1), v=>{decay=v;}, v=>genIR(secs,decay,bld,dif,damp));
  const cHFD=ctrl('HF Damp',0,100,1,damp, f.pct, v=>{damp=v;}, v=>genIR(secs,decay,bld,dif,damp));   // highs decay faster (baked into IR)
  const cBld=ctrl('Build-up',0,100,1,bld, f.pct, v=>{bld=v;}, v=>genIR(secs,decay,bld,dif,damp));     // onset ramp time (higher = slower swell)
  const cDif=ctrl('Diffusion',0,100,1,dif, f.pct, v=>{dif=v;}, v=>genIR(secs,decay,bld,dif,damp));     // reflection density (higher = smoother)
  const cPre=ctrl('Pre-delay',0,200,1,15, f.ms, v=>setParamSmooth(pre.delayTime,v/1000));
  const cLoC=ctrl('Low cut',20,500,1,20, v=> v<=20?'off':f.hz(v), v=>{ setParamSmooth(loCut.frequency,v); vizLoCut.frequency.value=v; });
  const cHiC=ctrl('High cut',2000,20000,10,20000, v=> v>=20000?'off':f.hz(v), v=>{ setParamSmooth(hiCut.frequency,v); vizHiCut.frequency.value=v; });
  const cWid=ctrl('Width',0,200,1,100, f.pct, v=>setParamSmooth(wsideW.gain,v/100));
  const cMix=ctrl('Mix',0,100,1,28, f.pct, setMix);
  const PRESETS=[
    {name:'Ambience',  t60:.5, tail:5.0, damp:25, build:65, diffusion:55, pre:3,  low:20,  high:18000, width:100, mix:16},
    {name:'Room',      t60:.9, tail:4.0, damp:30, build:40, diffusion:70, pre:8,  low:70,  high:16000, width:100, mix:22},
    {name:'Plate',     t60:1.8,tail:1.6, damp:15, build:8,  diffusion:96, pre:4,  low:120, high:14000, width:120, mix:30},
    {name:'Hall',      t60:2.8,tail:2.6, damp:45, build:22, diffusion:85, pre:24, low:50,  high:12000, width:130, mix:30},
    {name:'Cathedral', t60:5.2,tail:2.2, damp:65, build:30, diffusion:80, pre:45, low:45,  high:9000,  width:150, mix:36},
  ];
  const applyPreset=p=>{
    setCtrl(cDec,p.t60); setCtrl(cDmp,p.tail); setCtrl(cHFD,p.damp); setCtrl(cBld,p.build); setCtrl(cDif,p.diffusion);
    setCtrl(cPre,p.pre); setCtrl(cLoC,p.low); setCtrl(cHiC,p.high); setCtrl(cWid,p.width); setCtrl(cMix,p.mix);
    genIR(secs,decay,bld,dif,damp);     // one regen after all values are set
    if(!playing) drawAll();
  };
  let cv=null, cv2=null, cv3=null;
  const fx={type:'reverb', title:'Reverb', input, output,
    controls:[cDec,cDmp,cHFD,cBld,cDif,cPre,cLoC,cHiC,cWid,cMix],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar'; bar.style.flexWrap='wrap';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent='Presets'; bar.appendChild(lbl);
      PRESETS.forEach(p=>{ const b=document.createElement('button'); b.className='bandbtn'; b.textContent=p.name; b.onclick=()=>applyPreset(p); bar.appendChild(b); });
      el.appendChild(bar);
      const tlbl=document.createElement('div'); tlbl.className='sub'; tlbl.style.margin='10px 0 4px'; tlbl.textContent='T60 envelope — build-up · tail curve · diffusion texture'; el.appendChild(tlbl);
      cv=document.createElement('canvas'); cv.width=600; cv.height=120; el.appendChild(cv);
      const flbl=document.createElement('div'); flbl.className='sub'; flbl.style.margin='10px 0 4px'; flbl.textContent='Wet tone — low/high cut · HF Damp'; el.appendChild(flbl);
      cv2=document.createElement('canvas'); cv2.width=600; cv2.height=110; el.appendChild(cv2);
      const wlbl=document.createElement('div'); wlbl.className='sub'; wlbl.style.margin='10px 0 4px'; wlbl.textContent='Stereo width'; el.appendChild(wlbl);
      cv3=document.createElement('canvas'); cv3.width=600; cv3.height=30; el.appendChild(cv3);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c)));
      el.appendChild(grid);
    },
    frame(){
      if(cv) drawReverb(cv, pre.delayTime.value, secs, decay, buildTime(bld), dif);
      if(cv2) drawReverbFreq(cv2, vizLoCut, vizHiCut, damp);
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
      ctrl('Gain',-36,12,.5,0, f.db, v=>setParamSmooth(input.gain,Math.pow(10,v/20))),
      ctrl('Pan',-1,1,.01,0, f.pan, v=>setParamSmooth(pan.pan,v)),
    ],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar';
      const mk=(label,on,fn,title)=>{ const b=document.createElement('button'); b.className='bandbtn'+(on?' on':''); b.textContent=label; if(title)b.title=title;
        b.onclick=()=>b.classList.toggle('on',fn()); return b; };
      bar.append(
        mk('∅ Polarity', inv, ()=>{ inv=!inv; setParamSmooth(pol.gain,inv?-1:1); return inv; }, 'Invert phase (180°)'),
        mk('Mono', mono, ()=>{ mono=!mono; setParamSmooth(stereoG.gain,mono?0:1); setParamSmooth(monoG.gain,mono?1:0); return mono; }, 'Sum L+R to mono')
      );
      el.appendChild(bar);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); el.appendChild(grid);
    },
    serialize:()=>({ inv:inv?1:0, mono:mono?1:0 }),
    restore(o){ if(!o)return; inv=!!o.inv; mono=!!o.mono;
      setParamSmooth(pol.gain,inv?-1:1); setParamSmooth(stereoG.gain,mono?0:1); setParamSmooth(monoG.gain,mono?1:0); }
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
  const bands=FREQS.map((fr,i)=>({fr, node:nodes[i], c:ctrl('',-12,12,.5,0, f.db, v=>setParamSmooth(nodes[i].gain,v))}));
  const outTrim=ctrl('Output',-12,12,.5,0, f.db, v=>setParamSmooth(output.gain,Math.pow(10,v/20)));   // overall trim to offset boosts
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
        const set=v=>{ b.c.value=v; setParamSmooth(b.node.gain,v); if(!compact) val.textContent=(v>0?'+':'')+v; if(!playing)drawAll(); };
        inp.addEventListener('input',()=>set(parseFloat(inp.value)));
        inp.addEventListener('dblclick',()=>{ inp.value=0; set(0); });
        const lab=document.createElement('div'); lab.className='geqlab'; lab.textContent=(!compact||GEQ_ANCHOR.has(b.fr))?geqLab(b.fr):'';
        col.append(val,inp,lab); row.appendChild(col); els.push({inp,val});
      });
      el.appendChild(row);
      const orow=document.createElement('div'); orow.className='grid'; orow.style.marginTop='10px';
      orow.appendChild(buildControl(outTrim)); el.appendChild(orow);
      flat.onclick=()=>{ bands.forEach((b,i)=>{ b.c.value=0; setParamSmooth(b.node.gain,0); els[i].inp.value=0; if(!compact) els[i].val.textContent='0'; }); if(!playing)drawAll(); };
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
  let cv=null, c2=null, W=0, H=0, row=null, lastRow=0;
  const ROW_INTERVAL=0.05;   // advance one row every 50 ms (20 rows/s) — time-based, so the scroll speed is the same on any refresh rate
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
      if(!cv||!active) return;   // keeps scrolling through a reverb/delay tail after stop; idle once silent
      const now=ctx.currentTime;
      if(now-lastRow < ROW_INTERVAL) return;   // time-based throttle (at most one row per interval, no catch-up bursts)
      lastRow=now;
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
      drawRTA(cv,an,buf,peaks,peakHold,holdOn, hoverX!=null?hoverX:lockX, active, dt, tilt); }
  };
  return fx;
}

function makeLimiter(){
  // Two implementations. Native fallback: a peak-safety compressor (no look-ahead, so not a true
  // brickwall). AudioWorklet Mode: a look-ahead processor that holds gain down across the look-ahead
  // window, giving a real (near true-peak) brickwall ceiling.
  const input=ctx.createGain(), output=ctx.createGain();
  const useWk = workletMode && workletReady;        // AudioWorklet Mode: true look-ahead brickwall limiting
  const lim = useWk ? createDynNode('limiter',{maxLookahead:0.02}) : ctx.createDynamicsCompressor();
  if(useWk){ lim.knee.value=0; lim.ratio.value=1000; }   // brickwall (ratio→∞); the high ratio also makes drawLimiter's transfer curve read flat
  else { lim.knee.value=0; lim.ratio.value=20; lim.attack.value=.002; lim.release.value=.12; }
  const autoComp=ctx.createGain();                  // cancels the NATIVE node's automatic makeup (worklet has none, stays unity)
  const inGain=ctx.createGain();                    // drive level into the fixed ceiling (loudness)
  const inTap=ctx.createAnalyser(); inTap.fftSize=1024;
  input.connect(inGain); inGain.connect(inTap); inGain.connect(lim); lim.connect(autoComp); autoComp.connect(output);   // meter the driven level
  // Cancel the node's automatic makeup so its output stays predictable. This does not
  // turn the native compressor into a hard ceiling or a true-peak limiter.
  let calibT=null;
  const calibrate=()=>measureCompMakeup(lim.threshold.value,lim.ratio.value,lim.knee.value)
    .then(am=>autoComp.gain.setTargetAtTime(1/am, ctx.currentTime, .02)).catch(()=>{});
  const scheduleCalib = useWk ? ()=>{} : (()=>{ if(calibT)clearTimeout(calibT); calibT=setTimeout(calibrate,60); });
  let cv=null, tcv=null, bar=null, dbEl=null, inDb=-120, lastT=0;   // inDb = ballistic operating-point level
  const fx={type:'limiter', title:'Limiter', input, output, comp:lim,
    controls:[
      ctrl('Input',0,24,.5,0, f.db, v=>setParamSmooth(inGain.gain,Math.pow(10,v/20))),
      ctrl(useWk?'Ceiling':'Threshold',-24,0,.1,-0.3, f.db, v=>{setParamSmooth(lim.threshold,v); scheduleCalib();}),  // a true brickwall ceiling in worklet mode
      ctrl('Release',10,500,1,120, f.ms, v=>setParamSmooth(lim.release,v/1000)),
      // look-ahead only exists in worklet mode; appended last so the native↔worklet rebuild keeps the
      // shared controls aligned by index (Input / Threshold|Ceiling / Release map 1:1, this one is extra)
      ...(useWk ? [ctrl('Look-ahead',0,20,0.1,5, f.ms, v=>setParamSmooth(lim.lookahead,v/1000))] : []),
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
      tl.textContent = useWk ? 'Time domain · look-ahead brickwall — output clamps flat at the ceiling'
                             : 'Time domain · peak compressor — fast attack, so the transient overshoots the ceiling';
      el.appendChild(tl);
      tcv=document.createElement('canvas'); tcv.width=600; tcv.height=130; el.appendChild(tcv);
    },
    frame(){
      inTap.getFloatTimeDomainData(compBuf); let p=0; for(let i=0;i<compBuf.length;i++){const a=Math.abs(compBuf[i]); if(a>p)p=a;}
      const target = playing ? 20*log10(p+1e-9) : -120;
      // ride the operating point with the limiter's own ballistics (attack up, release down)
      const now=ctx.currentTime, dt=clamp(now-lastT,0,0.1); lastT=now;
      const tau = target>inDb ? lim.attack.value : lim.release.value;
      inDb += (target-inDb) * (tau>0 ? 1-Math.exp(-dt/tau) : 1);
      if(bar){ const gr=-lim.reduction; bar.style.width=clamp(gr/24*100,0,100)+'%'; dbEl.textContent=gr<0.1?'0 dB':'-'+gr.toFixed(1)+' dB'; }
      if(cv) drawLimiter(cv,lim,inDb,useWk);
      if(tcv) drawLimiterTime(tcv,lim,useWk,lim.release.value, useWk?lim.lookahead.value:0);
    }
  };
  return fx;
}

// Downward-dynamics engine behind the Noise Gate / Expander.
//   native fallback:  input -> WaveShaper(|x|) -> lowpass = envelope follower;
//                     envelope -> WaveShaper(expansion curve) -> drives a VCA gain (AudioParam)
//   AudioWorklet Mode: a single 'expander' worklet node does detection + the expansion curve per-sample
// Above the threshold the gain sits at unity; below it the gain drops by up to 'Range' dB,
// with a slope set by 'Ratio' (a hard knee + high ratio = a gate; a soft knee = an expander).
function dynEngine(knee, meterLabel){
  const useWk = workletMode && workletReady;                   // AudioWorklet Mode: true peak detection + real ballistics
  const input=ctx.createGain(), output=ctx.createGain();
  const wet=ctx.createGain(), dry=ctx.createGain();
  input.connect(dry); dry.connect(output);                     // dry blend
  const inTap=ctx.createAnalyser(); inTap.fftSize=1024; input.connect(inTap);      // input peak, for the ballistic operating-point dot
  const inBuf=new Float32Array(inTap.fftSize);

  // processed path: a sample-accurate AudioWorklet expander, or the native VCA + waveshaper detector
  let vca, rect, det, env, shaper, ctlTap, ctlBuf, wk;
  if(useWk){
    wk=createDynNode('expander'); wk.knee.value=knee;          // expGainDb() in the worklet mirrors buildCurve()/gateGainDb()
    input.connect(wk); wk.connect(wet); wet.connect(output);
  } else {
    vca=ctx.createGain(); vca.gain.value=0;                    // gain comes entirely from the control signal
    input.connect(vca); vca.connect(wet); wet.connect(output); // processed path
    // ---- detector / sidechain (all native) ----
    rect=ctx.createWaveShaper(); rect.oversample='none';
    const NR=2048, rc=new Float32Array(NR);
    for(let i=0;i<NR;i++) rc[i]=Math.abs(i/(NR-1)*2-1);        // |x| rectifier
    rect.curve=rc;
    det=ctx.createGain(); det.gain.value=RECT2PEAK;            // rectified-mean → peak, so the threshold reads in dBFS
    env=ctx.createBiquadFilter(); env.type='lowpass'; env.Q.value=0.6;  // envelope smoother
    shaper=ctx.createWaveShaper(); shaper.oversample='none';
    input.connect(rect); rect.connect(det); det.connect(env); env.connect(shaper); shaper.connect(vca.gain);
    ctlTap=ctx.createAnalyser(); ctlTap.fftSize=256; shaper.connect(ctlTap);   // tap control for the meter
    ctlBuf=new Float32Array(ctlTap.fftSize);
  }

  // ---- expansion transfer curve:  envelope amplitude -> gain (0..1) ----
  let thDb=-45, rangeDb=-16, ratio=3;
  const NS=2048, sc=new Float32Array(NS);
  const buildCurve=()=>{
    if(useWk) return;                                          // worklet evaluates this same curve per-sample in the processor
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
  // Native mode: one symmetric "Response" knob smooths the detector (a sub-Hz biquad is ill-conditioned,
  // so its cutoff is floored at 1 Hz). Worklet mode can separate Attack/Release. NOTE the inversion: for
  // downward dynamics the *gain reduction* attacks as the signal falls below threshold (the gate closing)
  // and releases as it climbs back above (opening) — so the user-facing Attack (opening) drives the
  // worklet's RELEASE coefficient and Release (closing) drives its ATTACK.
  let atkMs=25, relMs=25;
  const setReact =ms=>{ atkMs=relMs=ms;
    if(useWk){ const t=ms/1000; setParamSmooth(wk.attack,t); setParamSmooth(wk.release,t); }
    else setParamSmooth(env.frequency,clamp(1000/(2*Math.PI*ms),1,500)); };                    // native: ms -> envelope cutoff Hz
  const setAttack =ms=>{ atkMs=ms; if(useWk) setParamSmooth(wk.release,ms/1000); };   // opening time → worklet release
  const setRelease=ms=>{ relMs=ms; if(useWk) setParamSmooth(wk.attack ,ms/1000); };   // closing time → worklet attack
  const setMix=v=>{ setParamSmooth(wet.gain,v/100); setParamSmooth(dry.gain,1-v/100); };
  setReact(25); setMix(100);

  // operating-point follower: symmetric one-pole matching the biquad detector that drives the gain,
  // so the dot moves the way the audio actually does. converges to the input peak, never drifts past it.
  let opDb=-120, lastT=0;
  let bar=null, dbEl=null;
  return { input, output,
    setTh:v=>{thDb=v; if(useWk)setParamSmooth(wk.threshold,v); else buildCurve();},
    setRange:v=>{rangeDb=v; if(useWk)setParamSmooth(wk.range,v); else buildCurve();},
    setRatio:v=>{ratio=v; if(useWk)setParamSmooth(wk.ratio,v); else buildCurve();},
    setReact, setAttack, setRelease, setMix, useWk,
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
      const tau = (target>opDb ? atkMs : relMs)/1000;   // dot rises at the opening time, falls at the closing time
      opDb += (target-opDb) * (tau>0 ? 1-Math.exp(-dt/tau) : 1);
      return opDb;
    },
    mount(el){ const w=document.createElement('div'); w.className='metrow'; w.style.marginTop='10px';
      w.innerHTML='<span style="width:auto">'+meterLabel+'</span><div class="meterbar gr" style="flex:1"><div></div></div><span class="db"></span>';
      el.appendChild(w); bar=w.querySelector('.meterbar>div'); dbEl=w.querySelector('.db'); },
    frame(){ if(!bar)return;
      let r;
      if(useWk){ r=playing? clamp(-wk.reduction,0,60):0; }                          // gain reduction reported by the processor
      else { ctlTap.getFloatTimeDomainData(ctlBuf); let s=0; for(let i=0;i<ctlBuf.length;i++)s+=ctlBuf[i];
        const g=clamp(s/ctlBuf.length,0,1); r=playing? clamp(-20*log10(g+1e-9),0,60):0; }
      bar.style.width=clamp(r/24*100,0,100)+'%'; dbEl.textContent=r<0.1?'0 dB':'-'+r.toFixed(1)+' dB'; }
  };
}

function makeGate(){
  // noise gate: near-hard knee + steep slope -> effectively cuts everything below threshold
  const e=dynEngine(1.5,'gain&nbsp;reduction'); e.setRatio(20);
  let cv=null;
  const fx={type:'gate', title:'Noise Gate', input:e.input, output:e.output,
    controls:[
      ctrl('Detector threshold',-80,0,.5,-45, f.db, e.setTh),
      ctrl('Range',-80,0,1,-60, f.db, e.setRange),      // depth of cut (−80 ≈ full mute)
      ...(e.useWk
        ? [ ctrl('Attack',1,200,1,15, f.ms, e.setAttack),     // opening time — how fast the gate fires
            ctrl('Release',5,1000,1,15, f.ms, e.setRelease) ] // closing time — how fast it shuts again
        : [ ctrl('Response',2,160,1,15, f.ms, e.setReact) ]), // native: one symmetric detector (1 Hz floor)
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
      ctrl('Detector threshold',-80,0,.5,-40, f.db, e.setTh),
      ctrl('Ratio',1,8,.1,2, f.x, e.setRatio),          // slope below threshold (gate ≈ 20:1)
      ctrl('Range',-60,0,1,-30, f.db, e.setRange),       // max downward expansion (depth)
      ...(e.useWk
        ? [ ctrl('Attack',1,200,1,60, f.ms, e.setAttack),     // opening time
            ctrl('Release',5,1000,1,60, f.ms, e.setRelease) ] // closing time
        : [ ctrl('Response',2,160,1,60, f.ms, e.setReact) ]), // native: one symmetric detector (1 Hz floor)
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
      ctrl('Width',0,200,1,100, f.pct, v=>setParamSmooth(sideW.gain,v/100)),
      ctrl('Bass mono',20,500,1,20, v=> v<=20?'off':f.hz(v), v=>setParamSmooth(sideHP.frequency,v)),   // mono below this freq
      ctrl('Balance',-1,1,.01,0, f.pan, v=>{ setParamSmooth(Lbal.gain,v<=0?1:1-v); setParamSmooth(Rbal.gain,v>=0?1:1+v); }),
    ],
    buildBody(el){
      const row=document.createElement('div'); row.className='fxrow';
      const left=document.createElement('div'); left.className='left';
      cv=document.createElement('canvas'); cv.width=260; cv.height=260; cv.style.maxWidth='260px'; left.appendChild(cv);
      corrCv=document.createElement('canvas'); corrCv.width=260; corrCv.height=34; corrCv.style.maxWidth='260px'; corrCv.style.marginTop='8px'; left.appendChild(corrCv);
      const right=document.createElement('div'); right.className='right';
      const pbar=document.createElement('div'); pbar.className='eqbar';
      const plbl=document.createElement('span'); plbl.className='lbl'; plbl.textContent='Polarity'; pbar.appendChild(plbl);
      const mk=(label,on,fn,title)=>{ const b=document.createElement('button'); b.className='bandbtn'+(on?' on':''); b.textContent=label; b.title=title; b.onclick=()=>b.classList.toggle('on',fn()); return b; };
      pbar.append(
        mk('∅ L', invL, ()=>{ invL=!invL; setParamSmooth(polL.gain,invL?-1:1); return invL; }, 'Invert left channel phase'),
        mk('∅ R', invR, ()=>{ invR=!invR; setParamSmooth(polR.gain,invR?-1:1); return invR; }, 'Invert right channel phase'));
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
    },
    serialize:()=>({ il:invL?1:0, ir:invR?1:0 }),
    restore(o){ if(!o)return; invL=!!o.il; invR=!!o.ir;
      setParamSmooth(polL.gain,invL?-1:1); setParamSmooth(polR.gain,invR?-1:1); }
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
  // Waveshaper drive — the curve shows the exact nonlinear transfer before a gentle
  // post-shaper DC blocker, which prevents biased saturation from shifting headroom.
  // 'bias' shifts the input before shaping (adds even harmonics); its DC is subtracted so the
  // output isn't just offset. modes pick the shaping character (smooth / clip / foldback).
  const input=ctx.createGain(), output=ctx.createGain();
  const shaper=ctx.createWaveShaper(); shaper.oversample='4x';
  const dcBlock=ctx.createBiquadFilter(); dcBlock.type='highpass'; dcBlock.frequency.value=12; dcBlock.Q.value=.707;
  const post=ctx.createGain();                  // output trim / makeup
  const wet=ctx.createGain(), dry=ctx.createGain();
  input.connect(shaper); shaper.connect(dcBlock); dcBlock.connect(post); post.connect(wet); wet.connect(output);
  const dryDelay=ctx.createDelay(0.05);                 // delays dry to match the shaper's 4x-oversampling latency (kills the wet/dry comb on Mix)
  input.connect(dry); dry.connect(dryDelay); dryDelay.connect(output);
  wsOversampleLatency().then(t=>{ setParamSmooth(dryDelay.delayTime,t,.02); });
  const inTap=ctx.createAnalyser(); inTap.fftSize=1024; input.connect(inTap);                 // input peak -> exercised range
  const harm=ctx.createAnalyser(); harm.fftSize=4096; harm.smoothingTimeConstant=.6; post.connect(harm);  // harmonic content (off internal node)
  const inBuf=new Float32Array(inTap.fftSize), harmBuf=new Float32Array(harm.frequencyBinCount);

  let drive=6, bias=0, mode='soft', autoDb=0;
  const N=2048, curve=new Float32Array(N);
  const shape=x=> mode==='hard'? clamp(x,-1,1) : mode==='fold'? Math.sin(x*1.5) : Math.tanh(x);
  const REF=0.25, CEIL=0.89;   // ~-12 dBFS reference sine for loudness; ~-1 dBFS peak ceiling (true-peak headroom)
  // Drive x into the nonlinearity (bias offsets it -> even harmonics; its DC is subtracted so silence stays
  // silent), then apply AUTOMATIC output gain. Two constraints, take the smaller — real saturator gain-staging:
  //   * loudness: restore a reference sine's RMS, so raising Drive trades clean for grit at ~constant level;
  //   * peak guard: keep the full-range curve peak <= CEIL, so an asymmetric (biased) curve can't slam the
  //     +-1 clamp and hard-clip. Without this, Bias squashes the small reference -> makeup explodes -> clips.
  // The CEIL also leaves ~1 dB for the 4x-oversampler's inter-sample overshoot. ('Output' is a manual trim on top.)
  const buildCurve=()=>{
    const k=Math.pow(10,drive/20), b=k*bias, dc=shape(b);
    let peak=1e-6;
    for(let i=0;i<N;i++){ const y=shape(k*(i/(N-1)*2-1)+b)-dc; curve[i]=y; const a=y<0?-y:y; if(a>peak)peak=a; }
    let inSq=0,outSq=0; const M=1024;                                      // RMS of a reference sine, pre vs post curve
    for(let j=0;j<M;j++){ const s=Math.sin(2*Math.PI*j/M)*REF, y=shape(k*s+b)-dc; inSq+=s*s; outSq+=y*y; }
    const Arms=Math.sqrt(inSq/Math.max(outSq,1e-12));                      // loudness makeup = inRMS / outRMS
    const A=clamp(Math.min(Arms, CEIL/peak), 0, 4);                        // ...capped so the curve peak <= CEIL
    autoDb=20*log10(A+1e-9);
    for(let i=0;i<N;i++){ const v=curve[i]*A; curve[i]=v>1?1:v<-1?-1:v; }  // apply makeup, then brickwall clamp
    shaper.curve=curve;
  };
  buildCurve();
  const setMix=v=>{ setParamSmooth(wet.gain,v/100); setParamSmooth(dry.gain,1-v/100); };
  setMix(100);

  let cv=null, hcv=null;
  const fx={type:'saturator', title:'Saturator', input, output, curve,
    controls:[
      ctrl('Drive',0,48,.5,drive, f.db, v=>{drive=v; buildCurve();}),
      ctrl('Bias',-100,100,1,0, f.pct, v=>{bias=v/100*0.9; buildCurve();}),
      ctrl('Mix',0,100,1,100, f.pct, setMix),
      ctrl('Output',-24,12,.5,0, f.db, v=>setParamSmooth(post.gain,Math.pow(10,v/20))),   // manual trim on top of the auto-gain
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
      if(cv) drawSaturator(cv,curve,pk,autoDb);
      if(hcv) drawHarmonics(hcv,harm,harmBuf);
    },
    serialize:()=>({ mode }),
    restore(o){ if(o && ['soft','hard','fold'].includes(o.mode)){ mode=o.mode; buildCurve(); } }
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
  const fLfoL=ctx.createOscillator(), fLfoR=ctx.createOscillator(); fLfoL.type='sine'; fLfoR.type='sine';
  const fGainL=ctx.createGain(), fGainR=ctx.createGain();
  fLfoL.connect(fGainL); fLfoR.connect(fGainR); fGainL.connect(dL.delayTime); fGainR.connect(dR.delayTime); fLfoL.start(); fLfoR.start();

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
  const pLfoL=ctx.createOscillator(), pLfoR=ctx.createOscillator(); pLfoL.type='sine'; pLfoR.type='sine';
  const pGainL=ctx.createGain(), pGainR=ctx.createGain();
  pLfoL.connect(pGainL); pLfoR.connect(pGainR); apsL.forEach(a=>pGainL.connect(a.frequency)); apsR.forEach(a=>pGainR.connect(a.frequency)); pLfoL.start(); pLfoR.start();

  let mode='flanger', rate=0.4, depth=60, fb=30, mix=50, spread=0, manual=40;
  const fBaseSec=()=> (mode==='chorus'? 10+manual/100*20 : 3.5+manual/100*6)/1000;   // base delay (kept > swing so it never underflows 0)
  const pBaseHz =()=> 900+manual/100*1700;                                           // never lets the LFO drive an allpass centre below 0 Hz
  const setPhase=(osc,phase)=>{ const real=new Float32Array([0,Math.sin(phase)]), imag=new Float32Array([0,Math.cos(phase)]); osc.setPeriodicWave(ctx.createPeriodicWave(real,imag)); };
  const applySpread=()=>{ const phaseOffset=spread/100*Math.PI; setPhase(fLfoR,phaseOffset); setPhase(pLfoR,phaseOffset); };
  const applyDepth=()=>{ const fm=depth/100*FMOD, pm=depth/100*PMOD;
    setParamSmooth(fGainL.gain,fm); setParamSmooth(fGainR.gain,fm); setParamSmooth(pGainL.gain,pm); setParamSmooth(pGainR.gain,pm); };
  const applyRate =()=>{ [fLfoL,fLfoR,pLfoL,pLfoR].forEach(n=>setParamSmooth(n.frequency,rate)); };
  const applyFb   =()=>{ const g=(mode==='chorus'?0:fb/100*0.9); [fbL,fbR,pFbL,pFbR].forEach(n=>setParamSmooth(n.gain,g)); };  // chorus is feedback-free
  const applyMix  =()=>{ setParamSmooth(fWet.gain,mix/100); setParamSmooth(pWet.gain,mix/100); setParamSmooth(dry.gain,1-mix/100); };
  const applyManual=()=>{ if(mode==='phaser'){ const f0=pBaseHz(); apsL.forEach(a=>setParamSmooth(a.frequency,f0)); apsR.forEach(a=>setParamSmooth(a.frequency,f0)); }
    else { const b=fBaseSec(); setParamSmooth(dL.delayTime,b); setParamSmooth(dR.delayTime,b); } };
  const cFb=ctrl('Feedback',0,95,1,fb, f.pct, v=>{fb=v; applyFb();});
  const updateModeUI=()=>{ if(cFb._wrap){ const na=mode==='chorus'; cFb._wrap.style.opacity=na?0.4:1; if(cFb._input)cFb._input.disabled=na; } };  // Feedback N/A in chorus
  const setMode=m=>{ mode=m; const fl=(m!=='phaser'); setParamSmooth(fSel.gain,fl?1:0); setParamSmooth(pSel.gain,fl?0:1); applyManual(); applyFb(); updateModeUI(); };
  applyDepth(); applyRate(); applySpread(); applyFb(); applyMix(); applyManual();

  // viz phase integrator: mirrors the oscillators (the modulated AudioParam value can't be read back)
  let phase=0, lastT=0, cv=null;
  const fx={type:'mod', title:'Modulation', input, output,
    controls:[
      ctrl('Rate',0.05,6,.01,rate, v=>v.toFixed(2)+' Hz', v=>{rate=v; applyRate();}),
      ctrl('Depth',0,100,1,depth, f.pct, v=>{depth=v; applyDepth();}),
      ctrl('Manual',0,100,1,manual, f.pct, v=>{manual=v; applyManual();}),
      ctrl('Spread',0,100,1,spread, f.pct, v=>{spread=v; applySpread();}),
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
    },
    serialize:()=>({ mode }),
    restore(o){ if(o && ['flanger','chorus','phaser'].includes(o.mode)) setMode(o.mode); }
  };
  return fx;
}

// Loudness estimate (ITU-R BS.1770 / EBU R128-inspired): K-weighting via two biquads, then momentary
// (400 ms) + short-term (3 s) windows + gated integrated. Pass-through (meter only). Native fallback reads
// the K-weighted signal from analysers at frame rate; Precision mode integrates the mean-square
// sample-accurately in a worklet (no frame-rate sampling error), updating at the standard 10 Hz.
function makeLoudness(){
  const useWk = workletMode && workletReady;
  const input=ctx.createGain(), output=ctx.createGain();
  input.connect(output);                                                                           // pass-through
  const hp=ctx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=38.135; hp.Q.value=.500327;    // RLB high-pass
  const hs=ctx.createBiquadFilter(); hs.type='highshelf'; hs.frequency.value=1681.974; hs.Q.value=.707175; hs.gain.value=3.99984; // K-weighting high-shelf
  input.connect(hp); hp.connect(hs);

  const OFF=-0.691;                                                                                // BS.1770 calibration offset
  const lufs=p=> p>1e-12 ? OFF+10*Math.log10(p) : -70;
  let gate=[], histM=[], histS=[], histI=[], integ=-70, target=-14, M=-70, S=-70;
  const histOn={M:false, S:true, I:false};   // which readouts to plot in the history (multi-select)
  const recompInteg=()=>{                                                                          // two-pass gating
    const pAbs=Math.pow(10,(-70-OFF)/10);                                                          // -70 LUFS absolute gate (power)
    let s=0,c=0; for(const p of gate){ if(p>pAbs){s+=p;c++;} }
    if(!c){ integ=-70; return; }
    const pRel=(s/c)*0.1;                                                                          // relative gate = ungated mean − 10 LU
    let s2=0,c2=0; for(const p of gate){ if(p>pAbs && p>=pRel){s2+=p;c2++;} }
    integ = c2? OFF+10*Math.log10(s2/c2) : -70;
  };
  // one 100 ms gating block: mPow = 400 ms momentary power, sPow = 3 s short-term power (both = mean of L²+R²)
  const pushBlock=(mPow,sPow)=>{
    M=lufs(mPow); S=lufs(sPow);
    gate.push(mPow); if(gate.length>36000) gate.shift();                                           // 1 h cap on the integrated buffer
    recompInteg();
    histM.push(M); histS.push(S); histI.push(integ);
    if(histM.length>600){ histM.shift(); histS.shift(); histI.shift(); }
  };
  const reset=()=>{ gate=[]; histM=[]; histS=[]; histI=[]; integ=-70; M=S=-70; };

  // --- measurement path: a sample-accurate AudioWorklet integrator, or native analysers at frame rate ---
  let anL, anR, bL, bR, blocks, lastG=0, lastH=0;
  if(useWk){
    const wk=new AudioWorkletNode(ctx,'lufs',{ numberOfInputs:1, numberOfOutputs:1, outputChannelCount:[1],
      channelCount:2, channelCountMode:'explicit', channelInterpretation:'speakers' });
    const sink=ctx.createGain(); sink.gain.value=0;                                                // silent sink keeps the (output-less) integrator in the live graph, so it's pulled
    hs.connect(wk); wk.connect(sink); sink.connect(output);
    wk.port.onmessage=e=>{ if(playing) pushBlock(e.data.m, e.data.s); };                            // sample-accurate 100 ms blocks
  } else {
    const ksplit=ctx.createChannelSplitter(2); hs.connect(ksplit);
    anL=ctx.createAnalyser(); anR=ctx.createAnalyser(); anL.fftSize=anR.fftSize=1024;
    ksplit.connect(anL,0); ksplit.connect(anR,1);
    bL=new Float32Array(anL.fftSize); bR=new Float32Array(anR.fftSize); blocks=[];
  }

  let cv=null;
  const fx={type:'lufs', title:'Loudness (LUFS)', input, output,
    controls:[ ctrl('Reference',-31,-9,1,-14, v=>v+' LUFS', v=>{target=v;}) ],
    buildBody(el){
      const bar=document.createElement('div'); bar.className='eqbar';
      const lbl=document.createElement('span'); lbl.className='lbl'; lbl.textContent='Loudness'; bar.appendChild(lbl);
      const hlbl=document.createElement('span'); hlbl.className='lbl'; hlbl.style.marginLeft='8px'; hlbl.textContent='History'; bar.appendChild(hlbl);
      [['M','Momentary'],['S','Short-term'],['I','Integrated']].forEach(([k,t])=>{ const b=document.createElement('button'); b.className='bandbtn'+(histOn[k]?' on':''); b.textContent=k; b.title='Show '+t+' in the history';
        b.onclick=()=>{ histOn[k]=!histOn[k]; b.classList.toggle('on',histOn[k]); if(!playing)drawAll(); }; bar.appendChild(b); });
      const sp=document.createElement('span'); sp.style.flex='1'; bar.appendChild(sp);
      const rst=document.createElement('button'); rst.className='bandbtn'; rst.textContent='Reset'; rst.title='Restart integrated measurement & history';
      rst.onclick=()=>{ reset(); if(!playing)drawAll(); };
      bar.append(rst); el.appendChild(bar);
      cv=document.createElement('canvas'); cv.width=600; cv.height=200; el.appendChild(cv);
      const grid=document.createElement('div'); grid.className='grid'; grid.style.marginTop='12px';
      fx.controls.forEach(c=>grid.appendChild(buildControl(c))); el.appendChild(grid);
    },
    frame(){
      if(!cv) return;
      if(!useWk && playing){                                                                        // native: sample analysers at frame rate, accumulate 100 ms blocks
        const now=ctx.currentTime;
        anL.getFloatTimeDomainData(bL); anR.getFloatTimeDomainData(bR);
        let sL=0,sR=0; for(let i=0;i<bL.length;i++){ sL+=bL[i]*bL[i]; sR+=bR[i]*bR[i]; }
        blocks.push({t:now, p:sL/bL.length + sR/bR.length});                                        // L+R K-weighted power
        while(blocks.length && blocks[0].t < now-3) blocks.shift();
        let sM=0,nM=0,sS=0,nS=0;
        for(const b of blocks){ if(b.t>=now-0.4){sM+=b.p;nM++;} sS+=b.p; nS++; }
        M=nM?lufs(sM/nM):-70; S=nS?lufs(sS/nS):-70;
        if(now-lastG>=0.1){ lastG=now; if(nM){ gate.push(sM/nM); if(gate.length>36000) gate.shift(); } recompInteg(); }
        if(now-lastH>=0.1){ lastH=now; histM.push(M); histS.push(S); histI.push(integ);
          if(histM.length>600){ histM.shift(); histS.shift(); histI.shift(); } }
      }
      const series=[]; if(histOn.M)series.push({d:histM,c:'#8a96a6'}); if(histOn.S)series.push({d:histS,c:'#4fc3f7'}); if(histOn.I)series.push({d:histI,c:'#ffb74d'});
      drawLufs(cv, series, M, S, integ, target);
    }
  };
  return fx;
}
