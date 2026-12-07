// LLM 兜底识别：正则全不命中时，把带时间戳的文本丢给本地 Ollama / 任意 OpenAI 兼容接口，
// 让它直接吐出广告区间。Ollama 只负责"判断哪几段是广告"，不做语音识别。
import { BROWSER_UA } from './store.js';

const SYS = [
  '你是视频广告片段标注器。输入是带时间戳的字幕或语音转录，每行格式 [开始秒-结束秒] 文本。',
  '任务：找出其中属于广告/赞助/商务推广/引流口播的片段。',
  '只输出 JSON，不要解释，格式：',
  '{"segments":[{"start":数字秒,"end":数字秒,"reason":"不超过12字的原因"}]}',
  '要求：start<end 且都落在 0 到视频总时长之内；相邻且属于同一段广告的应合并为一段；',
  '没有广告就输出 {"segments":[]}。宁可漏标也不要标错正常内容。'
].join('\n');

function timelineText(lines, limit = 12000) {
  const rows = [];
  let chars = 0;
  for (const l of lines) {
    const row = `[${Number(l.start).toFixed(1)}-${Number(l.end).toFixed(1)}] ${String(l.text).replace(/\s+/g, ' ')}`;
    if (chars + row.length > limit) break;
    rows.push(row);
    chars += row.length;
  }
  return rows.join('\n');
}

function stripFence(s) {
  const t = String(s || '').trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return m ? m[1].trim() : t;
}

function parseSegments(text, duration, maxSegments) {
  let raw;
  try {
    raw = JSON.parse(stripFence(text));
  } catch {
    const m = stripFence(text).match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (!m) throw new Error('模型没返回 JSON');
    raw = JSON.parse(m[0]);
  }
  const arr = Array.isArray(raw) ? raw : (Array.isArray(raw.segments) ? raw.segments : []);
  const cap = Number.isFinite(duration) && duration > 0 ? duration : 1e9;
  const out = [];
  for (const s of arr.slice(0, 200)) {
    let start = Number(s.start ?? s.from ?? s.begin);
    let end = Number(s.end ?? s.to ?? s.finish);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end < start) [start, end] = [end, start];
    start = Math.max(0, start);
    end = Math.min(cap, end);
    if (end - start < 1) continue;
    out.push({ start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100, reason: String(s.reason || s.label || 'LLM') });
  }
  out.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const s of out) {
    const last = merged[merged.length - 1];
    if (last && s.start - last.end <= 1) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  return merged.slice(0, maxSegments || 10).map((s, i) => ({
    id: 'llm:' + i,
    start: s.start,
    end: s.end,
    action: 'skip',
    ruleId: 'llm',
    ruleName: 'LLM 兜底',
    reason: s.reason
  }));
}

async function postJson(url, body, headers, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 60000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'User-Agent': BROWSER_UA, ...headers },
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    const text = await r.text();
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + text.slice(0, 160));
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

// 探测本地 Ollama
export async function detectOllama(cfg) {
  const base = String(cfg.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '').replace(/\/api$/, '');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 3000);
  try {
    const r = await fetch(base + '/api/tags', { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return { ok: true, base, models: (j.models || []).map((m) => m.name) };
  } catch (e) {
    return { ok: false, base, error: String(e && e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

export async function llmFindAds({ lines, duration, cfg }) {
  if (!cfg || !cfg.enabled) return { segments: [], skipped: 'disabled' };
  if (!Array.isArray(lines) || lines.length < 3) return { segments: [], skipped: 'too_few_lines' };

  const base = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!base) return { segments: [], skipped: 'no_base' };

  const user = `视频总时长：${Math.round(Number(duration) || 0)} 秒\n时间轴：\n${timelineText(lines)}`;
  const t0 = Date.now();

  if (cfg.provider === 'ollama') {
    const j = await postJson(base + '/api/chat', {
      model: cfg.model || 'qwen2.5:7b',
      messages: [{ role: 'system', content: SYS }, { role: 'user', content: user }],
      stream: false,
      format: 'json',
      options: { temperature: 0 }
    }, {}, cfg.timeoutMs);
    const content = j?.message?.content ?? j?.response ?? '';
    return { segments: parseSegments(content, duration, cfg.maxSegments), ms: Date.now() - t0, model: cfg.model };
  }

  const j = await postJson(base + '/chat/completions', {
    model: cfg.model || 'qwen2.5:7b',
    messages: [{ role: 'system', content: SYS }, { role: 'user', content: user }],
    temperature: 0,
    response_format: { type: 'json_object' }
  }, cfg.apiKey ? { authorization: 'Bearer ' + cfg.apiKey } : {}, cfg.timeoutMs);
  const content = j?.choices?.[0]?.message?.content ?? '';
  return { segments: parseSegments(content, duration, cfg.maxSegments), ms: Date.now() - t0, model: cfg.model };
}
