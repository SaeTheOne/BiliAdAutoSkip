const $ = (id) => document.getElementById(id);

const LABELS = {
  ok: '✅ 已命中，正在跳过',
  disabled: '⏸ 插件已关闭',
  whitelist: '⏭ 白名单跳过',
  resolving: '⏳ 解析中…',
  audio: '🎧 正在下载音频',
  transcribing: '📝 正在转录',
  no_asr_key: '🔑 无字幕且未配置转录密钥',
  no_data: '⚪ 无可用数据',
  no_match: '⚪ 规则未命中',
  audio_fail: '❌ 音频下载失败',
  asr_fail: '❌ 转录失败',
  error: '❌ 出错',
  idle: '…'
};

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function readStatus() {
  const tab = await activeTab();
  if (!tab || !/bilibili\.com/.test(tab.url || '')) {
    $('state').textContent = '当前不是 B 站视频页';
    return;
  }
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => document.documentElement.dataset.asiStatus || ''
    });
    const raw = r?.result || '';
    if (!raw) { $('state').textContent = '页面未注入（刷新一下试试）'; return; }
    const s = JSON.parse(raw);
    $('state').textContent = LABELS[s.status] || s.status;
    const lines = [
      'bvid ' + s.bvid + ' / cid ' + s.cid,
      '来源 ' + (s.source || '-') + '  规则 ' + (s.ruleName || '-'),
      s.note ? '说明 ' + s.note : '',
      '片段 ' + (s.segments || []).map((x) => `[${x[0]}-${x[1]}]`).join(' '),
      `播放器 t=${s.vt ?? '?'}  ${s.vp ? '已暂停' : '播放中'}  rs=${s.rs ?? '?'}  已跳 ${s.skips ?? 0} 次`,
      s.vetoed ? `否决 ${s.vetoed} 段` : '',
      s.up ? '投稿 ' + s.up : '',
      s.seekFail ? `seek 未生效: ${s.seekFail.from}s → ${s.seekFail.target}s，实际 ${s.seekFail.now}s` : ''
    ].filter(Boolean);
    $('detail').textContent = lines.join('\n');
  } catch (e) {
    $('state').textContent = '读取失败：' + e.message;
  }
}

async function cmd(command) {
  const tab = await activeTab();
  if (!tab) return;
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: (c) => { document.documentElement.dataset.asiCmd = ''; setTimeout(() => { document.documentElement.dataset.asiCmd = c; }, 30); },
    args: [command]
  });
}

(async () => {
  const { cfg } = await chrome.storage.local.get('cfg');
  $('enabled').checked = cfg?.enabled !== false;
  await readStatus();
})();

$('enabled').addEventListener('change', async (e) => {
  const { cfg = {} } = await chrome.storage.local.get('cfg');
  cfg.enabled = e.target.checked;
  await chrome.storage.local.set({ cfg });
  await readStatus();
});

$('rescan').addEventListener('click', async () => {
  await cmd('rescan');
  setTimeout(readStatus, 1500);
});

$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('fix').addEventListener('click', async () => {
  const tab = await currentTab();
  if (!tab) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'OPEN_FIX' });
    window.close();
  } catch (e) {
    $('detail').textContent = '发不出指令：' + (e.message || e);
  }
});

async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

$('exclude').addEventListener('click', async () => {
  const tab = await currentTab();
  if (!tab) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'OPEN_EXCLUDE' });
    window.close();
  } catch (e) {
    $('detail').textContent = '发不出指令：' + (e.message || e);
  }
});
