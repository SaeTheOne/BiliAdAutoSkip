// offscreen：解码 + 多个 Worker 并行切片推理 + 进度/结果回传。
// 关键点：
//  1) WASM 推理放 Worker，别占死扩展渲染进程（否则点图标弹 popup 会卡）
//  2) 多 Worker 并行，识别速度 ≈ 并行数 × 单线程速度，才能"边看边识别"跑赢播放速度
//  3) 每片出结果就回传，上层立刻跑规则，命中先跳
const WORKER_URL = 'asr-worker.js';
const SLICE_SECONDS = 30;
const OVERLAP_SECONDS = 1.5;
const POOL_SIZE = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 1));

const pool = [];          // [{ w, busy }]
const waiters = new Map(); // reqId -> {resolve, reject}
const cancels = new Map(); // jobId -> true（命中广告后提前收工）
let reqSeq = 0;

function emitSeg(id, patch) {
  try {
    chrome.runtime.sendMessage({ type: 'SEGMODEL_EVENT', id, ...patch }).catch(() => {});
  } catch {}
}

function emit(id, patch) {
  try {
    chrome.runtime.sendMessage({ type: 'LOCAL_ASR_EVENT', id, ...patch }).catch(() => {});
  } catch {}
}

function spawnWorker() {
  const w = new Worker(WORKER_URL, { type: 'module' });
  const slot = { w, busy: false, model: null };
  w.onmessage = (e) => {
    const m = e.data || {};
    if (m.warm) { slot.model = m.model; slot.busy = false; return; }
    if (m.phase) { const job = waiters.get(m.id); if (job) job.onPhase && job.onPhase(m); return; }
    const job = waiters.get(m.id);
    waiters.delete(m.id);
    slot.busy = false;
    if (!job) return;
    if (m.error) job.reject(new Error(m.error));
    else job.resolve(m.lines || []);
  };
  w.onerror = (e) => {
    const msg = (e && (e.message || e.filename)) || 'worker error';
    for (const [, j] of waiters) j.reject(new Error(String(msg)));
    waiters.clear();
    slot.busy = false;
  };
  pool.push(slot);
  return slot;
}

function idleSlot(model) {
  // 优先复用已加载该模型的空闲 worker
  let slot = pool.find((s) => !s.busy && s.model === model);
  if (!slot) slot = pool.find((s) => !s.busy);
  if (!slot && pool.length < POOL_SIZE) slot = spawnWorker();
  return slot || null;
}

