// 把识别出来的广告片段投稿到「小电视空降助手」的服务端（SponsorBlock 兼容接口）。
// 请求体照抄它的客户端：
//   POST /api/skipSegments
//   { videoID, cid, userID, segments:[{segment:[s,e], category, actionType}], videoDuration, userAgent }
import { BROWSER_UA } from './store.js';

function round3(n) { return Math.round(Number(n) * 1000) / 1000; }

export async function ensureUserID() {
  const got = await chrome.storage.local.get('userID');
  if (got.userID && typeof got.userID === 'string') return got.userID;
  const id = (crypto.randomUUID && crypto.randomUUID()) || 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
  await chrome.storage.local.set({ userID: id });
  return id;
}

export async function contribute({ cfg, bvid, cid, duration, segments, source, force }) {
  const cc = cfg.contribute || {};
  const mode = cc.mode || 'ask';
  if (mode === 'off' && !force) return { ok: false, skipped: 'disabled' };
  if (source === 'sponsorblock') return { ok: false, skipped: 'already_from_server' };
  if (!bvid || !Array.isArray(segments) || !segments.length) return { ok: false, skipped: 'empty' };

  const segs = segments
    .map((s) => ({
      segment: [round3(Math.max(0, s.start)), round3(Math.max(0, s.end))],
      category: cc.category || 'sponsor',
      actionType: 'skip'
    }))
    .filter((s) => s.segment[1] - s.segment[0] >= 1);
  if (!segs.length) return { ok: false, skipped: 'too_short' };

  const total = segs.reduce((n, s) => n + (s.segment[1] - s.segment[0]), 0);
  if (total < Number(cc.minDurationSec ?? 3)) return { ok: false, skipped: 'too_short_total' };

  // 同一视频同一份片段只传一次（纠正时 force 跳过这个判断）
  const sig = bvid + '_' + cid + '_' + segs.map((s) => s.segment.join('-')).join(',');
  const dedupeKey = 'contrib:' + bvid + '_' + cid;
  if (!force) {
    const got = await chrome.storage.local.get(dedupeKey);
    if (got[dedupeKey] && got[dedupeKey].sig === sig) return { ok: true, skipped: 'duplicate' };
  }

  const base = String((cfg.sbServers && cfg.sbServers[0]) || 'https://bsb.prts.cc').replace(/\/+$/, '');
  const userID = await ensureUserID();
  const body = {
    videoID: bvid,
    cid: String(cid || ''),
    userID,
    segments: segs,
    videoDuration: Number(duration) || undefined,
    userAgent: 'bilil-ad-autoskip/0.1.0'
  };

  try {
    const r = await fetch(base + '/api/skipSegments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'User-Agent': BROWSER_UA },
      body: JSON.stringify(body)
    });
    const text = await r.text();
    if (r.ok) {
      await chrome.storage.local.set({ [dedupeKey]: { sig, at: Date.now(), count: segs.length } });
      return { ok: true, status: r.status, count: segs.length, server: base, response: text.slice(0, 200) };
    }
    return { ok: false, status: r.status, error: text.slice(0, 200), server: base };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), server: base };
  }
}

/* ---------------- 纠正服务端上的错误片段 ---------------- */
// 先把旧的（错误的）片段投反对票，再上传一段正确的。
export async function voteDown({ cfg, uuid }) {
  const base = String((cfg.sbServers && cfg.sbServers[0]) || 'https://bsb.prts.cc').replace(/\/+$/, '');
  const userID = await ensureUserID();
  const url = `${base}/api/voteOnSponsorTime?UUID=${encodeURIComponent(uuid)}&userID=${encodeURIComponent(userID)}&type=-1`;
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'User-Agent': BROWSER_UA } });
    const text = await r.text();
    return { uuid, ok: r.ok, status: r.status, text: text.slice(0, 160) };
  } catch (e) {
    return { uuid, ok: false, status: 0, error: String((e && e.message) || e) };
  }
}

export async function fixSegments({ cfg, bvid, cid, duration, segments, oldUuids }) {
  const votes = [];
  for (const uuid of (oldUuids || []).filter(Boolean).slice(0, 10)) {
    votes.push(await voteDown({ cfg, uuid }));
  }
  const submit = await contribute({ cfg, bvid, cid, duration, segments, source: 'fix', force: true });
  return { votes, submit };
}