// 本地识别的工作线程：把 WASM 推理从 offscreen 文档的主线程挪到这里，
// 否则推理期间整个扩展渲染进程被占死，点插件图标弹 popup 会像卡住一样。
// 支持按窗口切片推理：每片结果立刻回传，上层可以边识别边跳广告。
// 注意：Worker 里没有 AudioContext，所以解码仍在 offscreen 文档里做，这里只收 16k Float32。
import { pipeline, env } from '../vendor/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.proxy = false;

try {
  env.backends.onnx.logLevel = 'error';
} catch {}
try {
  const IS = env.backends?.onnx?.InferenceSession;
  if (IS && typeof IS.create === 'function' && !IS.create.__asiPatched) {
    const orig = IS.create.bind(IS);
    const patched = (model, options = {}) => orig(model, { logSeverityLevel: 3, logVerbosityLevel: 0, ...options });
    patched.__asiPatched = true;
    IS.create = patched;
  }
} catch {}
try {
  const NOISE = /onnxruntime|CleanUnusedInitializers|Removing initializer|Some nodes were not assigned/i;
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      const text = args.map((a) => (typeof a === 'string' ? a : '')).join(' ');
      if (NOISE.test(text)) return;
      orig(...args);
    };
  }
} catch {}

let pipe = null;
let pipeModel = '';

async function loadPipe(model, id) {
  if (pipe && pipeModel === model) return pipe;
  pipe = null;
  pipeModel = '';
  self.postMessage({ id, phase: 'model', progress: 0 });
  pipe = await pipeline('automatic-speech-recognition', model, {
    quantized: true,
    progress_callback: (x) => {
      if (x && x.status === 'progress' && typeof x.progress === 'number') {
        self.postMessage({ id, phase: 'model', progress: Math.round(x.progress), file: x.file || '' });
      }
    }
  });
  pipeModel = model;
  return pipe;
}

self.onmessage = async (e) => {
  const msg = e.data || {};

  // 预热：页面一开始就把模型加载好，别等音频到了再下载
  if (msg.warm) {
    try {
      await loadPipe(msg.model || 'Xenova/whisper-tiny', 'warm');
      self.postMessage({ warm: true, ok: true, model: msg.model });
    } catch (err) {
      self.postMessage({ warm: true, ok: false, error: String((err && err.message) || err) });
    }
    return;
  }

  const { id, audio, model, offset } = msg;
  if (!id || !audio) return;
  const off = Number(offset) || 0;
  try {
    const p = await loadPipe(model || 'Xenova/whisper-tiny', id);
    const out = await p(audio, {
      language: 'zh',
      task: 'transcribe',
      return_timestamps: true,
      chunk_length_s: 30,
      stride_length_s: 5
    });
    const chunks = Array.isArray(out?.chunks) ? out.chunks : [];
    const lines = chunks
      .map((c) => {
        const ts = Array.isArray(c.timestamp) ? c.timestamp : [null, null];
        const start = (Number(ts[0]) || 0) + off;
        return { start, end: (Number(ts[1]) || (Number(ts[0]) || 0) + 2) + off, text: String(c.text || '').trim() };
      })
      .filter((x) => x.text && x.end > x.start);
    self.postMessage({ id, partial: true, lines, text: String(out?.text || '').slice(0, 2000) });
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
