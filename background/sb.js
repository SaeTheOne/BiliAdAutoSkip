import { BROWSER_UA, cacheGet, cacheSet } from './store.js';

async function sha256hex(text) {
  const data = new TextEncoder().encode(String(text));
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// SponsorBlock 兼容接口：只请求 videoID 的 sha256 前 4 位，防止整库暴露
export async function sbQuery(bvid, cfg) {
  const cacheKey = 'sb.' + bvid;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  const h4 = (await sha256hex(bvid)).slice(0, 4);
  const cats = encodeURIComponent(JSON.stringify(cfg.sbCategories || ['sponsor']));
  const acts = encodeURIComponent(JSON.stringify(['skip', 'mute', 'poi']));
  const out = { segments: [], server: null, status: 'none' };

  for (const srv of cfg.sbServers || []) {
    const base = String(srv).replace(/\/+$/, '');
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 6000);
      const r = await fetch(`${base}/api/skipSegments/${h4}?categories=${cats}&actionTypes=${acts}`, {
        headers: { 'User-Agent': BROWSER_UA },
        signal: ctl.signal
      });
      clearTimeout(timer);
      out.server = base;
      if (r.status === 404) { out.status = 'none'; break; }
      if (!r.ok) { out.status = 'err'; continue; }
      const arr = await r.json();
      const hit = Array.isArray(arr) ? arr.find((x) => String(x.videoID) === String(bvid)) : null;
      if (!hit) { out.status = 'none'; break; }
      const segs = (hit.segments || [])
        .filter((s) => ['skip', 'mute', 'poi'].includes(s.actionType))
        .map((s, i) => ({
          id: 'sb:' + (s.UUID || i),
          uuid: s.UUID || null,
          start: Number(s.segment?.[0]) || 0,
          end: Number(s.segment?.[1]) || 0,
          action: s.actionType,
          ruleId: 'sponsorblock',
          ruleName: 'SponsorBlock/' + (s.category || 'sponsor'),
          category: s.category,
          votes: s.votes,
          locked: s.locked
        }))
        .sort((a, b) => a.start - b.start);
      out.segments = segs;
      out.status = segs.length ? 'ok' : 'none';
      break;
    } catch {
      out.status = 'err';
    }
  }
  if (out.status !== 'err') await cacheSet(cacheKey, out, 6 * 3600e3);
  return out;
}
