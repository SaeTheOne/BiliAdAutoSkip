import { runRules } from '../background/rules.js';

const $ = (id) => document.getElementById(id);
let cfg = null;
let editingId = null;
const uid = () => 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------- 载入 / 渲染 ---------- */
async function load() {
  const got = await chrome.storage.local.get('cfg');
  cfg = got.cfg || {};
  cfg.rules = Array.isArray(cfg.rules) ? cfg.rules : [];
  cfg.subtitle = cfg.subtitle || { enabled: true };
  cfg.asr = cfg.asr || {};
  cfg.debug = cfg.debug || { enabled: false, seed: [] };
  cfg.ui = cfg.ui || { toast: true, toastSeconds: 3 };
  cfg.llm = cfg.llm || { enabled: false, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b', apiKey: '', timeoutMs: 60000, maxSegments: 10 };

  $('enabled').checked = cfg.enabled !== false;
  $('subtitleEnabled').checked = cfg.subtitle.enabled !== false;
  $('asrEnabled').checked = cfg.asr.enabled !== false;
  $('toastEnabled').checked = cfg.ui.toast !== false;
  cfg.segmodel = cfg.segmodel || { enabled: true, maxMinutes: 20 };
  $('segmodelEnabled').checked = cfg.segmodel.enabled !== false;  cfg.contribute = cfg.contribute || { mode: 'ask', category: 'sponsor', minDurationSec: 3 };
  $('contributeMode').value = cfg.contribute.mode || 'ask';
  $('asrBaseUrl').value = cfg.asr.baseUrl || '';
  $('asrProvider').value = cfg.asr.provider === 'local' ? 'local' : 'cloud';
  $('asrLocalModel').value = cfg.asr.localModel || 'Xenova/whisper-tiny';
  $('asrKey').value = cfg.asr.apiKey || '';
  $('asrModel').value = cfg.asr.model || 'whisper-large-v3-turbo';
  $('asrLanguage').value = cfg.asr.language || 'zh';
  $('asrMaxMinutes').value = cfg.asr.maxMinutes || 30;
  $('debugEnabled').checked = !!cfg.debug.enabled;
  $('debugSeed').value = cfg.debug.seed?.length ? JSON.stringify(cfg.debug.seed, null, 1) : '';

  $('llmEnabled').checked = !!cfg.llm.enabled;
  $('llmProvider').value = cfg.llm.provider === 'openai' ? 'openai' : 'ollama';
  $('llmBaseUrl').value = cfg.llm.baseUrl || '';
  $('llmModel').value = cfg.llm.model || '';
  $('llmKey').value = cfg.llm.apiKey || '';
  $('llmTimeout').value = cfg.llm.timeoutMs || 60000;
  $('llmMaxSeg').value = cfg.llm.maxSegments || 10;

  // 最近视频提示：随时可以「填入当前UP主」
  try {
    const { lastVideo } = await chrome.storage.session.get('lastVideo');
    if (lastVideo?.mid) {
      $('lastVideoBox').textContent = `最近视频：${lastVideo.bvid || '?'} ｜ UP主：${lastVideo.name || '?'}（mid ${lastVideo.mid}）`;
    }
  } catch {}

  // 从 UP 主空间页点按钮过来的：自动新建一条单UP规则
  try {
    const { pendingUpRule } = await chrome.storage.local.get('pendingUpRule');
    if (pendingUpRule?.mid) {
      await chrome.storage.local.remove('pendingUpRule');
      newRule('up', { mid: pendingUpRule.mid });
      await chrome.storage.local.set({ cfg });   // 立刻落盘，避免用户没点保存就丢了
    }
  } catch {}

  render();
}

// 范围不用手选：填了 bvid 就是单视频，填了 mid 就是单UP，都空就是全局
function scopeOf(r) {
  if (r.videoKey && String(r.videoKey.bvid || '').trim()) return 'video';
  if (r.upKey && String(r.upKey.mid || '').trim()) return 'up';
  return 'global';
}
const SCOPE_TAG = { video: '单视频', up: '单UP', global: '全局' };
const SCOPE_RANK = { video: 0, up: 1, global: 2 };

function render() {
  const tb = $('ruleTable').querySelector('tbody');
  const list = [...cfg.rules].map((r, i) => ({ r, i }));
  // 展示顺序 = 实际优先级顺序
  list.sort((a, b) => {
    const sa = SCOPE_RANK[scopeOf(a.r)], sb = SCOPE_RANK[scopeOf(b.r)];
    if (sa !== sb) return sa - sb;
    return (a.r.order ?? 999) - (b.r.order ?? 999);
  });
  tb.innerHTML = list.map(({ r, i }) => `
    <tr data-id="${esc(r.id)}">
      <td><input type="checkbox" data-act="toggle" ${r.enabled !== false ? 'checked' : ''}></td>
      <td>${esc(r.name)}${r.spanFill ? ' <span class="tag">span</span>' : ''}</td>
      <td><span class="tag ${scopeOf(r) === 'global' ? '' : 'video'}">${SCOPE_TAG[scopeOf(r)]}</span></td>
      <td>${esc(r.order ?? 999)}</td>
      <td class="mono">${esc(r.pattern)}</td>
      <td>
        <button class="mini" data-act="up">↑</button>
        <button class="mini" data-act="down">↓</button>
        <button class="mini" data-act="edit">编辑</button>
        <button class="mini" data-act="del">删</button>
      </td>
    </tr>`).join('') || '<tr><td colspan="6" class="hint">还没有规则</td></tr>';
  if (editingId && !cfg.rules.some((r) => r.id === editingId)) editingId = null;
  renderEditor();
}

/* ---------- 编辑器 ---------- */
function renderEditor() {
  const box = $('editor');
  const r = cfg.rules.find((x) => x.id === editingId);
  if (!r) { box.innerHTML = '<span class="hint">请点上面的「编辑」</span>'; return; }
  box.innerHTML = `
    <div class="grid">
      <label>名称</label><div><input type="text" data-f="name" value="${esc(r.name)}"></div>
      <label>生效范围</label><div>
        <span id="scopeHint" class="tag ${scopeOf(r) === 'global' ? '' : 'video'}">${SCOPE_TAG[scopeOf(r)]}</span>
        <span class="hint" style="margin-left:8px">下面「绑定 bvid / 绑定 UP 主 mid」留空就是全局规则；填了哪个就自动变成单视频 / 单UP 规则，不用手选</span>
      </div>
      <label>绑定 bvid</label><div><input type="text" data-f="bvid" value="${esc(r.videoKey?.bvid || '')}" placeholder="留空 = 不是单视频规则，如 BV1Y7CPzbECQ"></div>
      <label>绑定 cid（可空）</label><div><input type="text" data-f="cid" value="${esc(r.videoKey?.cid || '')}" placeholder="留空 = 该视频全部分P"></div>
      <label>绑定 UP 主 mid</label><div>
        <input type="text" data-f="mid" value="${esc(r.upKey?.mid || '')}" placeholder="留空 = 不是单UP规则">
        <button type="button" class="mini" data-fill="mid">用最近视频的 UP 主</button>
        <div class="hint">不知道 mid？打开 UP 主空间页（space.bilibili.com/<b>数字</b>），地址里那串数字就是；也可以直接在 UP 空间页点插件按钮自动新建</div>
      </div>
      <label>order</label><div><input type="number" data-f="order" value="${esc(r.order ?? 999)}"></div>
      <label>正则</label><div><textarea data-f="pattern">${esc(r.pattern)}</textarea></div>
      <label>flags</label><div><input type="text" data-f="flags" value="${esc(r.flags || 'g')}"></div>
      <label>前扩边 / 后扩边 (秒)</label><div style="display:flex;gap:8px">
        <input type="number" step="0.1" data-f="paddingBefore" value="${esc(r.paddingBefore ?? 0.3)}">
        <input type="number" step="0.1" data-f="paddingAfter" value="${esc(r.paddingAfter ?? 0.5)}">
      </div>
      <label>合并间隔 / 最短 / 最长</label><div style="display:flex;gap:8px">
        <input type="number" step="0.1" data-f="mergeGap" value="${esc(r.mergeGap ?? 2)}">
        <input type="number" step="0.1" data-f="minDuration" value="${esc(r.minDuration ?? 1)}">
        <input type="number" step="1" data-f="maxDuration" value="${esc(r.maxDuration ?? 120)}">
      </div>
      <label>首尾跨度填充</label><div>
        <input type="checkbox" data-f="spanFill" ${r.spanFill ? 'checked' : ''}>
        最大跨度间隔 <input type="number" data-f="spanGap" value="${esc(r.spanGap ?? 120)}" style="width:90px">
        <div class="hint">用于「开头一句 + 结尾一句」判定整段广告区</div>
      </div>
      <label>命中后停止</label><div><input type="checkbox" data-f="stopOnMatch" ${r.stopOnMatch !== false ? 'checked' : ''}></div>
      <label>动作</label><div>
        <select data-f="action">
          <option value="skip" ${!['mute', 'prompt', 'mark'].includes(r.action) ? 'selected' : ''}>自动跳过</option>
          <option value="prompt" ${r.action === 'prompt' ? 'selected' : ''}>先问一句（弹提示，等你点跳过）</option>
          <option value="mark" ${r.action === 'mark' ? 'selected' : ''}>只标记（进度条画出来，不跳）</option>
          <option value="mute" ${r.action === 'mute' ? 'selected' : ''}>静音</option>
        </select>
        <div class="hint">「先问一句 / 只标记」适合误伤风险高的规则；整段占比 ≥75% 的视频会自动降级成「先问一句」</div>
      </div>
      <label>排除视频 (bvid)</label><div><textarea data-f="excludeBvids" placeholder="一行一个，如 BV1Y7CPzbECQ">${esc((r.exclude?.bvids || []).join('\n'))}</textarea><div class="hint">本条规则在这些视频里不生效（全局规则最常用；单视频/单UP 规则一般不需要填）</div></div>
      <label>排除UP主 (mid)</label><div><textarea data-f="excludeMids" placeholder="一行一个 mid">${esc((r.exclude?.mids || []).join('\n'))}</textarea><div class="hint">本条规则在这个UP主的所有视频里不生效（全局规则误判时用）</div></div>
      <label>备注</label><div><input type="text" data-f="note" value="${esc(r.note || '')}"></div>
    </div>`;
}

$('editor').addEventListener('input', (e) => {
  const f = e.target.dataset.f;
  if (!f) return;
  const r = cfg.rules.find((x) => x.id === editingId);
  if (!r) return;
  let v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  if (['order', 'paddingBefore', 'paddingAfter', 'mergeGap', 'minDuration', 'maxDuration', 'spanGap'].includes(f)) v = Number(v);
  if (f === 'excludeBvids' || f === 'excludeMids') {
    const arr = String(v).split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    r.exclude = { ...(r.exclude || {}), [f === 'excludeBvids' ? 'bvids' : 'mids']: arr };
    return;
  }
  if (f === 'bvid' || f === 'cid') {
    r.videoKey = { bvid: f === 'bvid' ? String(v).trim() : (r.videoKey?.bvid || ''), cid: f === 'cid' ? (v || null) : (r.videoKey?.cid || null) };
    syncScope(r);
    return;
  }
  if (f === 'mid') {
    const mid = String(v).trim();
    r.upKey = mid ? { ...(r.upKey || {}), mid } : (r.upKey ? { ...r.upKey, mid: '' } : null);
    syncScope(r);
    return;
  }
  r[f] = v;
});

// 改完 bvid / mid 就立刻更新「生效范围」标签与表格里的 tag
function syncScope(r) {
  const s = scopeOf(r);
  r.scope = s;
  const el = document.getElementById('scopeHint');
  if (el) {
    el.textContent = SCOPE_TAG[s];
    el.className = 'tag' + (s === 'global' ? '' : ' video');
  }
  const tb = $('ruleTable').querySelector('tbody');
  if (tb) {
    const row = [...tb.querySelectorAll('tr')].find((tr) => tr.dataset.id === r.id);
    const tag = row?.children?.[2]?.firstElementChild;
    if (tag) { tag.textContent = SCOPE_TAG[s]; tag.className = 'tag' + (s === 'global' ? '' : ' video'); }
  }
}

/* ---------- 表格操作 ---------- */
$('ruleTable').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const id = btn.closest('tr')?.dataset.id;
  const rule = cfg.rules.find((x) => x.id === id);
  if (!rule) return;
  const act = btn.dataset.act;
  if (act === 'edit') { editingId = id; renderEditor(); }
  if (act === 'del') { cfg.rules = cfg.rules.filter((x) => x.id !== id); if (editingId === id) editingId = null; render(); }
  if (act === 'up' || act === 'down') {
    const same = cfg.rules.filter((x) => scopeOf(x) === scopeOf(rule));
    same.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
    const idx = same.findIndex((x) => x.id === id);
    const swapWith = act === 'up' ? idx - 1 : idx + 1;
    if (swapWith < 0 || swapWith >= same.length) return;
    const a = same[idx], b = same[swapWith];
    const ao = a.order ?? 999, bo = b.order ?? 999;
    a.order = bo; b.order = ao;
    if (a.order === b.order) { a.order = bo + 0.5; }
    render();
  }
});
$('ruleTable').addEventListener('change', (e) => {
  if (e.target.dataset.act !== 'toggle') return;
  const id = e.target.closest('tr')?.dataset.id;
  const rule = cfg.rules.find((x) => x.id === id);
  if (rule) rule.enabled = e.target.checked;
});

