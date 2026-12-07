import { getCfg, saveCfg, cacheGet, cacheSet, cacheDel, DEFAULT_CFG } from './store.js';
import { runRules, ruleScope } from './rules.js';
import { sbQuery } from './sb.js';
import { getView, getSubtitleLines, getAudioUrl } from './bili.js';
import { transcribe } from './asr.js';
import { llmFindAds, detectOllama } from './llm.js';
import { contribute, fixSegments } from './contrib.js';

chrome.runtime.onInstalled.addListener(async () => {
  const cfg = await getCfg();
  await saveCfg(cfg); // 落地默认规则
  chrome.alarms.create('asi-clean', { periodInMinutes: 720 });
});

chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name !== 'asi-clean') return;
  const all = await chrome.storage.local.get(null);
  const now = Date.now();
  const dead = Object.keys(all).filter((k) => k.startsWith('c:') && all[k] && all[k].t && all[k].t < now);
  if (dead.length) await chrome.storage.local.remove(dead);
});

// 规则先行；全不命中且开了 LLM 兜底，就把时间轴丢给 Ollama / OpenAI 兼容接口
async function runAndMaybeLlm({ lines, duration, cfg, bvid, cid, mid }) {
  const r = runRules(lines, { rules: cfg.rules, bvid, cid, duration, mid });
  if (r.segments.length) {
    return { segments: r.segments, ruleName: r.ruleName, ruleId: r.ruleId, hitCount: r.hitCount, tried: r.tried, via: 'rules' };
  }
  if (cfg.llm?.enabled) {
    try {
      const llm = await llmFindAds({ lines, duration: duration || r.duration, cfg: cfg.llm });
      if (llm.segments?.length) {
        return {
          segments: llm.segments,
          ruleName: 'LLM(' + (cfg.llm.model || 'llm') + ')',
          ruleId: 'llm',
          tried: r.tried,
          via: 'llm',
          llmMs: llm.ms
        };
      }
      return { segments: [], ruleName: null, tried: r.tried, via: 'none', llmNote: llm.skipped || 'llm_empty' };
    } catch (e) {
      return { segments: [], ruleName: null, tried: r.tried, via: 'none', llmError: String(e && e.message || e) };
    }
  }
  return { segments: [], ruleName: null, tried: r.tried, via: 'none' };
}

function pickPage(view, p) {
  const pages = Array.isArray(view.pages) ? view.pages : [];
  const hit = pages.find((x) => Number(x.page) === Number(p)) || pages[0];
  return {
    cid: hit ? hit.cid : view.cid,
    duration: hit ? hit.duration : view.duration,
    part: hit ? hit.part : view.title,
    page: hit ? hit.page : 1
  };
}

