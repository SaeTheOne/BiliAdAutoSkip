/* BiliAdAutoSkip 内容脚本
 * 流程：进页面 -> 解析 bvid/p -> background 询问 -> 拿到片段 -> timeupdate 跳过
 * 调试钩子：documentElement.dataset.asiStatus（状态）、dataset.asiCmd（命令）
 */
(() => {
  'use strict';
  const TAG = '[BiliAdAutoSkip]';
  const log = (...a) => console.log('%c' + TAG, 'color:#fb7299;font-weight:bold', ...a);

  const S = {
    cfg: null,
    bvid: null, p: 0, cid: null, duration: 0,
    segments: [], vetoed: new Set(), done: new Set(),
    source: null, ruleName: null, status: 'idle', note: '',
    token: 0, lastSeekAt: 0, ourSeekUntil: 0, skips: 0, lastSeekFail: null,
    asked: false, up: '', mid: null, ruleId: null, ruleName: null,
    bound: new WeakSet(),
    routeKey: ''
  };

  /* ---------------- 通信 ---------------- */
  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message });
          else resolve(r || { ok: false, error: 'no response' });
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  /* ---------------- 状态发布（同时是调试钩子） ---------------- */
  let lastBadge = '';
  function publish() {
    const v = getVideo();
    const data = {
      status: S.status, bvid: S.bvid, cid: S.cid, p: S.p,
      source: S.source, ruleName: S.ruleName, note: S.note,
      segments: S.segments.map((s) => [s.start, s.end, s.ruleName || '']),
      vt: v ? Math.round(v.currentTime * 10) / 10 : null,
      vp: v ? !!v.paused : null,
      rs: v ? v.readyState : null,
      skips: S.skips,
      vetoed: S.vetoed.size,
      seekFail: S.lastSeekFail,
      up: S.up || '',
      at: Date.now()
    };
    try { document.documentElement.dataset.asiStatus = JSON.stringify(data); } catch {}
    const badge = S.status === 'ok' ? '跳' : '';
    if (badge !== lastBadge) {
      lastBadge = badge;
      send({ type: 'BADGE', text: badge }).catch(() => {});
    }
  }

  /* ---------------- 提示条 ---------------- */
  function toast(text, ms) {
    if (!S.cfg?.ui?.toast) return;
    let el = document.getElementById('asi-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'asi-toast';
      el.className = 'asi-toast';
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = text;
    el.classList.add('asi-show');
    clearTimeout(el.__t);
    el.__t = setTimeout(() => el.classList.remove('asi-show'), ms || (S.cfg?.ui?.toastSeconds || 3) * 1000);
  }

  /* ---------------- 路由 ---------------- */
  function parseRoute() {
    const m = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
    if (!m) return null;
    const p = Number(new URLSearchParams(location.search).get('p') || 1) || 1;
    return { bvid: m[1], p };
  }

  function getVideo() {
    // 优先主播放器；避免抓到悬停预览/小窗里那些 paused 的 video
    const main = document.querySelector('#bilibili-player video, .bpx-player-video-wrap video');
    if (main) return main;
    const list = [...document.querySelectorAll('video')];
    if (!list.length) return null;
    const playing = list.find((v) => !v.paused && v.readyState >= 2);
    if (playing) return playing;
    return list.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0];
  }

  function bindVideo(el) {
    if (!el || S.bound.has(el)) return;
    S.bound.add(el);
    el.addEventListener('seeking', () => {
      if (Date.now() < S.ourSeekUntil) return;
      const t = el.currentTime;
      const hit = S.segments.find((s) => t >= s.start && t < s.end);
      // 只有「我们真的跳过了这段，用户又拖回来」才算否决；
      // 页面刚加载 / 用户第一次拖到片段里，绝不能否决，否则就永远不跳了。
      if (hit && S.done.has(hit.id)) {
        S.vetoed.add(hit.id);
        log('用户拖回已跳过的片段，本次会话不再跳', hit.id);
        publish();
      }
    });
    el.addEventListener('timeupdate', tick);
    el.addEventListener('play', tick);
    el.addEventListener('loadedmetadata', () => { S.duration = el.duration || S.duration; tick(); });
    log('video 已绑定');
  }

  /* ---------------- 主流程 ---------------- */
  async function startRoute(route) {
    const token = ++S.token;
    S.bvid = route.bvid; S.p = route.p;
    S.segments = []; S.vetoed = new Set(); S.done = new Set(); S.skips = 0; S.lastSeekFail = null; S.up = ''; S.asked = false;
    S.source = null; S.ruleName = null; S.note = '';
    S.status = 'resolving'; S.cid = null;
    publish();

    const resp = await send({ type: 'VIDEO_ENTER', bvid: route.bvid, p: route.p });
    if (token !== S.token) return;
    if (!resp || !resp.ok) { S.status = 'error'; S.note = resp?.error || '后台无响应'; publish(); return; }

    S.cid = resp.cid; S.duration = resp.duration || 0;
    S.mid = resp.owner?.mid || null;
    if (resp.asr) S.asr = resp.asr;

    switch (resp.state) {
      case 'ok':
        execute(resp);
        return;
      case 'need_audio':
        await runAudioFlow(resp, token);
        return;
      case 'disabled':
        S.status = 'disabled'; S.note = '插件已关闭'; publish(); return;
      case 'whitelist':
        S.status = 'whitelist'; S.note = '白名单跳过'; publish(); return;
      case 'no_match':
        S.status = 'no_match'; S.source = resp.source; S.note = '规则未命中'; publish(); return;
      case 'no_data':
        S.status = 'no_data'; S.note = resp.reason || '无数据'; publish(); return;
      default:
        S.status = 'error'; S.note = resp.reason || resp.state; publish();
    }
  }

  function execute(resp, quiet) {
    S.source = resp.source || 'unknown';
    S.ruleName = resp.ruleName || null;
    S.ruleId = resp.ruleId || null;
    S.note = resp.source === 'subtitle' ? '字幕通路 ' + (resp.subtitleVia || '?') + (resp.subtitleLabel ? ' / ' + resp.subtitleLabel : '') : '';
    S.segments = (resp.segments || []).map((s, i) => ({ ...s, id: s.id || 'seg' + i }));
    S.duration = resp.duration || S.duration;
    S.status = S.segments.length ? 'ok' : 'no_match';
    // 识别耗时（本地识别尤其明显）可能已经超过广告区：这时不回溯跳转，但要说明白
    const v = getVideo();
    if (S.segments.length && v) {
      const last = Math.max(...S.segments.map((s) => s.end));
      if (v.currentTime > last + 1) {
        S.note = `识别完成时播放器已到 ${Math.round(v.currentTime)}s，超过广告区末尾 ${Math.round(last)}s；结果已缓存，重新进入本视频会立刻跳过`;
      }
    }
    publish();
    if (S.segments.length && !quiet) {
      log('命中', S.segments.length, '段，来源', S.source, '规则', S.ruleName, S.segments);
      const total = S.segments.reduce((n, s) => n + (s.end - s.start), 0);
      toast(`广告识别：${S.segments.length} 段 / 共 ${Math.round(total)}s（${S.ruleName || S.source}）`);
      if (S.note) toast(S.note, 8000);
    }
  }

  /* ---------------- 音频转录 ---------------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // B站播放页初始化时会做一次整页重载/跳转，此时在跑的 fetch 会被 abort 成
  // TypeError: Failed to fetch。所以下载前必须等文档稳定，并且失败要重试。
  async function waitStable(maxMs = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      if (document.readyState === 'complete' && getVideo()) break;
      await sleep(250);
    }
    await sleep(600); // 观察期，避开正在进行的导航
  }

  async function downloadAudio(url) {
    let last = null;
    for (let i = 0; i < 3; i++) {
      try {
        return await pageFetchUrl(url);
      } catch (e) {
        last = e;
        log('音频下载失败，重试', i + 1, String(e.message || e));
        await sleep(900 * (i + 1));
        // URL 可能已过期，重新要一条
        const a = await send({ type: 'AUDIO_URL', bvid: S.bvid, cid: S.cid });
        if (a?.ok && a.url) url = a.url;
        await waitStable(8000);
      }
    }
    throw last || new Error('音频下载失败');
  }

  async function pollLocalAsr(id, token) {
    const k = 'asr:' + id;
    const t0 = Date.now();
    let hitOnPartial = false;
    let lastEvalAt = -1;
    let lastSegKey = '';
    let cancelled = false;
    while (Date.now() - t0 < 20 * 60 * 1000) {
      if (token !== S.token) return null;
      let st = null;
      try {
        const r = await send({ type: 'LOCAL_ASR_POLL', id });
        st = r?.state || null;
      } catch {}
      if (st) {
        if (st.phase) {
          const cover = st.coveredTo ? ` 已覆盖 0-${st.coveredTo}s` : '';
          S.note = `本地识别 ${st.phase} ${st.progress || 0}%${cover}`;
          publish();
        }
        // 边看边识别：每多覆盖一段就重跑规则；段变长了就再跳一次（越跳越准）
        const covered = Number(st.coveredTo) || 0;
        if (st.state === 'running' && Array.isArray(st.lines) && st.lines.length >= 3 && covered - lastEvalAt >= 15) {
          lastEvalAt = covered;
          const r = await send({ type: 'RUN_LINES', lines: st.lines, bvid: S.bvid, cid: S.cid, duration: S.duration });
          if (token !== S.token) return null;
          if (r.ok && r.segments?.length) {
            const key = JSON.stringify(r.segments.map((s) => [s.start, s.end]));
            if (key !== lastSegKey) {
              lastSegKey = key;
              const first = !hitOnPartial;
              hitOnPartial = true;
              log('增量命中', r.segments.length, '段，已覆盖到', covered, 's', key);
              execute({ ...r, source: 'asr' }, !first);
            }
            // 命中后怎么停：必须先「确认这段广告真的到头了」才允许停，
            // 否则只认出开头那一句就收工，片段会只有几秒（BV1Y7CPzbECQ 就踩过这个坑）。
            //   确认条件：同一条规则命中 ≥2 处（开头+结尾），或片段跨度已 ≥20s
            //   停止点：连续覆盖到片段末尾之后 30s（再多听一片，确认后面没续集）
            const maxEnd = Math.max(...r.segments.map((s) => s.end));
            const minStart = Math.min(...r.segments.map((s) => s.start));
            const span = maxEnd - minStart;
            const hitCount = Number(r.hitCount) || 0;
            const confident = hitCount >= 2 || span >= 20;
            if (!cancelled && confident && covered >= maxEnd + 30) {
              cancelled = true;
              send({ type: 'LOCAL_ASR_CANCEL', id });
              S.note = `已命中（片段 ${Math.round(minStart)}-${Math.round(maxEnd)}s，命中 ${hitCount} 处，已转录到 ${covered}s），后面的音频不再转录`;
              publish();
              log('命中后停止后续转录', { maxEnd: Math.round(maxEnd), covered, hitCount });
            }
          }
        }
        if (st.state === 'done') {
          return { lines: st.lines || [], preExecuted: hitOnPartial };
        }
        if (st.state === 'error') {
          S.status = 'asr_fail'; S.note = '本地识别失败：' + (st.error || '未知'); publish();
          return null;
        }
      }
      await sleep(1000);
    }
    S.status = 'asr_fail'; S.note = '本地识别超时'; publish();
    return null;
  }

  async function runAudioFlow(resp, token) {
    S.status = 'audio'; S.note = ''; publish();
    if (!resp.asr?.hasKey) {
      S.status = 'no_asr_key';
      S.note = '无可读字幕，且未配置转录密钥';
      publish(); log(S.note);
      return;
    }
    await waitStable();
    if (token !== S.token) return;
    let fetched;
    try {
      fetched = await downloadAudio(resp.audioUrl);
    } catch (e) {
      S.status = 'audio_fail'; S.note = '音频下载失败：' + (e.message || e); publish(); log(S.note);
      return;
    }
    if (token !== S.token) return;
    log('音频下载完成，base64 长度', fetched.b64.length);

    const maxBytes = 24 * 1024 * 1024;
    const estBytes = Math.floor(fetched.b64.length * 0.75);
    const lines = [];
    let preExecuted = false;
    try {
      const provider = S.cfg?.asr?.provider === 'local' ? 'local' : 'cloud';
      if (provider === 'local') {
        S.status = 'transcribing'; S.note = '本地识别启动…'; publish();
        const rid = 'l' + Date.now().toString(36);
        const st = await send({ type: 'LOCAL_ASR_START', id: rid, b64: fetched.b64, model: S.cfg?.asr?.localModel });
        if (!st.ok) throw new Error(st.error || '本地识别启动失败');
        const res = await pollLocalAsr(st.id || rid, token);
        if (!res) return;
        preExecuted = !!res.preExecuted;
        lines.push(...(res.lines || []));
      } else if (estBytes <= maxBytes) {
        S.status = 'transcribing'; publish();
        const r = await send({ type: 'ASR_AUDIO', b64: fetched.b64, mime: 'audio/mp4', filename: 'audio.m4s', offset: 0 });
        if (!r.ok) throw new Error(r.error);
        lines.push(...r.lines);
      } else {
        S.status = 'transcribing'; publish();
        const parts = await sliceWav(fetched.b64, 480);
        for (let i = 0; i < parts.length; i++) {
          if (token !== S.token) return;
          const r = await send({ type: 'ASR_AUDIO', b64: parts[i].b64, mime: 'audio/wav', filename: parts[i].name, offset: parts[i].offset });
          if (r.ok) lines.push(...r.lines);
        }
      }
    } catch (e) {
      S.status = 'asr_fail'; S.note = String(e.message || e); publish(); return;
    }

    if (!lines.length) { S.status = 'no_match'; S.note = '转录无文本'; publish(); return; }

    const r = await send({ type: 'RUN_LINES', lines, bvid: S.bvid, cid: S.cid, duration: S.duration });
    if (token !== S.token) return;
    if (r.ok && r.segments?.length) {
      execute({ ...r, source: 'asr' }, preExecuted);
      const span = Math.max(...r.segments.map((s) => s.end)) - Math.min(...r.segments.map((s) => s.start));
      const confident = (Number(r.hitCount) || 0) >= 2 || span >= 20;
      // 只缓存「确认过」的片段，避免把只认出开头几秒的结果写进缓存、下次直接跳错
      if (confident) {
        await send({
          type: 'COMMIT_RESULT', bvid: S.bvid, cid: S.cid,
          payload: { state: 'ok', source: 'asr', segments: r.segments, ruleName: r.ruleName }
        });
      } else {
        log('片段不够确定（命中', r.hitCount || 0, '处，跨度', Math.round(span), 's），不写缓存');
      }
      if ((S.cfg?.contribute?.mode || 'ask') === 'auto') await uploadSegments('asr');
    } else if (!preExecuted) {
      S.status = 'no_match'; S.note = '转录文本未命中任何规则'; publish();
    }
  }

  /* ---------------- 投稿（跳过成功后询问） ---------------- */
  async function uploadSegments(source) {
    if (!S.segments.length) return;
    const up = await send({
      type: 'CONTRIBUTE', bvid: S.bvid, cid: S.cid, duration: S.duration,
      segments: S.segments, source: source || S.source
    });
    const res = up?.result || {};
    if (res.ok && res.skipped !== 'duplicate') { S.up = `已上传 ${res.count} 段到空降助手`; try { chrome.storage.local.set({ ['ask:' + S.bvid + '_' + S.cid]: Date.now() }); } catch {} }
    else if (res.skipped === 'duplicate') S.up = '这段之前传过，跳过上传';
    else if (res.skipped === 'disabled') S.up = '投稿开关已关闭';
    else if (res.skipped) S.up = '未上传（' + res.skipped + '）';
    else S.up = '上传失败：' + (res.error || res.status || '未知');
    publish();
    log('投稿结果', S.up);
  }

  // 跳过成功后按 mode 决定：ask=弹窗问 / auto=直接传 / off=不管
  async function maybeAskContribute() {
    const mode = S.cfg?.contribute?.mode || 'ask';
    if (mode === 'off' || S.asked || !S.segments.length) return;
    S.asked = true;
    if (mode === 'auto') { uploadSegments('asr'); return; }

    // 已经传过同样的片段 / 7 天内点过「不用」→ 不再烦你
    const sigKey = 'contrib:' + S.bvid + '_' + S.cid;
    const askedKey = 'ask:' + S.bvid + '_' + S.cid;
    const sig = S.bvid + '_' + S.cid + '_' + S.segments
      .map((s) => `${Math.round(s.start * 1000) / 1000}-${Math.round(s.end * 1000) / 1000}`).join(',');
    try {
      const got = await chrome.storage.local.get([sigKey, askedKey]);
      if (got[sigKey] && got[sigKey].sig === sig) { S.up = '这段之前已经上传过'; publish(); return; }
      if (got[askedKey] && Date.now() - Number(got[askedKey]) < 7 * 86400e3) return;
    } catch {}

    const box = document.createElement('div');
    box.className = 'asi-ask';
    const total = S.segments.reduce((n, s) => n + (s.end - s.start), 0);
    box.innerHTML =
      `<div class="asi-ask-t">识别到广告 ${S.segments.length} 段 / 共 ${Math.round(total)}s，要上传到「小电视空降助手」吗？</div>` +
      `<div class="asi-ask-b"><button class="asi-yes">上传</button><button class="asi-fix">纠正</button><button class="asi-no">不用</button></div>`;
    (document.body || document.documentElement).appendChild(box);
    box.querySelector('.asi-yes').addEventListener('click', () => { box.remove(); uploadSegments('asr'); });
    box.querySelector('.asi-fix').addEventListener('click', () => { box.remove(); openFixPanel(); });
    box.querySelector('.asi-no').addEventListener('click', () => {
      box.remove();
      S.up = '你选择了不上传（7 天内不再问这个视频）';
      publish();
      try { chrome.storage.local.set({ [askedKey]: Date.now() }); } catch {}
    });
    setTimeout(() => box.remove(), 20000);
  }

  /* ---------------- 纠正服务端上的错误片段 ---------------- */
  function currentSpan() {
    if (!S.segments.length) return { start: 0, end: 0 };
    return {
      start: Math.round(Math.min(...S.segments.map((s) => s.start)) * 10) / 10,
      end: Math.round(Math.max(...S.segments.map((s) => s.end)) * 10) / 10
    };
  }

  function openFixPanel() {
    document.querySelectorAll('.asi-fix-panel').forEach((n) => n.remove());
    const span = currentSpan();
    const serverUuids = S.segments.map((s) => s.uuid).filter(Boolean);
    const box = document.createElement('div');
    box.className = 'asi-ask asi-fix-panel';
    box.innerHTML =
      `<div class="asi-ask-t">纠正广告片段（会先给服务端上的旧片段投反对票，再上传新的）</div>` +
      `<div class="asi-fix-row">开始 <input class="asi-start" type="number" step="0.1" value="${span.start}"> 秒` +
      ` 结束 <input class="asi-end" type="number" step="0.1" value="${span.end}"> 秒</div>` +
      `<div class="asi-ask-t" style="opacity:.7;font-size:12px">旧片段 UUID：${serverUuids.length ? serverUuids.join(', ').slice(0, 120) : '（本地识别结果，无 UUID）'}</div>` +
      `<div class="asi-ask-b"><button class="asi-yes">提交纠正</button><button class="asi-no">取消</button></div>`;
    (document.body || document.documentElement).appendChild(box);
    const startEl = box.querySelector('.asi-start');
    const endEl = box.querySelector('.asi-end');
    box.querySelector('.asi-no').addEventListener('click', () => box.remove());
    box.querySelector('.asi-yes').addEventListener('click', async () => {
      const start = Number(startEl.value);
      const end = Number(endEl.value);
      if (!(end > start + 0.5)) { toast('结束时间要大于开始时间'); return; }
      box.remove();
      const r = await send({
        type: 'FIX_SEGMENTS', bvid: S.bvid, cid: S.cid, duration: S.duration,
        segments: [{ start, end }], oldUuids: serverUuids
      });
      const res = r?.result || {};
      const voted = (res.votes || []).filter((v) => v.ok).length;
      S.up = `纠正：反对 ${voted}/${(res.votes || []).length} 条旧片段，${res.submit?.ok ? '新片段已提交' : '新片段提交失败'}`;
      publish();
      toast(S.up, 6000);
      log('纠正结果', JSON.stringify(res).slice(0, 300));
    });
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64(u8) {
    let s = '';
    const STEP = 0x8000;
    for (let i = 0; i < u8.length; i += STEP) s += String.fromCharCode.apply(null, u8.subarray(i, i + STEP));
    return btoa(s);
  }

  function encodeWav(samples, sampleRate) {
    const len = samples.length;
    const buf = new ArrayBuffer(44 + len * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, len * 2, true);
    let o = 44;
    for (let i = 0; i < len; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
    return new Uint8Array(buf);
  }

  async function sliceWav(b64, chunkSeconds) {
    const bytes = b64ToBytes(b64);
    const ac = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    let audio;
    try {
      audio = await ac.decodeAudioData(bytes.buffer.slice(0));
    } finally {
      ac.close && ac.close();
    }
    const data = audio.getChannelData(0);
    const per = Math.floor(chunkSeconds * audio.sampleRate);
    const out = [];
    for (let off = 0; off < data.length; off += per) {
      const sub = data.subarray(off, Math.min(data.length, off + per));
      out.push({ b64: bytesToB64(encodeWav(sub, audio.sampleRate)), name: `part${out.length}.wav`, offset: off / audio.sampleRate });
    }
    return out;
  }

  /* ---------------- 页面世界 fetch 桥 ---------------- */
  let fetchSeq = 0;
  const pending = new Map();

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || e.source !== window) return;
    if (d.asi2 === 'asi-json') {
      const p = pending.get(String(d.id));
      if (!p) return;
      if (d.kind === 'chunk') p.parts.push(d.text);
      else if (d.kind === 'end') { pending.delete(String(d.id)); clearTimeout(p.timer); p.resolve(p.parts.join('')); }
      else if (d.kind === 'error') { pending.delete(String(d.id)); clearTimeout(p.timer); p.reject(new Error(d.error || 'page json failed')); }
      return;
    }
    if (d.asi2 !== 'asi-fetch') return;
    const p = pending.get(String(d.id));
    if (!p) return;
    if (d.kind === 'start') p.total = d.total || 0;
    else if (d.kind === 'chunk') p.parts.push(d.b64);
    else if (d.kind === 'end') { pending.delete(String(d.id)); clearTimeout(p.timer); p.resolve({ b64: p.parts.join(''), total: d.total || p.total }); }
    else if (d.kind === 'error') { pending.delete(String(d.id)); clearTimeout(p.timer); p.reject(new Error(d.error || 'page fetch failed')); }
  });

  function pageFetchUrl(url) {
    const id = 'f' + (++fetchSeq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('页面 fetch 超时')); }, 120000);
      pending.set(id, { parts: [], resolve, reject, timer, total: 0 });
      window.postMessage({ asi: 'asi-fetch', id, url }, '*');
    });
  }

  // 页面世界取 JSON（字幕接口用它，Referer/Cookie 完全是页面的）
  function pageJson(url) {
    const id = 'j' + (++fetchSeq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('页面 JSON 超时')); }, 20000);
      pending.set(id, { parts: [], resolve, reject, timer, total: 0 });
      window.postMessage({ asi: 'asi-json', id, url }, '*');
    });
  }

  /* ---------------- 把误判的规则在本视频/本UP主排除 ---------------- */
  function openExcludePanel() {
    document.querySelectorAll('.asi-exclude-panel').forEach((n) => n.remove());
    const rid = S.ruleId || (S.segments[0]?.ruleId ?? null);
    if (!rid) { toast('当前没有可排除的规则（可能是服务端片段）'); return; }
    if (String(rid) === 'sponsorblock') { toast('服务端片段用「纠正」而不是排除'); return; }
    const box = document.createElement('div');
    box.className = 'asi-ask asi-exclude-panel';
    box.innerHTML =
      `<div class="asi-ask-t">规则「${S.ruleName || rid}」在本视频误判了？</div>` +
      `<div class="asi-ask-t" style="opacity:.7;font-size:12px">排除后这条规则不再作用于该视频（其它规则照常）</div>` +
      `<div class="asi-ask-b">` +
      `<button class="asi-yes">排除本视频</button>` +
      `<button class="asi-no">排除这个UP主</button>` +
      `<button class="asi-no asi-cancel">取消</button></div>`;
    (document.body || document.documentElement).appendChild(box);
    const close = () => box.remove();
    box.querySelector('.asi-cancel').addEventListener('click', close);
    const doExclude = async (payload) => {
      close();
      const r = await send({ type: 'EXCLUDE_RULE', ruleId: rid, ...payload });
      if (r?.ok) {
        S.up = `已排除：${r.ruleName || rid} ${payload.bvid ? '在本视频' : '在该UP主'}`;
        toast(S.up, 6000);
        publish();
        // 排除后重新识别一次（其它规则还可能命中）
        S.segments = [];
        await startRoute({ bvid: S.bvid, p: S.p });
      } else {
        toast('排除失败：' + (r?.error || '未知'));
      }
    };
    box.querySelector('.asi-yes').addEventListener('click', () => doExclude({ bvid: S.bvid }));
    box.querySelector('.asi-no').addEventListener('click', () => {
      if (!S.mid) { toast('拿不到 UP 主 mid'); return; }
      doExclude({ mid: S.mid });
    });
  }

  // 弹窗里的「纠正片段」按钮 → 打开纠正面板
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'OPEN_FIX') { openFixPanel(); }
    if (msg?.type === 'OPEN_EXCLUDE') { openExcludePanel(); }
    return false;
  });

  // 后台想让页面帮忙取接口时用这个
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type !== 'PAGE_JSON') return false;
    pageJson(msg.url)
      .then((text) => sendResponse({ ok: true, text }))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  });

  /* ---------------- 跳过执行器 ---------------- */
  function tick() {
    if (S.status !== 'ok' || !S.segments.length) return;
    const v = getVideo();
    if (!v) return;
    bindVideo(v);
    if (v.ended) return;
    if (Date.now() - S.lastSeekAt < 800) return;
    if (v.readyState < 1) return;
    const t = v.currentTime;
    const seg = S.segments.find((s) => t >= s.start - 0.05 && t < s.end - 0.2);
    if (!seg || S.vetoed.has(seg.id)) return;
    const target = Math.min(seg.end + 0.05, (v.duration || seg.end));
    if (Math.abs(target - t) < 0.8) return;
    S.lastSeekAt = Date.now();
    S.ourSeekUntil = Date.now() + 1500;
    S.skips += 1;
    S.done.add(seg.id);
    // 暂停状态下也跳：这样用户按继续播放时已经跳过广告了
    v.currentTime = target;
    log('跳过', t.toFixed(2), '->', target.toFixed(2), seg.ruleName || '', v.paused ? '(暂停中)' : '');
    toast(`已跳过 ${Math.round(seg.end - seg.start)}s（${seg.ruleName || '规则'}）`);
    publish();
    // 跳过成功 → 按设置问一下要不要上传（mode=ask 默认）
    maybeAskContribute();
    // 校验 seek 是否真的生效（B站播放器偶尔会忽略 seek）
    const expect = target;
    setTimeout(() => {
      if (!v.isConnected) return;
      const cur = v.currentTime;
      if (Math.abs(cur - expect) > 2) {
        S.lastSeekFail = { from: Math.round(t * 10) / 10, target: Math.round(expect * 10) / 10, now: Math.round(cur * 10) / 10, paused: v.paused, rs: v.readyState, at: Date.now() };
        log('seek 未生效', S.lastSeekFail);
        S.lastSeekAt = 0;
        publish();
      }
    }, 600);
  }

  /* ---------------- 调试命令 ---------------- */
  function installDebugHooks() {
    if (window.__asiDebugHooked) return;
    window.__asiDebugHooked = true;
    let last = '';
    const obs = new MutationObserver(async () => {
      const el = document.documentElement;
      const cmd = el.dataset.asiCmd;
      if (!cmd || cmd === last) return;
      last = cmd;
      let result;
      try {
        const arg = el.dataset.asiArg ? JSON.parse(el.dataset.asiArg) : null;
        result = await runCmd(cmd, arg);
      } catch (e) {
        result = { error: String(e && e.message || e) };
      }
      el.dataset.asiResult = JSON.stringify(result);
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-asi-cmd'] });
    log('调试钩子已安装');
  }

  async function runCmd(cmd, arg) {
    if (cmd === 'status') return { status: S.status, source: S.source, ruleName: S.ruleName, segments: S.segments, bvid: S.bvid, cid: S.cid, note: S.note };
    if (cmd === 'rescan') { await send({ type: 'RESCAN', bvid: S.bvid }); const r = parseRoute(); S.routeKey = ''; if (r) startRoute(r); return { ok: true }; }
    if (cmd === 'enter') { const r = parseRoute(); if (r) startRoute(r); return { ok: true, route: r }; }
    if (cmd === 'audio') {
      const a = await send({ type: 'AUDIO_URL', bvid: S.bvid, cid: S.cid });
      if (!a.ok) return { ok: false, error: a.error };
      const t0 = Date.now();
      const f = await pageFetchUrl(a.url);
      return { ok: true, bytes: Math.floor(f.b64.length * 0.75), total: f.total, ms: Date.now() - t0, host: (new URL(a.url)).host };
    }
    if (cmd === 'rules') {
      const r = await send({ type: 'RUN_LINES', lines: arg?.lines || [], bvid: S.bvid, cid: S.cid, duration: arg?.duration || S.duration });
      return r;
    }
    return { error: 'unknown cmd ' + cmd };
  }

  /* ---------------- 启动 ---------------- */
  async function boot() {
    const cfgResp = await send({ type: 'GET_CFG' });
    S.cfg = cfgResp?.cfg || null;
    if (S.cfg?.debug?.enabled) installDebugHooks();
    if (S.cfg?.ui?.toast !== false) {
      // 预热样式容器
      if (!document.getElementById('asi-toast') && document.body) {
        const el = document.createElement('div');
        el.id = 'asi-toast';
        el.className = 'asi-toast';
        document.body.appendChild(el);
      }
    }
    chrome.storage.onChanged.addListener((changes) => {
      if (!changes.cfg) return;
      send({ type: 'GET_CFG' }).then((r) => {
        S.cfg = r?.cfg || S.cfg;
        if (S.cfg?.debug?.enabled) installDebugHooks();
      });
    });
    log('已启动 v0.1.0');
  }

  boot();

  setInterval(() => {
    const route = parseRoute();
    const key = route ? route.bvid + '#' + route.p : '';
    if (key !== S.routeKey) {
      S.routeKey = key;
      if (route) startRoute(route);
    }
    tick();
  }, 250);

  // 兜底：首次解析太快导致 body 没就绪时补一次 toast 容器
  setTimeout(() => { if (S.cfg?.ui?.toast !== false && !document.getElementById('asi-toast') && document.body) {
    const el = document.createElement('div');
    el.id = 'asi-toast';
    el.className = 'asi-toast';
    document.body.appendChild(el);
  } }, 1200);
})();
