// Copyright (c) std-microblock and SponsorSkipperNet contributors — MIT License
// 完整许可文本见 models/sponsorskipper/LICENSE.sponsorskipper
// 纯音频片段定位 Worker —— 算法照抄 SponsorSkipperNet（MIT）
// 参考：extension/src/offscreen/index.ts（handleEncodeAudioBatch / handlePredictSponsorHead）
//       core/fbank.ts、core/sponsor-decoder.ts（已并入 core.js）
// 只把平台相关部分换掉：音频由上层解码好传进来、模型从扩展包内读取。
import * as core from '../models/sponsorskipper/core.js';
import * as ortModule from '../vendor/ort/ort.wasm.min.mjs';

const NUM_CLASSES = 5;          // sponsor / selfpromo / interaction / intro / outro
const MAX_WINDOW_SEC = 1200;
const SOFT = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

let ort = null;
let encoder = null;
let head = null;
let cmvn = null;
let meta = null;
let busy = Promise.resolve();

function baseUrl() {
  return chrome.runtime.getURL('models/sponsorskipper/');
}

async function loadJson(name) {
  const r = await fetch(baseUrl() + name);
  if (!r.ok) throw new Error('读取 ' + name + ' 失败: ' + r.status);
  return r.json();
}

async function ensureOrt() {
  if (ort) return ort;
  ort = ortModule;
  try {
    ort.env.wasm.wasmPaths = chrome.runtime.getURL('vendor/ort/');
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
  } catch {}
  return ort;
}

async function ensureSessions() {
  await ensureOrt();
  if (!cmvn) cmvn = core.parseCmvnJson(await loadJson('sensevoice_cmvn.json'));
  if (!meta) meta = await loadJson('sponsor_head_meta.json');
  if (!encoder) {
    const buf = await (await fetch(baseUrl() + 'sensevoice_encoder.onnx')).arrayBuffer();
    encoder = await ort.InferenceSession.create(buf, { executionProviders: ['wasm'] });
  }
  if (!head) {
    const buf = await (await fetch(baseUrl() + 'sponsor_head.onnx')).arrayBuffer();
    head = await ort.InferenceSession.create(buf, { executionProviders: ['wasm'] });
  }
}

/* -------- 编码：音频 → 4Hz 特征栅格（对应 handleEncodeAudioBatch） -------- */
function encodeToGrid(wave, totalDuration) {
  const SR = core.FBANK_SAMPLE_RATE;
  const bins = Math.max(1, Math.ceil(totalDuration * core.SPONSOR_V2_HZ));
  const feats = new Float32Array(bins * core.SENSEVOICE_HIDDEN_DIM);
  const featCounts = new Float32Array(bins);
  const acoustic = new Float32Array(bins * core.ACOUSTIC_FEAT_DIM);
  const acCounts = new Float32Array(bins);

  const plan = core.buildOverlappingSubChunkPlan(
    wave.length, SR, 0, 0, totalDuration
  );

  return { plan, bins, feats, featCounts, acoustic, acCounts };
}

async function runEncode(wave, totalDuration, onProgress) {
  const SR = core.FBANK_SAMPLE_RATE;
  const bins = Math.max(1, Math.ceil(totalDuration * core.SPONSOR_V2_HZ));
  const feats = new Float32Array(bins * core.SENSEVOICE_HIDDEN_DIM);
  const featCounts = new Float32Array(bins);
  const acoustic = new Float32Array(bins * core.ACOUSTIC_FEAT_DIM);
  const acCounts = new Float32Array(bins);
  const keepStartBin = 0;

  const plan = core.buildOverlappingSubChunkPlan(wave.length, SR, 0, 0, totalDuration);
  for (let i = 0; i < plan.length; i++) {
    const c = plan[i];
    const subWav = wave.subarray(c.padStartSample, c.padEndSample);
    const fe = core.extractSenseVoiceFrontendWithFbank(subWav, cmvn);
    if (fe.numFrames > 0) {
      core.computeAcousticBoundaryFeaturesSlice(
        subWav, fe.fbankData, fe.numFbankFrames,
        c.padStartSec, c.keepStartSec, c.keepEndSec,
        acoustic, acCounts, bins, core.SPONSOR_V2_STEP_SEC, keepStartBin
      );
      const speech = new ort.Tensor('float32', fe.feats, [1, fe.numFrames, fe.featDim]);
      const lens = new ort.Tensor('int32', Int32Array.from([fe.numFrames]), [1]);
      const out = await encoder.run({ speech, speech_lengths: lens });
      const enc = out.encoder_out || out[encoder.outputNames[0]];
      const dims = enc.dims;
      core.accumulateEncoderOutputToGrid(
        new Float32Array(enc.data), Number(dims[1]), Number(dims[2]),
        c.padStartSec, c.keepStartSec, c.keepEndSec,
        feats, featCounts, bins, core.SPONSOR_V2_STEP_SEC, keepStartBin
      );
    }
    if (onProgress) onProgress(Math.round(((i + 1) / plan.length) * 60));
  }

  // 归一化 + 前后向填充（照抄）
  for (let i = 0; i < bins; i++) {
    const n = featCounts[i];
    if (n > 0) {
      const inv = 1 / n;
      const base = i * core.SENSEVOICE_HIDDEN_DIM;
      for (let d = 0; d < core.SENSEVOICE_HIDDEN_DIM; d++) feats[base + d] *= inv;
    }
  }
  fbFill(feats, featCounts, bins, core.SENSEVOICE_HIDDEN_DIM);
  fbFill(acoustic, acCounts, bins, core.ACOUSTIC_FEAT_DIM);
  return { feats, counts: featCounts, acoustic, bins };
}