function newRule(scope, extra) {
  const id = uid();
  const nameMap = { video: '单视频规则', up: '单UP规则', global: '新全局规则' };
  cfg.rules.push({
    id, name: nameMap[scope] || '新规则', enabled: true, scope,
    videoKey: scope === 'video' ? { bvid: '', cid: null } : null,
    upKey: scope === 'up' ? { mid: String(extra?.mid || '') } : null,
    order: scope === 'video' ? 10 : (Math.max(0, ...cfg.rules.filter((r) => scopeOf(r) !== 'video').map((r) => Number(r.order) || 0)) + 10),
    pattern: '(?:广告|恰饭|赞助)', flags: 'g', stopOnMatch: true,
    paddingBefore: 0.3, paddingAfter: 0.5, mergeGap: 2, spanFill: false, spanGap: 120,
    minDuration: 1, maxDuration: 120, action: 'skip', category: 'sponsor', note: ''
  });
  editingId = id;
  render();
}
$('addGlobal').addEventListener('click', () => newRule('global'));
$('addVideo').addEventListener('click', () => newRule('video'));
$('addUp').addEventListener('click', () => newRule('up'));

// 「用最近视频的 UP 主」：把当前/最近一次视频的 mid 填进正在编辑的规则
$('editor').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-fill]');
  if (!btn) return;
  const { lastVideo } = await chrome.storage.session.get('lastVideo');
  if (!lastVideo?.mid) { alert('还没记录到最近视频的 UP 主，先打开任意一个视频页再来'); return; }
  const r = cfg.rules.find((x) => x.id === editingId);
  if (!r) return;
  r.upKey = { ...(r.upKey || {}), mid: String(lastVideo.mid) };
  syncScope(r);
  renderEditor();
});

