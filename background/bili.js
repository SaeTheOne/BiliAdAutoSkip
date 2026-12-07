import { cacheGet, cacheSet, BROWSER_UA } from './store.js';

const BASE_HEADERS = {
  'User-Agent': BROWSER_UA,
  'Referer': 'https://www.bilibili.com/'
};

async function jget(url, timeoutMs = 12000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: BASE_HEADERS, signal: ctl.signal, credentials: 'include' });
    if (!r.ok) throw new Error('http ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function getView(bvid) {
  const key = 'view.' + bvid;
  const cached = await cacheGet(key);
  if (cached) return cached;
  const j = await jget(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
  if (j.code !== 0 || !j.data) throw new Error('view code ' + j.code + ' ' + (j.message || ''));
  await cacheSet(key, j.data, 6 * 3600e3);
  return j.data;
}

// 让页面世界帮忙取接口：Referer/Cookie/Origin 全部是页面的，B 站才不会挡
async function tabJson(tabId, url) {
  if (tabId == null) return null;
  try {
    const r = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: 'PAGE_JSON', url }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('tab timeout')), 12000))
    ]);
    if (r && r.ok && r.text) return JSON.parse(r.text);
  } catch {}
  return null;
}

// 先 wbi 再老接口，用 data.cid 校验，防止换P拿到上一P的字幕
export async function getPlayerMeta(bvid, aid, cid, tabId) {
  const q = `bvid=${encodeURIComponent(bvid)}&aid=${encodeURIComponent(aid)}&cid=${encodeURIComponent(cid)}&_=${Date.now()}`;
  const urls = [
    `https://api.bilibili.com/x/player/wbi/v2?${q}`,
    `https://api.bilibili.com/x/player/v2?${q}`
  ];
  const ok = (j) => j && j.code === 0 && j.data && String(j.data.cid) === String(cid);
  for (const url of urls) {
    const viaPage = await tabJson(tabId, url);
    if (ok(viaPage)) return { ...viaPage.data, __via: 'page' };
    try {
      const viaBg = await jget(url);
      if (ok(viaBg)) return { ...viaBg.data, __via: 'background' };
    } catch {}
  }
  return null;
}

function absUrl(v) {
  if (!v) return null;
  const s = String(v).trim();
  const url = s.startsWith('//') ? 'https:' + s : s;
  try { new URL(url); } catch { return null; }
  return url.startsWith('https://aisubtitle.hdslb.com/') ? url : null;
}

export async function getSubtitleLines(bvid, aid, cid, tabId) {
  const meta = await getPlayerMeta(bvid, aid, cid, tabId);
  if (!meta) return { lines: [], reason: 'no_player_meta' };
  const tracks = (meta.subtitle?.subtitles || [])
    .map((t) => ({ lan: t.lan || '', doc: t.lan_doc || '', url: absUrl(t.subtitle_url || t.subtitleUrl) }))
    .filter((t) => !!t.url);
  if (!tracks.length) return { lines: [], reason: 'no_track', via: meta.__via };

  const seen = new Set();
  const usable = tracks.filter((t) => (seen.has(t.url) ? false : (seen.add(t.url), true)));
  const pick = usable.find((t) => /^zh/i.test(t.lan))
    || usable.find((t) => /ai-zh/i.test(t.lan))
    || usable.find((t) => /zh/i.test(t.lan))
    || usable[0];

  const viaPage = await tabJson(tabId, pick.url);
  const sub = viaPage || (await jget(pick.url, 15000));
  const body = Array.isArray(sub.body) ? sub.body : [];
  const lines = body
    .map((x) => ({ start: Number(x.from) || 0, end: Number(x.to) || 0, text: String(x.content || '').trim() }))
    .filter((x) => x.text && x.end > x.start);
  return { lines, label: pick.doc || pick.lan, reason: lines.length ? 'ok' : 'empty', via: meta.__via };
}

export async function getAudioUrl(bvid, cid) {
  const url = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&fnval=4048&fnver=0&fourk=1`;
  const j = await jget(url, 15000);
  if (j.code !== 0 || !j.data) throw new Error('playurl code ' + j.code + ' ' + (j.message || ''));
  const dash = j.data.dash;
  if (dash && Array.isArray(dash.audio) && dash.audio.length) {
    const best = [...dash.audio].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
    return { url: best.baseUrl || best.base_url, id: best.id, bandwidth: best.bandwidth, codecs: best.codecs };
  }
  const durl = j.data.durl;
  if (Array.isArray(durl) && durl[0]?.url) return { url: durl[0].url, id: 'durl', bandwidth: 0, codecs: 'unknown' };
  throw new Error('no audio stream');
}