async function resolveEnter({ bvid, p }, sender) {
  const cfg = await getCfg();
  if (!cfg.enabled) return { ok: true, state: 'disabled' };

  let view;
  try {
    view = await getView(bvid);
  } catch (e) {
    return { ok: true, state: 'error', reason: '取视频信息失败: ' + (e.message || e) };
  }

  const page = pickPage(view, p);
  const cid = String(page.cid);
  const duration = Number(page.duration) || Number(view.duration) || 0;
  // 记住最近一个视频和 UP 主，设置页可以直接「填入当前UP主」
  try {
    await chrome.storage.session.set({
      lastVideo: { bvid, mid: view.owner?.mid ?? null, name: view.owner?.name || '', title: view.title || '', at: Date.now() }
    });
  } catch {}
  const base = {
    bvid, cid, duration,
    title: view.title,
    owner: { mid: view.owner?.mid, name: view.owner?.name },
    asr: {
      enabled: !!cfg.asr?.enabled,
      provider: cfg.asr?.provider === 'local' ? 'local' : 'cloud',
      localModel: cfg.asr?.localModel || 'Xenova/whisper-tiny',
      model: cfg.asr?.model,
      hasKey: cfg.asr?.provider === 'local' ? !!cfg.asr?.enabled : !!(cfg.asr?.enabled && cfg.asr?.apiKey)
    },
    debug: !!cfg.debug?.enabled
  };

  if ((cfg.whitelist?.mids || []).includes(view.owner?.mid) || (cfg.whitelist?.bvids || []).includes(bvid)) {
    return { ...base, state: 'whitelist' };
  }

  // 本地识别：一进页面就把模型（可能是首次 39MB 下载）预热起来，
  // 别等音频下完再下模型，这样"边看边识别"才来得及
  if (cfg.asr?.provider === 'local' && cfg.asr?.enabled) {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ target: 'offscreen', type: 'ASR_WARM', model: cfg.asr.localModel }))
      .catch(() => {});
  }

  // 1) 自测种子（调试用，等价于 ASR 输出）
  if (cfg.debug?.enabled && Array.isArray(cfg.debug.seed) && cfg.debug.seed.length) {
    const r = await runAndMaybeLlm({ lines: cfg.debug.seed, duration, cfg, bvid, cid });
    return { ...base, state: r.segments.length ? 'ok' : 'no_match', source: 'seed', ...r };
  }

  // 2) 缓存
  const cached = await cacheGet('res2.' + bvid + '_' + cid);
  if (cached) return { ...base, ...cached, state: cached.segments?.length ? 'ok' : 'no_data', cached: true };

  // 3) 小电视空降助手（SponsorBlock 兼容接口）
  const sb = await sbQuery(bvid, cfg);
  if (sb.segments.length) {
    // 服务端片段可能是自动投稿进来的坏数据（比如只标了 6 秒的开头一句）。
    // 太短就不可信：跳过它，继续走下面的字幕 / 本地识别。
    const sbTotal = sb.segments.reduce((n, s) => n + (s.end - s.start), 0);
    const minTrust = Number(cfg.sbMinTrustedSec ?? 8);
    if (sbTotal >= minTrust || !(cfg.asr?.enabled || cfg.subtitle?.enabled)) {
      const payload = { state: 'ok', source: 'sponsorblock', segments: sb.segments, ruleName: 'SponsorBlock', ruleId: 'sponsorblock', tried: [] };
      await cacheSet('res2.' + bvid + '_' + cid, payload, 6 * 3600e3);
      return { ...base, ...payload };
    }
    base.sbIgnored = { total: Math.round(sbTotal * 10) / 10, minTrust, segments: sb.segments.map((s) => [s.start, s.end]) };
  }

  // 4) B站字幕（先页面世界 fetch，再后台 fetch）
  if (cfg.subtitle?.enabled) {
    try {
      const tabId = sender?.tab?.id ?? null;
      const sub = await getSubtitleLines(bvid, view.aid, cid, tabId);
      const validLines = sub.lines.filter((x) => x.text);
      const chars = validLines.reduce((n, x) => n + x.text.length, 0);
      if (validLines.length >= 5 && chars >= 50) {
        const r = await runAndMaybeLlm({ lines: validLines, duration, cfg, bvid, cid, mid: view.owner?.mid });
        if (r.segments.length) {
          const payload = { state: 'ok', source: 'subtitle', subtitleLabel: sub.label, subtitleVia: sub.via || null, ...r };
          await cacheSet('res2.' + bvid + '_' + cid, payload, 7 * 86400e3);
          // 自动上传模式才会直接传；询问模式留给页面弹窗问用户
          if ((cfg.contribute?.mode || 'ask') === 'auto') {
            contribute({ cfg, bvid, cid, duration, segments: r.segments, source: 'subtitle' }).catch(() => {});
          }
          return { ...base, ...payload };
        }
        return { ...base, state: 'no_match', source: 'subtitle', subtitleLabel: sub.label, tried: r.tried, llmError: r.llmError, llmNote: r.llmNote };
      }
      base.subtitle = { reason: sub.reason || 'empty', via: sub.via || null };
    } catch (e) {
      base.subtitle = { reason: 'error: ' + (e.message || e) };
    }
  }

  // 5) 音频转录
  if (!cfg.asr?.enabled) return { ...base, state: 'no_data', reason: '字幕不可用且转录已关闭' };
  let audio;
  try {
    audio = await getAudioUrl(bvid, cid);
  } catch (e) {
    return { ...base, state: 'no_data', reason: '取音频失败: ' + (e.message || e) };
  }
  return { ...base, state: 'need_audio', audioUrl: audio.url, audioInfo: { id: audio.id, bandwidth: audio.bandwidth } };
}

async function ensureOffscreen() {
  try {
    if (chrome.offscreen?.hasDocument) {
      const has = await chrome.offscreen.hasDocument();
      if (has) return true;
    }
    await chrome.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['WORKERS'],
      justification: '浏览器内本地语音识别'
    });
    return true;
  } catch (e) {
    const m = String(e && e.message || e);
    if (/single offscreen|already/i.test(m)) return true;
    throw e;
  }
}