/* ---------- 保存 ---------- */
$('save').addEventListener('click', async () => {
  cfg.enabled = $('enabled').checked;
  cfg.subtitle = { ...(cfg.subtitle || {}), enabled: $('subtitleEnabled').checked };
  cfg.ui = { ...(cfg.ui || {}), toast: $('toastEnabled').checked };
  cfg.segmodel = { ...(cfg.segmodel || {}), enabled: $('segmodelEnabled').checked };
  cfg.contribute = { ...(cfg.contribute || { category: 'sponsor', minDurationSec: 3 }), mode: $('contributeMode').value };
  cfg.asr = {
    ...(cfg.asr || {}),
    enabled: $('asrEnabled').checked,
    provider: $('asrProvider').value === 'local' ? 'local' : 'cloud',
    localModel: $('asrLocalModel').value || 'Xenova/whisper-tiny',
    baseUrl: $('asrBaseUrl').value.trim(),
    apiKey: $('asrKey').value.trim(),
    model: $('asrModel').value.trim() || 'whisper-large-v3-turbo',
    language: $('asrLanguage').value.trim() || 'zh',
    maxMinutes: Number($('asrMaxMinutes').value) || 30
  };
  let seed = [];
  try { seed = JSON.parse($('debugSeed').value || '[]'); } catch { seed = []; }
  cfg.debug = { enabled: $('debugEnabled').checked, seed: Array.isArray(seed) ? seed : [] };
  cfg.llm = {
    ...(cfg.llm || {}),
    enabled: $('llmEnabled').checked,
    provider: $('llmProvider').value === 'openai' ? 'openai' : 'ollama',
    baseUrl: $('llmBaseUrl').value.trim() || 'http://127.0.0.1:11434',
    model: $('llmModel').value.trim() || 'qwen2.5:7b',
    apiKey: $('llmKey').value.trim(),
    timeoutMs: Number($('llmTimeout').value) || 60000,
    maxSegments: Number($('llmMaxSeg').value) || 10
  };
  // 保存前把每条规则的 scope 落成「由 bvid/mid 推出来的值」，避免历史字段不一致
  for (const r of cfg.rules) r.scope = scopeOf(r);
  await chrome.storage.local.set({ cfg });
  $('savedMsg').textContent = '已保存 ' + new Date().toLocaleTimeString();
  setTimeout(() => { $('savedMsg').textContent = ''; }, 2500);
});

