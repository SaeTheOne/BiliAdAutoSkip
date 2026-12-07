import { DEFAULT_RULES } from './rules.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_CFG = {
  schema: 6,
  enabled: true,
  sbServers: ['https://bsb.prts.cc', 'https://bsb.mugendaimewtype.com'],
  sbCategories: ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro'],
  subtitle: { enabled: true },
  asr: {
    enabled: true,
    provider: 'local',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: '',
    model: 'whisper-large-v3-turbo',
    language: 'zh',
    localModel: 'Xenova/whisper-tiny',
    maxMinutes: 10,
    maxBytes: 24 * 1024 * 1024
  },
  segmodel: { enabled: true, maxMinutes: 20, sponsorThreshold: 0.85 },
  whitelist: { mids: [], bvids: [] },
  sbMinTrustedSec: 8,             // 空降助手给的片段总时长低于这个值就当作坏数据，改用本地识别
  contribute: {
    mode: 'ask',                      // ask=跳过成功后询问 / auto=直接上传 / off=关闭
    category: 'sponsor',
    minDurationSec: 3
  },
  llm: {
    enabled: false,
    provider: 'ollama',                 // ollama | openai
    baseUrl: 'http://127.0.0.1:11434',
    model: 'qwen2.5:7b',
    apiKey: '',
    timeoutMs: 60000,
    maxSegments: 10
  },
  debug: { enabled: false, seed: [] },
  ui: { toast: true, toastSeconds: 3 },
  rules: DEFAULT_RULES
};

function merge(base, patch) {
  if (Array.isArray(base)) return Array.isArray(patch) ? patch : base;
  if (base && typeof base === 'object') {
    const out = { ...base };
    for (const k of Object.keys(patch || {})) {
      out[k] = k in base ? merge(base[k], patch[k]) : patch[k];
    }
    return out;
  }
  return patch === undefined ? base : patch;
}

const EXAMPLE_RULE_ID = 'g_opgaming';
const LEGACY_EXAMPLE_ID = 'v_opgaming_bv1y7cpzbecq';

// schema 1 -> 2：补上「示例·OPGaming口播」单视频规则和 llm 配置
function migrate(cfg) {
  if (Number(cfg.schema) < 2) {
    if (Array.isArray(cfg.rules) && !cfg.rules.some((r) => r.id === EXAMPLE_RULE_ID)) {
      const example = DEFAULT_RULES.find((r) => r.id === EXAMPLE_RULE_ID);
      if (example) cfg.rules.push({ ...example });
    }
    cfg.schema = 2;
  }
  // schema 3：示例规则的容错写法升级（语音识别会给繁体/同音字）
  if (Number(cfg.schema) < 3) {
    const rule = (cfg.rules || []).find((r) => r.id === EXAMPLE_RULE_ID || r.id === LEGACY_EXAMPLE_ID);
    const fresh = DEFAULT_RULES.find((r) => r.id === EXAMPLE_RULE_ID);
    if (rule && fresh && String(rule.pattern) !== String(fresh.pattern)) {
      rule.pattern = fresh.pattern;
      rule.flags = fresh.flags;
    }
    cfg.schema = 3;
  }
  // schema 4：maxMinutes 默认 30 → 10（有「命中即停」兜底，10 分钟够覆盖片头/片中广告）
  if (Number(cfg.schema) < 4) {
    if (!cfg.asr) cfg.asr = {};
    if (Number(cfg.asr.maxMinutes) === 30 || cfg.asr.maxMinutes == null) cfg.asr.maxMinutes = 10;
    cfg.schema = 4;
  }
  // schema 5：投稿从「默认自动上传」改成「跳过成功后询问」
  if (Number(cfg.schema) < 5) {
    if (!cfg.contribute) cfg.contribute = {};
    if (cfg.contribute.mode == null) {
      cfg.contribute.mode = cfg.contribute.enabled === false ? 'off' : 'ask';
    }
    delete cfg.contribute.enabled;
    cfg.schema = 5;
  }
  // schema 6：OPGaming 规则从「仅 BV1Y7CPzbECQ」升级成「全局生效」
  if (Number(cfg.schema) < 6) {
    const list = Array.isArray(cfg.rules) ? cfg.rules : (cfg.rules = []);
    const fresh = DEFAULT_RULES.find((r) => r.id === EXAMPLE_RULE_ID);
    const legacy = list.find((r) => r.id === LEGACY_EXAMPLE_ID);
    if (legacy) {
      legacy.id = EXAMPLE_RULE_ID;
      legacy.name = (fresh && fresh.name) || 'OPGaming口播（全局）';
      legacy.scope = 'global';
      legacy.videoKey = null;
      if (fresh) { legacy.pattern = fresh.pattern; legacy.flags = fresh.flags; }
    } else if (!list.some((r) => r.id === EXAMPLE_RULE_ID) && fresh) {
      list.push({ ...fresh });
    }
    cfg.schema = 6;
  }
  return cfg;
}

export async function getCfg() {
  const got = await chrome.storage.local.get('cfg');
  const stored = got.cfg || null;
  let cfg = merge(DEFAULT_CFG, stored || {});
  const from = stored ? Number(stored.schema || 1) : DEFAULT_CFG.schema;
  if (from < DEFAULT_CFG.schema) {
    cfg = migrate(cfg);
    try { await chrome.storage.local.set({ cfg }); } catch {}
  }
  return cfg;
}

export async function saveCfg(patch) {
  const cur = await getCfg();
  const next = merge(cur, patch || {});
  next.schema = DEFAULT_CFG.schema;
  await chrome.storage.local.set({ cfg: next });
  return next;
}

export async function cacheGet(key) {
  const k = 'c:' + key;
  const got = await chrome.storage.local.get(k);
  const rec = got[k];
  if (!rec) return null;
  if (rec.t && Date.now() > rec.t) { chrome.storage.local.remove(k).catch(() => {}); return null; }
  return rec.v;
}

export async function cacheSet(key, value, ttlMs) {
  const k = 'c:' + key;
  try {
    await chrome.storage.local.set({ [k]: { v: value, t: ttlMs ? Date.now() + ttlMs : 0 } });
  } catch (e) {
    // 配额超了就把缓存键清一遍再写一次
    try {
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all).filter((x) => x.startsWith('c:'));
      if (keys.length) await chrome.storage.local.remove(keys);
      await chrome.storage.local.set({ [k]: { v: value, t: ttlMs ? Date.now() + ttlMs : 0 } });
    } catch {}
  }
}

export async function cacheDel(prefix) {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((x) => x.startsWith('c:' + (prefix || '')));
  if (keys.length) await chrome.storage.local.remove(keys);
}

export const BROWSER_UA = UA;
