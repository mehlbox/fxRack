"use strict";
// ============================================================ AudioWorklet DSP — "AudioWorklet Mode"
// Runs in the AudioWorkletGlobalScope (a separate realm from core/effects/app.js — nothing is shared).
// One generic dynamics processor backs the Compressor, Limiter, Noise Gate, Expander and De-esser
// with sample-accurate behaviour the native nodes can't express: real attack/hold/release ballistics,
// a look-ahead brickwall limiter, and peak detection. The native-node graphs stay the default fallback.
//
// The static gain curves below are intentionally identical to the visualizers (compCurve / gateGainDb),
// so the on-screen graphs stay truthful in both modes.

const LOG10 = Math.log10 || (x => Math.log(x) / Math.LN10);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// compressor: gain change (dB, <=0) above threshold, with a quadratic soft knee — mirrors compCurve()
function compGainDb(L, thr, ratio, knee) {
  const over = L - thr;
  if (knee > 0 && over > -knee / 2 && over < knee / 2) {
    const x = over + knee / 2;                       // 0..knee
    return (1 / ratio - 1) * x * x / (2 * knee);     // <=0
  }
  return over <= 0 ? 0 : (1 / ratio - 1) * over;     // <=0
}
// downward expansion: gain change (dB, <=0) below threshold, floored at rangeDb — mirrors gateGainDb()
function expGainDb(L, thr, ratio, knee, rangeDb) {
  const x = L - thr;
  let g;
  if (x >= knee / 2) g = 0;
  else if (x <= -knee / 2) g = (ratio - 1) * x;
  else g = -(ratio - 1) * Math.pow(knee / 2 - x, 2) / (2 * knee);
  return Math.max(rangeDb, g);
}

class DynamicsProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'threshold', defaultValue: -24,    minValue: -100, maxValue: 0,    automationRate: 'k-rate' },
      { name: 'ratio',     defaultValue: 4,      minValue: 1,    maxValue: 1000, automationRate: 'k-rate' },
      { name: 'knee',      defaultValue: 6,      minValue: 0,    maxValue: 40,   automationRate: 'k-rate' },
      { name: 'attack',    defaultValue: 0.003,  minValue: 0,    maxValue: 2,    automationRate: 'k-rate' },
      { name: 'release',   defaultValue: 0.1,    minValue: 0.001,maxValue: 3,    automationRate: 'k-rate' },
      { name: 'hold',      defaultValue: 0,      minValue: 0,    maxValue: 2,    automationRate: 'k-rate' },
      { name: 'range',     defaultValue: -60,    minValue: -100, maxValue: 0,    automationRate: 'k-rate' },
      { name: 'lookahead', defaultValue: 0.005,  minValue: 0,    maxValue: 0.02, automationRate: 'k-rate' },
    ];
  }
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.mode = o.mode || 'compressor';
    this.gr = 0;                                       // current gain (dB, <=0)
    this.holdCtr = 0;                                  // samples left to hold before releasing
    this.report = 0;                                   // quanta since the last gain-reduction message
    // look-ahead ring buffer (limiter): sized to the MAX look-ahead; the live 'lookahead' AudioParam
    // picks the read offset within it, so the delay can change without reallocating the buffer.
    this.maxLA = Math.max(0, Math.round((o.maxLookahead || 0) * sampleRate));
    this.ringLen = this.maxLA + 1;
    this.ring = [new Float32Array(this.ringLen), new Float32Array(this.ringLen)];
    this.wpos = 0;
  }
  process(inputs, outputs, params) {
    const input = inputs[0], output = outputs[0];
    const deess = this.mode === 'deesser';
    const limiter = this.mode === 'limiter';
    // No input connected yet → emit silence (de-esser: 0 dB cut) and stay alive.
    if (!input || input.length === 0) {
      if (output) for (let c = 0; c < output.length; c++) output[c].fill(0);
      this.gr += (0 - this.gr) * 0.05;
      return true;
    }
    const ch = input.length, n = input[0].length, sr = sampleRate;
    const thr = params.threshold[0], ratio = params.ratio[0], knee = params.knee[0], rangeDb = params.range[0];
    // limiter: live look-ahead (samples), clamped to the ring. Its attack scales with the window, and the
    // gain is held for the whole window so a peak can't slip through the delay undelayed.
    let LA = limiter ? Math.round(params.lookahead[0] * sr) : 0;
    if (LA < 0) LA = 0; else if (LA > this.maxLA) LA = this.maxLA;
    const atkT = limiter ? Math.max(LA / sr * 0.2, 0.0003) : params.attack[0];   // fixed-ish, tied to look-ahead
    const relT = params.release[0];
    const atkC = atkT > 0 ? Math.exp(-1 / (atkT * sr)) : 0;
    const relC = relT > 0 ? Math.exp(-1 / (relT * sr)) : 0;
    const holdSamp = limiter ? Math.max(Math.round(params.hold[0] * sr), LA) : Math.round(params.hold[0] * sr);

    for (let i = 0; i < n; i++) {
      // linked peak detector across channels
      let a = 0;
      for (let c = 0; c < ch; c++) { const av = Math.abs(input[c][i]); if (av > a) a = av; }
      const Ldb = 20 * LOG10(a + 1e-9);
      // target gain change (dB, <=0)
      let tgt;
      if (limiter) tgt = Math.min(0, thr - Ldb);                         // brickwall at ceiling = threshold
      else if (this.mode === 'expander') tgt = expGainDb(Ldb, thr, ratio, knee, rangeDb);
      else if (deess) tgt = Math.max(rangeDb, compGainDb(Ldb, thr, ratio, knee));
      else tgt = compGainDb(Ldb, thr, ratio, knee);                      // compressor
      // attack / hold / release on the gain itself
      if (tgt < this.gr) { this.gr = tgt + (this.gr - tgt) * atkC; this.holdCtr = holdSamp; }
      else if (this.holdCtr > 0) { this.holdCtr--; }
      else { this.gr = tgt + (this.gr - tgt) * relC; }

      if (deess) {
        output[0][i] = this.gr;                                          // dB control signal → native peak.gain
      } else if (limiter) {                                              // gain (from the undelayed peak) applied to the delayed signal
        const g = Math.pow(10, this.gr / 20);
        let rp = this.wpos - LA; if (rp < 0) rp += this.ringLen;          // read LA samples behind the write head (LA=0 → no delay)
        for (let c = 0; c < ch; c++) { this.ring[c][this.wpos] = input[c][i]; output[c][i] = this.ring[c][rp] * g; }
        this.wpos = (this.wpos + 1) % this.ringLen;
      } else {
        const g = Math.pow(10, this.gr / 20);
        for (let c = 0; c < ch; c++) output[c][i] = input[c][i] * g;
      }
    }
    // report current gain reduction (dB, <=0) to the main thread for the meter (~every 4 quanta)
    if (++this.report >= 4) { this.report = 0; this.port.postMessage(this.gr); }
    return true;
  }
}