/* ---------- 导入导出 ---------- */
$('exportBtn').addEventListener('click', async () => {
  const blob = new Blob([JSON.stringify(cfg.rules, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'bili-ad-autoskip-rules.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('importBtn').addEventListener('click', () => {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = '.json';
  inp.onchange = async () => {
    const f = inp.files?.[0];
    if (!f) return;
    try {
      const arr = JSON.parse(await f.text());
      if (!Array.isArray(arr)) throw new Error('不是数组');
      cfg.rules = arr.map((r) => ({ ...r, id: r.id || uid() }));
      render();
      $('savedMsg').textContent = '已导入，记得点保存';
    } catch (e) { alert('导入失败：' + e.message); }
  };
  inp.click();
});

/* ---------- 测试台 ---------- */
function parseBench(text) {
  const t = text.trim();
  if (!t) return [];
  if (t.startsWith('[') || t.startsWith('{')) {
    const j = JSON.parse(t);
    return Array.isArray(j) ? j : [j];
  }
  return t.split(/\n+/).map((line, i) => ({ start: i, end: i + 1, text: line.trim() })).filter((x) => x.text);
}

$('benchRun').addEventListener('click', () => {
  let lines;
  try { lines = parseBench($('benchInput').value); } catch (e) { $('benchOut').textContent = '解析失败：' + e.message; return; }
  const duration = Math.max(1, ...lines.map((l) => Number(l.end) || 0)) + 10;
  const r = runRules(lines, { rules: cfg.rules, bvid: $('benchBvid')?.value || '', cid: '', duration });
  const out = [
    '顺序：' + r.tried.map((x) => `${x.name}(${x.hits === -1 ? 'regex无效' : x.hits})`).join(' → '),
    '命中规则：' + (r.ruleName || '无'),
    '片段：' + (r.segments.length ? r.segments.map((s) => `[${s.start.toFixed(2)} → ${s.end.toFixed(2)}]`).join('  ') : '无'),
    '总跳过：' + r.segments.reduce((n, s) => n + (s.end - s.start), 0).toFixed(1) + 's'
  ];
  $('benchOut').textContent = out.join('\n');
});

$('benchSeed').addEventListener('click', () => {
  try {
    const lines = parseBench($('benchInput').value);
    $('debugSeed').value = JSON.stringify(lines, null, 1);
    $('debugEnabled').checked = true;
    $('savedMsg').textContent = '已填入种子，记得点保存';
  } catch (e) { alert('解析失败：' + e.message); }
});

/* ---------- LLM 检测 ---------- */
$('llmTest').addEventListener('click', async () => {
  const llm = {
    enabled: true,
    provider: $('llmProvider').value === 'openai' ? 'openai' : 'ollama',
    baseUrl: $('llmBaseUrl').value.trim() || 'http://127.0.0.1:11434',
    model: $('llmModel').value.trim() || 'qwen2.5:7b',
    apiKey: $('llmKey').value.trim(),
    timeoutMs: Number($('llmTimeout').value) || 60000,
    maxSegments: Number($('llmMaxSeg').value) || 10
  };
  $('llmResult').textContent = '检测中…';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'TEST_LLM', llm, withProbe: true });
    if (!r?.ok) { $('llmResult').textContent = '失败：' + (r?.error || '未知'); return; }
    const d = r.detect || {};
    const parts = [];
    if (llm.provider === 'ollama') {
      parts.push(d.ok ? `✅ Ollama 在线（${d.base}），模型 ${d.models?.length || 0} 个` : `❌ Ollama 未响应：${d.error}`);
    } else {
      parts.push(`已请求 ${llm.baseUrl}/chat/completions`);
    }
    if (r.probe) {
      parts.push(Array.isArray(r.probe) && r.probe.length
        ? `试跑命中 ${r.probe.length} 段：${r.probe.map((x) => `[${x.start}-${x.end}]`).join(' ')}`
        : '试跑无结果：' + JSON.stringify(r.probe).slice(0, 120));
    }
    $('llmResult').textContent = parts.join(' | ');
  } catch (e) {
    $('llmResult').textContent = '失败：' + e.message;
  }
});

load();
