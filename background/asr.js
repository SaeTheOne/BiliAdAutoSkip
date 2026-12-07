// 音频 -> 带时间戳的文本段。走 OpenAI 兼容 /audio/transcriptions + verbose_json
function b64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export async function transcribe({ b64, mime, filename, offset, cfg }) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('未配置转录接口地址');
  if (!cfg.apiKey) throw new Error('未配置转录 API 密钥');

  const bytes = b64ToBytes(b64);
  if (!bytes.length) throw new Error('音频为空');

  const form = () => {
    const fd = new FormData();
    fd.append('file', new Blob([bytes], { type: mime || 'audio/mp4' }), filename || 'audio.m4s');
    fd.append('model', cfg.model || 'whisper-large-v3-turbo');
    fd.append('language', cfg.language || 'zh');
    fd.append('response_format', 'verbose_json');
    fd.append('temperature', '0');
    return fd;
  };

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 180000);
    try {
      const r = await fetch(base + '/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + cfg.apiKey },
        body: form(),
        signal: ctl.signal
      });
      clearTimeout(timer);
      if (r.status === 401 || r.status === 403) throw new Error('密钥无效或无权访问（' + r.status + '）');
      if (r.status === 429 || r.status >= 500) {
        lastErr = new Error('服务端繁忙 ' + r.status);
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        throw new Error('转录失败 ' + r.status + ' ' + t.slice(0, 200));
      }
      const j = await r.json();
      const off = Number(offset) || 0;
      const segs = Array.isArray(j.segments) ? j.segments : [];
      if (segs.length) {
        return segs
          .map((s) => ({
            start: Number(s.start) + off,
            end: Number(s.end) + off,
            text: String(s.text || '').trim()
          }))
          .filter((s) => s.text && s.end > s.start);
      }
      // 没有 segments 时退化：整段文本给一条，时间用 offset ~ offset+1
      const text = String(j.text || '').trim();
      return text ? [{ start: off, end: off + 1, text }] : [];
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (String(e && e.message).includes('密钥无效')) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
  throw lastErr || new Error('转录失败');
}