registerProcessor('dynamics', DynamicsProcessor);

// ---- LUFS integrator (Precision mode) --------------------------------------------------------------
// Receives the K-weighted stereo signal (native biquads do the K-weighting upstream) and sums the
// mean-square sample-accurately, instead of sampling 1024-sample analyser snapshots at frame rate.
// Every 100 ms it posts the momentary (400 ms) and short-term (3 s) mean-square; the main thread turns
// those into LUFS and runs the BS.1770 gating. Outputs nothing — a 0-gain sink keeps it in the live graph.
class LufsProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blockLen = Math.round(sampleRate * 0.1);   // 100 ms gating block (BS.1770 step)
    this.sum = 0; this.cnt = 0;                       // current block accumulator: Σ (L²+R²), sample count
    this.blocks = [];                                 // up to 30 completed blocks = 3 s of history
  }
  process(inputs) {
    const input = inputs[0];
    if (input && input.length) {
      const ch = input.length, n = input[0].length;
      for (let i = 0; i < n; i++) {
        let ss = 0;
        for (let c = 0; c < ch; c++) { const v = input[c][i]; ss += v * v; }
        this.sum += ss; this.cnt++;
        if (this.cnt >= this.blockLen) {
          this.blocks.push({ s: this.sum, n: this.cnt });
          if (this.blocks.length > 30) this.blocks.shift();
          this.sum = 0; this.cnt = 0;
          let mS = 0, mN = 0;                                  // momentary = last 4 blocks (400 ms)
          for (let k = Math.max(0, this.blocks.length - 4); k < this.blocks.length; k++) { mS += this.blocks[k].s; mN += this.blocks[k].n; }
          let sS = 0, sN = 0;                                  // short-term = all blocks (≤ 3 s)
          for (let k = 0; k < this.blocks.length; k++) { sS += this.blocks[k].s; sN += this.blocks[k].n; }
          this.port.postMessage({ m: mN ? mS / mN : 0, s: sN ? sS / sN : 0 });   // mean-square (L²+R²)
        }
      }
    }
    return true;
  }
}
registerProcessor('lufs', LufsProcessor);