function fbFill(data, counts, numRows, rowDim) {
  for (let r = 1; r < numRows; r++) {
    if (counts[r] === 0 && counts[r - 1] > 0) {
      data.set(data.subarray((r - 1) * rowDim, r * rowDim), r * rowDim);
      counts[r] = 1;
    }
  }
  for (let r = numRows - 2; r >= 0; r--) {
    if (counts[r] === 0 && counts[r + 1] > 0) {
      data.set(data.subarray((r + 1) * rowDim, (r + 2) * rowDim), r * rowDim);
      counts[r] = 1;
    }
  }
}

/* -------- Head：4Hz 特征 → 片段（对应 runSingleWindowPass / runSlidingWindowHead） -------- */
async function runSingleWindow(feats, acoustic, numSteps, offsetSec, totalDuration, stepSec) {
  const pos = core.buildPositionFeatures(numSteps, offsetSec, totalDuration, stepSec);
  const mask = new Float32Array(numSteps).fill(1);
  const out = await head.run({
    feats: new ort.Tensor('float32', feats, [1, numSteps, core.SENSEVOICE_HIDDEN_DIM]),
    acoustic_feats: new ort.Tensor('float32', acoustic, [1, numSteps, core.ACOUSTIC_FEAT_DIM]),
    pos_feats: new ort.Tensor('float32', pos, [1, numSteps, core.POS_FEAT_DIM]),
    mask: new ort.Tensor('float32', mask, [1, numSteps])
  });
  const pick = (n) => (out[n] ? new Float32Array(out[n].data) : null);
  return { frameProbs: pick('frame_probs'), boundaryProbs: pick('boundary_probs'), offsetPreds: pick('offset_preds'), videoProbs: pick('video_probs') };
}