function warmUp(model) {
  try {
    const slot = idleSlot(model) || spawnWorker();
    slot.busy = true;
    slot.w.postMessage({ warm: true, model });
  } catch {}
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function decodeTo16k(b64) {
  const bytes = b64ToBytes(b64);
  const ac = new AudioContext({ sampleRate: 16000 });
  try {
    const buf = await ac.decodeAudioData(bytes.buffer);
    const ch = buf.numberOfChannels;
    const n = buf.length;
    const out = new Float32Array(n);
    if (ch === 1) out.set(buf.getChannelData(0));
    else for (let c = 0; c < ch; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / ch; }
    return out;
  } finally {
    try { ac.close(); } catch {}
  }
}

function inferOn(slot, audio, offset, model, idBase, onPhase) {
  return new Promise((resolve, reject) => {
    const id = idBase + '#' + ++reqSeq;
    slot.busy = true;
    waiters.set(id, { resolve, reject, onPhase });
    slot.w.postMessage({ id, audio, offset, model }, [audio.buffer]);
  });
}

async function run({ id, b64, model, maxSeconds }) {
  const t0 = Date.now();
  try {
    emit(id, { state: 'running', phase: 'decode', progress: 0, elapsed: 0 });
    let audio = await decodeTo16k(b64);
    const cap = Math.max(1, Number(maxSeconds) || 0);
    if (cap && audio.length > cap * 16000) audio = audio.slice(0, cap * 16000);
    const totalSec = audio.length / 16000;
    emit(id, {
      state: 'running', phase: 'infer', progress: 0,
      seconds: Math.round(totalSec), elapsed: Date.now() - t0,
      pool: pool.length || POOL_SIZE
    });

    const jobs = [];
    for (let s = 0; s < totalSec; s += SLICE_SECONDS) {
      const from = Math.max(0, s - (s > 0 ? OVERLAP_SECONDS : 0));
      const to = Math.min(totalSec, s + SLICE_SECONDS);
      jobs.push({ from, to, idx: jobs.length });
    }

    const lines = [];
    let done = 0;
    let coveredTo = 0;
    const doneFlags = new Array(jobs.length).fill(false);
    // 「连续覆盖」：只有从头到尾一片不缺地转录完，才算覆盖到那么远，
    // 否则并行完成顺序打乱会让上层误以为前面已经听过了。
    const refreshCoverage = (idx) => {
      doneFlags[idx] = true;
      let k = 0;
      while (k < doneFlags.length && doneFlags[k]) k += 1;
      coveredTo = k > 0 ? jobs[k - 1].to : 0;
    };
    const emitPartial = () => {
      emit(id, {
        state: 'running', phase: 'infer',
        progress: Math.round((done / jobs.length) * 100),
        slices: jobs.length, doneSlices: done,
        partial: true, lines: [...lines].sort((a, b) => a.start - b.start),
        coveredTo: Math.round(coveredTo), elapsed: Date.now() - t0
      });
    };

    await new Promise((resolveAll, rejectAll) => {
      let next = 0;
      let active = 0;
      let failed = false;
      const isCancelled = () => cancels.get(id) === true;
      const pump = () => {
        if (failed) return;
        if (isCancelled() && active === 0) return resolveAll();
        if (next >= jobs.length && active === 0) return resolveAll();
        while (!isCancelled() && active < POOL_SIZE && next < jobs.length) {
          const job = jobs[next++];
          const slot = idleSlot(model);
          if (!slot) break;
          active++;
          const slice = audio.slice(Math.floor(job.from * 16000), Math.floor(job.to * 16000));
          inferOn(slot, slice, job.from, model, id, (m) => {
            if (m.phase === 'model') emit(id, { state: 'running', phase: 'model', progress: m.progress || 0, elapsed: Date.now() - t0, pool: pool.length });
          }).then((part) => {
            active--;
            done++;
            refreshCoverage(job.idx);
            lines.push(...part);
            emitPartial();
            pump();
          }).catch((err) => {
            active--;
            failed = true;
            rejectAll(err);
          });
        }
      };
      pump();
      // 所有 worker 都在预热/忙时，pump 会一次都排不上，这里兜底重试
      const retry = setInterval(() => {
        if (failed) return clearInterval(retry);
        if (next >= jobs.length && active === 0) return clearInterval(retry);
        if (active === 0) pump();
      }, 400);
    });

    const seen = new Set();
    const merged = [];
    for (const l of lines.sort((a, b) => a.start - b.start)) {
      const k = `${Math.round(l.start * 10)}|${Math.round(l.end * 10)}|${l.text}`;
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(l);
    }
    emit(id, { state: 'done', phase: 'done', progress: 100, lines: merged, coveredTo: Math.round(coveredTo), cancelled: !!cancels.get(id), elapsed: Date.now() - t0 });
  } catch (e) {
    emit(id, { state: 'error', phase: 'error', error: String((e && e.message) || e), elapsed: Date.now() - t0 });
  } finally {
    cancels.delete(id);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  if (msg.type === 'ASR_RUN') {
    sendResponse({ ok: true, accepted: true });
    run(msg).catch(() => {});
    return false;
  }
  if (msg.type === 'ASR_CANCEL') {
    cancels.set(String(msg.id), true);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'SEGMODEL_RUN') {
    sendResponse({ ok: true, accepted: true });
    runSegmodel(msg).catch(() => {});
    return false;
  }
  if (msg.type === 'ASR_WARM') {
    warmUp(msg.model);
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

chrome.runtime.sendMessage({ type: 'LOCAL_ASR_READY' }).catch(() => {});

/* ---------------- 纯音频片段模型（SponsorSkipperNet 移植） ---------------- */
let segWorker = null;
function ensureSegWorker() {
  if (segWorker) return segWorker;
  segWorker = new Worker('segmodel-worker.js', { type: 'module' });
  segWorker.onmessage = (e) => {
    const m = e.data || {};
    if (m.type === 'ready') { emitSeg(m.id || 'warm', { state: 'ready', ok: m.ok, error: m.error }); return; }
    if (!m.id) return;
    emitSeg(m.id, m);
  };
  segWorker.onerror = (e) => {
    const msg = (e && (e.message || e.filename)) || 'segmodel worker error';
    for (const id of segJobs.keys()) emitSeg(id, { state: 'error', error: String(msg) });
    segJobs.clear();
    segWorker = null;
  };
  return segWorker;
}
const segJobs = new Map();

async function runSegmodel({ id, b64, maxSeconds }) {
  try {
    emitSeg(id, { state: 'running', phase: 'decode', progress: 0 });
    let audio = await decodeTo16k(b64);
    const cap = Math.max(1, Number(maxSeconds) || 600);
    if (audio.length > cap * 16000) audio = audio.slice(0, cap * 16000);
    segJobs.set(id, true);
    emitSeg(id, { state: 'running', phase: 'encode', progress: 0, seconds: Math.round(audio.length / 16000) });
    // 照 SponsorSkipperNet：推理直接跑在 offscreen 文档里（他们就是 offscreen/index.ts）
    const { runSegmodelDoc } = await import('./segmodel-doc.js');
    const res = await runSegmodelDoc({
      audio,
      maxSeconds: cap,
      onProgress: (p) => emitSeg(id, p)
    });
    emitSeg(id, res);
  } catch (e) {
    emitSeg(id, { state: 'error', error: String((e && e.message) || e) });
  }
}