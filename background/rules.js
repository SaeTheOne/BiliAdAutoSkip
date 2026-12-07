// 规则引擎：排序 -> 逐条扫描 -> 片段归一化
// 语义硬约定：
//   1) scope='video' 的规则整块排在 scope='global' 之前，order 不能跨 scope 反超
//   2) 默认「首个命中即停」；命中文本但归一化后 0 段 = 未命中，继续下一条
//   3) 全部不命中 -> 返回空，调用方什么都不做

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

export const DEFAULT_RULES = [
  {
    id: 'g_sponsor_declare', name: '赞助声明', enabled: true, scope: 'global', videoKey: null,
    order: 10, pattern: '(?:本视频|本期视频|这期视频).{0,15}(?:由|感谢).{0,15}(?:赞助|独家赞助|大力支持)',
    flags: 'g', stopOnMatch: true, paddingBefore: 0.3, paddingAfter: 0.5, mergeGap: 2, spanFill: false, spanGap: 120,
    minDuration: 1, maxDuration: 120, action: 'skip', note: '口播赞助词'
  },
  {
    id: 'g_qifan', name: '恰饭提示', enabled: true, scope: 'global', videoKey: null,
    order: 20, pattern: '(?:恰饭|商务合作|广告时间|推广一下|带货|本期推荐)',
    flags: 'g', stopOnMatch: true, paddingBefore: 0.3, paddingAfter: 0.5, mergeGap: 2, spanFill: false, spanGap: 120,
    minDuration: 1, maxDuration: 120, action: 'skip', note: '中性词，误伤率中等'
  },
  {
    id: 'g_urge', name: '引流关注', enabled: false, scope: 'global', videoKey: null,
    order: 30, pattern: '(?:关注我|点个关注|加个关注|公众号|私信|评论区|一键三连|点赞投币)',
    flags: 'g', stopOnMatch: true, paddingBefore: 0.3, paddingAfter: 0.5, mergeGap: 2, spanFill: false, spanGap: 120,
    minDuration: 1, maxDuration: 20, action: 'skip', note: '片尾互动提示，默认关闭'
  },
  {
    id: 'g_shop', name: '电商口播', enabled: false, scope: 'global', videoKey: null,
    order: 40, pattern: '(?:淘宝|天猫|京东|拼多多|抖音|小程序).{0,10}(?:搜|搜索|链接|下单|优惠)',
    flags: 'g', stopOnMatch: true, paddingBefore: 0.3, paddingAfter: 0.5, mergeGap: 2, spanFill: false, spanGap: 120,
    minDuration: 1, maxDuration: 120, action: 'skip', note: ''
  },
  {
    id: 'g_opgaming', name: 'OPGaming口播（全局）', enabled: true, scope: 'global', videoKey: null,
    order: 15,
    // 注意：语音识别会给出「更系统的提升」「想認真吧遊戲打好」「OP Gaming」这类变体，
    // 扫描前会先做归一化（去空格 + 繁体转简体 + 全角转半角），正则里留少量容错即可
    pattern: '(?:OPGaming|更系统.{0,3}提升|想认真.{0,3}打好)', flags: 'gi', stopOnMatch: true,
    paddingBefore: 0.3, paddingAfter: 0.5, mergeGap: 2, spanFill: true, spanGap: 120,
    minDuration: 0.5, maxDuration: 120, action: 'skip',
    note: 'OPGaming 系口播：00:14「想更系统地提升…」到 01:21「来OPGaming.cn」，spanFill 合并整段；对所有视频生效'
  }
];

// 范围不用手选，由填了哪些 key 决定：
//   填了 bvid → 单视频；填了 mid → 单UP；两个都空 → 全局
export function ruleScope(r) {
  if (!r) return 'global';
  if (r.videoKey && String(r.videoKey.bvid || '').trim()) return 'video';
  if (r.upKey && String(r.upKey.mid || '').trim()) return 'up';
  return 'global';
}

export function sortRules(rules, bvid, cid, mid) {
  const ok = (r) => r && r.enabled !== false && r.pattern;
  const excluded = (r) => {
    const ex = r.exclude || {};
    if (Array.isArray(ex.bvids) && ex.bvids.some((x) => String(x) === String(bvid))) return true;
    if (Array.isArray(ex.mids) && ex.mids.some((x) => String(x) === String(mid))) return true;
    return false;
  };
  const videoHit = (r) => {
    if (String(r.videoKey.bvid || '') !== String(bvid)) return false;
    if (r.videoKey.cid && String(r.videoKey.cid) !== String(cid)) return false;
    return true;
  };
  const upHit = (r) => String(r.upKey.mid) === String(mid);
  const byOrder = (a, b) => num(a.order, 999) - num(b.order, 999);
  // 具体度：单视频 > 单UP > 全局
  const video = rules.filter((r) => ok(r) && !excluded(r) && ruleScope(r) === 'video' && videoHit(r)).sort(byOrder);
  const up = rules.filter((r) => ok(r) && !excluded(r) && ruleScope(r) === 'up' && upHit(r)).sort(byOrder);
  const global = rules.filter((r) => ok(r) && !excluded(r) && ruleScope(r) === 'global').sort(byOrder);
  return [...video, ...up, ...global];
}

function compile(rule) {
  try {
    const flags = String(rule.flags || 'g').replace(/[^gimsuy]/g, '') || 'g';
    return new RegExp(rule.pattern, flags.includes('g') ? flags : flags + 'g');
  } catch {
    return null;
  }
}