async function runSlidingWindow(feats, acoustic, numSteps, offsetSec, totalDuration, stepSec) {
  const maxWin = Math.round(MAX_WINDOW_SEC / stepSec);
  if (numSteps <= maxWin) return runSingleWindow(feats, acoustic, numSteps, offsetSec, totalDuration, stepSec);

  const stride = Math.max(1, Math.round(maxWin * 0.75));
  const starts = [];
  for (let cur = 0; cur < numSteps;) {
    if (cur + maxWin >= numSteps) { starts.push(Math.max(0, numSteps - maxWin)); break; }
    starts.push(cur);
    cur += stride;
  }

  const fp = new Float32Array(numSteps * NUM_CLASSES);
  const bp = new Float32Array(numSteps * NUM_CLASSES * 2);
  const op = new Float32Array(numSteps * NUM_CLASSES * 2);
  const wAcc = new Float32Array(numSteps);
  const vp = new Float32Array(NUM_CLASSES);
  let sawB = false, sawO = false, sawV = false;
  const fade = Math.max(1, Math.floor((maxWin - stride) / 2));

  for (let wi = 0; wi < starts.length; wi++) {
    const s0 = starts[wi];
    const s1 = Math.min(numSteps, s0 + maxWin);
    const len = s1 - s0;
    const subF = feats.slice(s0 * core.SENSEVOICE_HIDDEN_DIM, s1 * core.SENSEVOICE_HIDDEN_DIM);
    const subA = acoustic.slice(s0 * core.ACOUSTIC_FEAT_DIM, s1 * core.ACOUSTIC_FEAT_DIM);
    const out = await runSingleWindow(subF, subA, len, offsetSec + s0 * stepSec, totalDuration, stepSec);
    if (out.boundaryProbs) sawB = true;
    if (out.offsetPreds) sawO = true;
    if (out.videoProbs) { sawV = true; for (let c = 0; c < NUM_CLASSES; c++) vp[c] = Math.max(vp[c], out.videoProbs[c]); }
    for (let i = 0; i < len; i++) {
      let w = 1;
      if (wi > 0 && i < fade) w = 0.05 + (0.95 * i) / Math.max(1, fade - 1);
      else if (wi < starts.length - 1 && i >= len - fade) w = 0.05 + (0.95 * (len - 1 - i)) / Math.max(1, fade - 1);
      const g = s0 + i;
      wAcc[g] += w;
      const dc = g * NUM_CLASSES, sc = i * NUM_CLASSES;
      for (let c = 0; c < NUM_CLASSES; c++) fp[dc + c] += out.frameProbs[sc + c] * w;
      if (out.boundaryProbs) for (let k = 0; k < NUM_CLASSES * 2; k++) bp[dc * 2 + k] += out.boundaryProbs[sc * 2 + k] * w;
      if (out.offsetPreds) for (let k = 0; k < NUM_CLASSES * 2; k++) op[dc * 2 + k] += out.offsetPreds[sc * 2 + k] * w;
    }
  }
  for (let i = 0; i < numSteps; i++) {
    const inv = 1 / Math.max(wAcc[i], 1e-6);
    for (let c = 0; c < NUM_CLASSES; c++) fp[i * NUM_CLASSES + c] *= inv;
    if (sawB) for (let k = 0; k < NUM_CLASSES * 2; k++) bp[i * NUM_CLASSES * 2 + k] *= inv;
    if (sawO) for (let k = 0; k < NUM_CLASSES * 2; k++) op[i * NUM_CLASSES * 2 + k] *= inv;
  }
  return { frameProbs: fp, boundaryProbs: sawB ? bp : null, offsetPreds: sawO ? op : null, videoProbs: sawV ? vp : null };
}

/* -------- 对外：一段音频 → 片段 -------- */
// 在 offscreen 文档里直接调用（照 SponsorSkipperNet 的 offscreen/index.ts 结构）
export async function runSegmodelDoc({ audio, maxSeconds = 600, sponsorThreshold, otherThreshold, onProgress }) {
  const post = (p) => { if (onProgress) onProgress(p); };
  const t0 = Date.now();
  try {
    await ensureSessions();
    const wave = audio;
    const total = Math.min(wave.length / core.FBANK_SAMPLE_RATE, Number(maxSeconds) || 600);
    post({ state: 'running', phase: 'encode', progress: 0 });
    const enc = await runEncode(
      wave.subarray(0, Math.floor(total * core.FBANK_SAMPLE_RATE)),
      total,
      (p) => post({ state: 'running', phase: 'encode', progress: p })
    );
    post({ state: 'running', phase: 'head', progress: 60 });
    const out = await runSlidingWindow(enc.feats, enc.acoustic, enc.bins, 0, total, core.SPONSOR_V2_STEP_SEC);
    const sponsorT = SOFT(sponsorThreshold, 0.85);
    const otherT = SOFT(otherThreshold, 0.65);
    // 诊断：打印每类峰值 + 峰值位置
    const cats = ['sponsor','selfpromo','interaction','intro','outro'];
    const peak = {}; const peakAt = {};
    for (let c = 0; c < 5; c++) {
      let m = 0, at = 0;
      for (let i = 0; i < enc.bins; i++) {
        const v = out.frameProbs[i * 5 + c] || 0;
        if (v > m) { m = v; at = i * 0.25; }
      }
      peak[cats[c]] = Math.round(m * 1000) / 1000;
      peakAt[cats[c]] = Math.round(at);
    }
    const video = out.videoProbs ? Array.from(out.videoProbs).map((v) => Math.round(v * 1000) / 1000) : null;
    const segs = core.decodeSegmentsFromProbs({
      frameProbs: out.frameProbs,
      numSeconds: enc.bins,
      boundaryProbs: out.boundaryProbs,
      offsetPreds: out.offsetPreds,
      videoProbs: out.videoProbs,
      offsetSec: 0,
      totalDuration: total,
      stepSec: core.SPONSOR_V2_STEP_SEC,
      sponsorThreshold: sponsorT,
      otherThreshold: otherT
    });
    return {
      state: 'done',
      segments: (segs || []).map((s) => ({ start: s.start, end: s.end, category: s.category, score: s.score })),
      debug: { peak, peakAt, video, duration: total, bins: enc.bins },
      elapsed: Date.now() - t0
    };
  } catch (err) {
    return { state: 'error', error: String((err && err.message) || err) };
  }
}