async function startLocalAsr({ id, b64, model }) {
  const cfg = await getCfg();
  await ensureOffscreen();
  const rid = id || ('l' + Date.now().toString(36));
  await chrome.storage.session.set({ ['asr:' + rid]: { id: rid, state: 'queued', phase: 'start', at: Date.now() } });
  const maxSeconds = Math.min(Number(cfg.asr?.maxMinutes || 30) * 60, 4 * 3600);
  const payload = { target: 'offscreen', type: 'ASR_RUN', id: rid, b64, model: model || cfg.asr?.localModel, maxSeconds };
  for (let i = 0; i < 5; i++) {
    try {
      await chrome.runtime.sendMessage(payload);
      return { ok: true, id: rid };
    } catch (e) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return { ok: false, id: rid, error: 'offscreen 未就绪' };
}

async function handle(msg, sender) {
  switch (msg?.type) {
    case 'GET_CFG': return { ok: true, cfg: await getCfg() };
    case 'SAVE_CFG': return { ok: true, cfg: await saveCfg(msg.cfg || {}) };
    case 'RESET_CFG': { const c = await getCfg(); await saveCfg({ rules: DEFAULT_CFG.rules }); return { ok: true, cfg: c }; }
    case 'VIDEO_ENTER': return { ok: true, ...(await resolveEnter(msg, sender)) };
    case 'RUN_LINES': {
      const cfg = await getCfg();
      const r = await runAndMaybeLlm({ lines: msg.lines || [], duration: msg.duration, cfg, bvid: msg.bvid, cid: msg.cid, mid: msg.mid });
      return { ok: true, ...r };
    }
    case 'TEST_LLM': {
      const cfg = await getCfg();
      const llm = { ...cfg.llm, ...(msg.llm || {}) };
      const detect = await detectOllama(llm);
      let probe = null;
      if (msg.withProbe) {
        const lines = [
          { start: 3, end: 6, text: '大家好，今天聊聊新版本' },
          { start: 14, end: 17, text: '本期视频由某某加速器独家赞助' },
          { start: 80, end: 83, text: '想认真把游戏打好，来某某点cn' }
        ];
        try {
          const r = await llmFindAds({ lines, duration: 120, cfg: { ...llm, enabled: true } });
          probe = r.segments;
        } catch (e) {
          probe = { error: String(e && e.message || e) };
        }
      }
      return { ok: true, detect, probe };
    }
    case 'ASR_AUDIO': {
      const cfg = await getCfg();
      try {
        const lines = await transcribe({ b64: msg.b64, mime: msg.mime, filename: msg.filename, offset: msg.offset, cfg: cfg.asr });
        return { ok: true, lines };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    }
    case 'COMMIT_RESULT': {
      const { bvid, cid, payload, ttl } = msg;
      await cacheSet('res2.' + bvid + '_' + cid, payload, ttl || 7 * 86400e3);
      return { ok: true };
    }
    case 'AUDIO_URL': {
      try {
        const a = await getAudioUrl(msg.bvid, msg.cid);
        return { ok: true, ...a };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    }
    case 'VOID': return { ok: true };
    case 'SEGMODEL_START': {
      const cfg = await getCfg();
      await ensureOffscreen();
      const rid = msg.id || ('s' + Date.now().toString(36));
      await chrome.storage.session.set({ ['seg:' + rid]: { id: rid, state: 'queued', phase: 'start', at: Date.now() } });
      const maxSeconds = Math.min(Number(cfg.segmodel?.maxMinutes || 20) * 60, 4 * 3600);
      const payload = { target: 'offscreen', type: 'SEGMODEL_RUN', id: rid, b64: msg.b64, maxSeconds };
      for (let i = 0; i < 5; i++) {
        try { await chrome.runtime.sendMessage(payload); return { ok: true, id: rid }; }
        catch (e) { await new Promise((r) => setTimeout(r, 300)); }
      }
      return { ok: false, error: 'offscreen 不可用' };
    }
    case 'SEGMODEL_POLL': {
      const k = 'seg:' + msg.id;
      const st = (await chrome.storage.session.get(k))[k] || null;
      return { ok: true, state: st };
    }
    case 'LOCAL_ASR_POLL': {
      const k = 'asr:' + msg.id;
      const st = (await chrome.storage.session.get(k))[k] || null;
      return { ok: true, state: st };
    }
    case 'ADD_UP_RULE': {
      const mid = String(msg.mid || '').trim();
      if (!/^\d+$/.test(mid)) return { ok: false, error: 'mid 必须是纯数字' };
      await chrome.storage.local.set({ pendingUpRule: { mid, name: msg.name || '', at: Date.now() } });
      try {
        if (chrome.runtime.openOptionsPage) await chrome.runtime.openOptionsPage();
        else await chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
      } catch {}
      return { ok: true, mid };
    }
    case 'EXCLUDE_RULE': {
      const cfg = await getCfg();
      const rule = (cfg.rules || []).find((r) => r.id === msg.ruleId);
      if (!rule) return { ok: false, error: '没找到这条规则：' + msg.ruleId };
      if (msg.bvid && ruleScope(rule) !== 'global') {
        return { ok: false, error: '这条规则已经是「' + (ruleScope(rule) === 'video' ? '单视频' : '单UP') + '」规则，只对那一个目标生效，不需要再排除视频' };
      }
      rule.exclude = rule.exclude || { bvids: [], mids: [] };
      if (msg.bvid) rule.exclude.bvids = [...new Set([...(rule.exclude.bvids || []).map(String), String(msg.bvid)])];
      if (msg.mid) rule.exclude.mids = [...new Set([...(rule.exclude.mids || []).map(String), String(msg.mid)])];
      const next = await saveCfg({ rules: cfg.rules });
      try {
        if (msg.bvid) {
          await cacheDel('res2.' + msg.bvid);
          await cacheDel('sb.' + msg.bvid);
        }
      } catch {}
      return { ok: true, exclude: rule.exclude, ruleName: rule.name, cfg: next };
    }
    case 'FIX_SEGMENTS': {
      const cfg = await getCfg();
      const r = await fixSegments({ cfg, bvid: msg.bvid, cid: msg.cid, duration: msg.duration, segments: msg.segments, oldUuids: msg.oldUuids });
      // 清掉本地缓存与服务端片段缓存，下一次进视频就能拿到纠正后的数据
      try {
        await cacheDel('res2.' + msg.bvid + '_' + msg.cid);
        await cacheDel('sb.' + msg.bvid);
      } catch {}
      return { ok: !!r.submit?.ok, result: r };
    }
    case 'CONTRIBUTE': {
      const cfg = await getCfg();
      const r = await contribute({ cfg, bvid: msg.bvid, cid: msg.cid, duration: msg.duration, segments: msg.segments, source: msg.source });
      return { ok: !!r.ok, result: r };
    }
    case 'LOCAL_ASR_CANCEL': {
      try {
        await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ASR_CANCEL', id: msg.id });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    }
    case 'LOCAL_ASR_START': return { ok: true, ...(await startLocalAsr(msg)) };
    case 'LOCAL_ASR_FORCE_OFFSCREEN': { await ensureOffscreen(); return { ok: true }; }
    case 'RESCAN': {
      await cacheDel('res2.' + msg.bvid); await cacheDel('res.' + msg.bvid);
      await cacheDel('sb.' + msg.bvid);
      return { ok: true };
    }
    case 'BADGE': {
      const tabId = sender?.tab?.id;
      if (tabId != null) {
        const text = msg.text ? String(msg.text).slice(0, 6) : '';
        chrome.action.setBadgeText({ tabId, text }).catch(() => {});
        chrome.action.setBadgeBackgroundColor({ tabId, color: msg.color || '#fb7299' }).catch(() => {});
      }
      return { ok: true };
    }
    case 'OPEN_OPTIONS': {
      chrome.runtime.openOptionsPage();
      return { ok: true };
    }
    default: return { ok: false, error: 'unknown message: ' + msg?.type };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  // 纯音频模型的进度/结果
  if (msg.type === 'SEGMODEL_EVENT') {
    (async () => {
      try {
        const k = 'seg:' + msg.id;
        const cur = (await chrome.storage.session.get(k))[k] || { id: msg.id };
        await chrome.storage.session.set({ [k]: { ...cur, ...msg, at: Date.now() } });
      } catch {}
    })();
    return false;
  }
  // offscreen 里的本地识别进度/结果，统一落到 storage.session 给 content 轮询
  if (msg.type === 'LOCAL_ASR_EVENT') {
    (async () => {
      try {
        const k = 'asr:' + msg.id;
        const cur = (await chrome.storage.session.get(k))[k] || { id: msg.id };
        await chrome.storage.session.set({ [k]: { ...cur, ...msg, at: Date.now() } });
      } catch {}
    })();
    return false;
  }
  if (msg.target === 'offscreen' || msg.type === 'LOCAL_ASR_READY') return false;

  handle(msg, sender)
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
  return true;
});

// 首次安装/加载时确保规则落地
(async () => {
  try {
    await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
  } catch {}
  const got = await chrome.storage.local.get('cfg');
  if (!got.cfg) await saveCfg(DEFAULT_CFG);
})();