// 语音识别经常给繁体、同音字、带空格的英文。先做一次轻量归一化再匹配，
// 这样正则不用为「認真/游戏/OP Gaming」各写一遍。
const T2S = {
  認: '认', 遊: '游', 戲: '戏', 這: '这', 們: '们', 說: '说', 對: '对', 開: '开', 個: '个',
  時: '时', 會: '会', 來: '来', 點: '点', 學: '学', 練: '练', 盤: '盘', 級: '级', 現: '现',
  費: '费', 員: '员', 價: '价', 優: '优', 麼: '么', 還: '还', 讓: '让', 給: '给', 嗎: '吗',
  樣: '样', 種: '种', 過: '过', 進: '进', 見: '见', 覺: '觉', 選: '选', 隊: '队', 準: '准',
  戰: '战', 術: '术', 鍵: '键', 頭: '头', 買: '买', 賣: '卖', 錢: '钱', 電: '电', 話: '话',
  語: '语', 聽: '听', 讀: '读', 寫: '写', 沒: '没', 為: '为', 與: '与', 從: '从', 應: '应',
  該: '该', 後: '后', 經: '经', 歷: '历', 體: '体', 驗: '验', 總: '总', 結: '结', 內: '内',
  容: '容', 課: '课', 程: '程', 團: '团', 隊: '队', 輔: '辅', 導: '导', 實: '实', 際: '际',
  幫: '帮', 助: '助', 專: '专', 業: '业', 據: '据', 統: '统', 計: '计', 觀: '观', 眾: '众'
};

export function normalizeText(text) {
  let s = String(text || '');
  // 去空白（识别常把 "OP Gaming" 拆开）
  s = s.replace(/\s+/g, '');
  // 全角字母数字 → 半角
  s = s.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  // 繁体 / 异体 → 简体
  s = s.replace(/[\u4e00-\u9fff]/g, (c) => T2S[c] || c);
  return s;
}

export function scan(lines, rule, re) {
  const hits = [];
  for (const line of lines) {
    if (!line || line.text == null) continue;
    const raw = String(line.text).slice(0, 500);
    const text = normalizeText(raw);
    re.lastIndex = 0;
    if (re.test(text)) hits.push({ start: num(line.start, 0), end: num(line.end, 0), text: raw, norm: text });
  }
  return hits;
}

export function normalize(hits, duration, rule) {
  const padBefore = num(rule.paddingBefore, 0.3);
  const padAfter = num(rule.paddingAfter, 0.5);
  const mergeGap = num(rule.mergeGap, 2);
  const minDuration = num(rule.minDuration, 1);
  const maxDuration = num(rule.maxDuration, 120);
  const action = rule.action || 'skip';

  let segs = hits
    .map((h) => ({
      start: Math.max(0, h.start - padBefore),
      end: Math.max(h.start, h.end) + padAfter,
      text: h.text
    }))
    .sort((a, b) => a.start - b.start);

  // 相邻合并
  const merged = [];
  for (const s of segs) {
    const last = merged[merged.length - 1];
    if (last && s.start - last.end <= mergeGap) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }

  // 首尾跨度填充：把「开头标记」到「结尾标记」之间的整段当一个广告区
  let out = merged;
  if (rule.spanFill && merged.length > 1) {
    const maxGap = num(rule.spanGap, 120);
    out = [];
    let cur = { ...merged[0] };
    for (let i = 1; i < merged.length; i++) {
      if (merged[i].start - cur.end <= maxGap) cur.end = Math.max(cur.end, merged[i].end);
      else { out.push(cur); cur = { ...merged[i] }; }
    }
    out.push(cur);
  }

  const cap = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 1e9;
  return out
    .filter((s) => s.end - s.start >= minDuration)
    .map((s) => ({
      start: Math.max(0, s.start),
      end: Math.min(cap, Math.min(s.end, s.start + maxDuration))
    }))
    .filter((s) => s.end > s.start)
    .map((s, i) => ({
      id: `${rule.id}:${i}`,
      start: Math.round(s.start * 100) / 100,
      end: Math.round(s.end * 100) / 100,
      ruleId: rule.id,
      ruleName: rule.name,
      action,
      text: (out.find((x) => Math.abs(x.start - s.start) < 0.001) || {}).text || ''
    }));
}

export function runRules(lines, { rules, bvid, cid, duration, mid }) {
  const list = sortRules(Array.isArray(rules) ? rules : [], bvid, cid, mid);
  const tried = [];
  const collected = [];
  let usedRule = null;
  let hitCount = 0;

  for (const rule of list) {
    const re = compile(rule);
    if (!re) { tried.push({ id: rule.id, name: rule.name, hits: -1, error: 'invalid' }); continue; }
    const hits = scan(lines, rule, re);
    tried.push({ id: rule.id, name: rule.name, hits: hits.length });
    if (!hits.length) continue;
    const segs = normalize(hits, duration, rule);
    if (!segs.length) continue; // 命中但被过滤 -> 视为未命中，继续下一条
    if (!usedRule) { usedRule = rule; hitCount = hits.length; }
    collected.push(...segs);
    if (rule.stopOnMatch !== false) break;
  }

  if (!collected.length) {
    return { segments: [], ruleName: null, ruleId: null, hitCount: 0, tried, totalRules: list.length };
  }
  collected.sort((a, b) => a.start - b.start);
  const dedup = [];
  for (const s of collected) {
    const last = dedup[dedup.length - 1];
    if (last && s.start - last.end <= 0.5) last.end = Math.max(last.end, s.end);
    else dedup.push(s);
  }
  return { segments: dedup, ruleName: usedRule?.name || null, ruleId: usedRule?.id || null, hitCount, tried, totalRules: list.length };
}
