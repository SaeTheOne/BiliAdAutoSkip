// 页面世界（MAIN world）：带正确 Referer / Origin / Cookie 的 fetch 桥。
// 隔离世界发 {asi:'asi-fetch', id, url}，这里把响应用 base64 分片回传。
(() => {
  if (window.__ASI_PAGE_BRIDGE__) return;
  window.__ASI_PAGE_BRIDGE__ = true;

  const CHUNK = 384 * 1024; // 原始字节分片，base64 后约 512KB

  function toB64(u8) {
    let s = '';
    const STEP = 0x8000;
    for (let i = 0; i < u8.length; i += STEP) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + STEP));
    }
    return btoa(s);
  }

  async function fetchOnce(url, credentials) {
    const r = await fetch(url, { credentials, cache: 'no-store' });
    if (!r.ok) throw new Error('http ' + r.status);
    return r;
  }

  async function handle(id, url) {
    if (!/^https?:/.test(String(url || ''))) throw new Error('bad url: ' + String(url).slice(0, 80));
    // 先带 cookie（B站播放器自身就是这么取的），失败再退成不带凭证
    let r;
    try {
      r = await fetchOnce(url, 'include');
    } catch (e1) {
      r = await fetchOnce(url, 'omit');
    }
    const total = Number(r.headers.get('content-length') || 0);
    const ct = r.headers.get('content-type') || 'audio/mp4';
    window.postMessage({ asi2: 'asi-fetch', id, kind: 'start', total, contentType: ct }, '*');
    const buf = await r.arrayBuffer();
    const u8 = new Uint8Array(buf);
    for (let off = 0; off < u8.length; off += CHUNK) {
      window.postMessage({ asi2: 'asi-fetch', id, kind: 'chunk', b64: toB64(u8.subarray(off, Math.min(u8.length, off + CHUNK))) }, '*');
    }
    window.postMessage({ asi2: 'asi-fetch', id, kind: 'end', total: u8.length, contentType: ct }, '*');
  }

  async function handleJson(id, url) {
    if (!/^https?:/.test(String(url || ''))) throw new Error('bad url');
    let r;
    try {
      r = await fetch(url, { credentials: 'include', cache: 'no-store' });
    } catch (e1) {
      r = await fetch(url, { credentials: 'omit', cache: 'no-store' });
    }
    if (!r.ok) throw new Error('http ' + r.status);
    const text = await r.text();
    const STEP = 200000;
    for (let i = 0; i < text.length; i += STEP) {
      window.postMessage({ asi2: 'asi-json', id, kind: 'chunk', text: text.slice(i, i + STEP) }, '*');
    }
    window.postMessage({ asi2: 'asi-json', id, kind: 'end', len: text.length }, '*');
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || e.source !== window) return;
    if (d.asi === 'asi-json') {
      handleJson(String(d.id), String(d.url)).catch((err) => {
        window.postMessage({ asi2: 'asi-json', id: String(d.id), kind: 'error', error: (err && err.message) || String(err) }, '*');
      });
      return;
    }
    if (d.asi !== 'asi-fetch') return;
    handle(String(d.id), String(d.url)).catch((err) => {
      const msg = (err && (err.name ? err.name + ': ' : '') + (err.message || err)) + ' @ ' + String(d.url).slice(0, 100);
      window.postMessage({ asi2: 'asi-fetch', id: String(d.id), kind: 'error', error: msg }, '*');
    });
  });

  // 站点策略：页面可以声明 window.__BILI_AD_AUTOSKIP_POLICY__ = 'disable' | 'warn' | {mode,reason}
  // 用来「站点说不许用，就别用」，跟 SponsorSkipperNet 的做法一致。
  const readPolicy = () => {
    try {
      const p = window.__BILI_AD_AUTOSKIP_POLICY__;
      if (!p) return null;
      if (typeof p === 'string') return { mode: p, reason: '' };
      if (typeof p === 'object') return { mode: p.mode || 'warn', reason: p.reason || '' };
      return null;
    } catch {
      return null;
    }
  };
  const postPolicy = () => {
    try { window.postMessage({ asi2: 'policy', policy: readPolicy() }, '*'); } catch {}
  };
  postPolicy();
  setTimeout(postPolicy, 1500);
})();