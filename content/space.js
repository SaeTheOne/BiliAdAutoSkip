// UP 主空间页：右下角给一个按钮，用这个 UP 新建一条单UP规则
(() => {
  if (window.__asiSpaceHooked) return;
  window.__asiSpaceHooked = true;

  const midOf = () => {
    const m = location.pathname.match(/\/(\d{3,})/);
    return m ? m[1] : null;
  };

  function mount() {
    if (document.getElementById('asi-space-btn')) return;
    const mid = midOf();
    if (!mid) return;
    const btn = document.createElement('div');
    btn.id = 'asi-space-btn';
    btn.textContent = '给这个 UP 加广告规则';
    Object.assign(btn.style, {
      position: 'fixed', right: '18px', bottom: '120px', zIndex: 2147483000,
      padding: '8px 12px', borderRadius: '8px', background: '#fb7299', color: '#fff',
      fontSize: '13px', cursor: 'pointer', boxShadow: '0 6px 20px rgba(0,0,0,.3)', userSelect: 'none'
    });
    btn.addEventListener('click', async () => {
      const name = (document.querySelector('h1, .nickname, .up-name')?.textContent || document.title || '').trim().slice(0, 40);
      btn.textContent = '正在打开设置…';
      try {
        await chrome.runtime.sendMessage({ type: 'ADD_UP_RULE', mid, name });
        btn.textContent = `已带入 mid ${mid}，去设置页填正则`;
      } catch (e) {
        btn.textContent = '失败：' + (e.message || e);
      }
    });
    (document.body || document.documentElement).appendChild(btn);
  }

  mount();
  setInterval(mount, 2000);
})();
