const repo = 'https://github.com/suimi8/claude-free-proxy';
const bar = document.querySelector('.hwrap') || document.querySelector('header');
if (bar) mount(bar);

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInline(str) {
  if (!str) return '';
  // Release Notes 来自外部仓库，先整体转义，再做有限的 markdown 内联替换。
  // 这样 <script>、onerror、属性值里的引号都无法逃逸成可执行 HTML。
  str = escapeHtml(str).replace(/\u0000/g, '');
  const tokens = [];
  const stash = html => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000TOK${idx}\u0000`;
  };
  // 1. 先提取并保护行内代码 `code`，防止内部的 * / _ / 链接被二次解析
  str = str.replace(/`([^`]+)`/g, (_, code) => stash(`<code class="release-inline-code">${code}</code>`));
  // 2. 在粗体/斜体之前先解析并保护链接 [text](url)，避免 URL 中的 * 或 _ 被破坏
  str = str.replace(/\[([^\]]+)\]\((https?:\/\/[^\s\)]+)\)/g, (_, text, url) => {
    let parsed;
    try { parsed = new URL(url.replace(/&amp;/g, '&')); } catch { return text; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return text;
    let label = text
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
    return stash(`<a href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer">${label} ↗</a>`);
  });
  // 3. 粗体 **text** 与斜体 *text*
  str = str.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  str = str.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
  // 4. 还原所有占位符（循环还原以支持链接文本中嵌套行内代码）
  let guard = 0;
  while (str.includes('\u0000TOK') && guard++ < 8) {
    str = str.replace(/\u0000TOK(\d+)\u0000/g, (_, idx) => tokens[+idx] ?? '');
  }
  return str;
}

function renderReleaseMarkdown(md) {
  if (!md || typeof md !== 'string') return '';
  const codeBlocks = [];
  let processed = md.replace(/\u0000/g, '').replace(/```([a-zA-Z0-9_\-\+]*)\r?\n([\s\S]*?)```/g, (match, lang, code) => {
    const idx = codeBlocks.length;
    const cleanLang = (lang || 'code').trim().toLowerCase();
    const cleanCode = code.trimEnd();
    codeBlocks.push({ lang: cleanLang, code: cleanCode });
    return `\n\u0000CODE_BLOCK_${idx}\u0000\n`;
  });

  const lines = processed.split(/\r?\n/);
  const out = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (/^\u0000CODE_BLOCK_\d+\u0000$/.test(trimmed)) {
      closeLists();
      out.push(trimmed);
      continue;
    }

    if (!trimmed) {
      closeLists();
      continue;
    }

    const h3Match = line.match(/^###\s+(.+)$/);
    if (h3Match) {
      closeLists();
      out.push(`<h3 class="release-h3">${formatInline(h3Match[1])}</h3>`);
      continue;
    }
    const h2Match = line.match(/^##\s+(.+)$/);
    if (h2Match) {
      closeLists();
      out.push(`<h2 class="release-h2">${formatInline(h2Match[1])}</h2>`);
      continue;
    }
    const h1Match = line.match(/^#\s+(.+)$/);
    if (h1Match) {
      closeLists();
      out.push(`<h1 class="release-h1">${formatInline(h1Match[1])}</h1>`);
      continue;
    }

    const quoteMatch = line.match(/^>\s*(.+)$/);
    if (quoteMatch) {
      closeLists();
      out.push(`<blockquote class="release-quote">${formatInline(quoteMatch[1])}</blockquote>`);
      continue;
    }

    const ulMatch = line.match(/^[\*\-]\s+(.+)$/);
    if (ulMatch) {
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul class="release-list">'); inUl = true; }
      out.push(`<li>${formatInline(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = line.match(/^(\d+)\.\s+(.+)$/);
    if (olMatch) {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) { out.push('<ol class="release-list">'); inOl = true; }
      out.push(`<li>${formatInline(olMatch[2])}</li>`);
      continue;
    }

    closeLists();
    out.push(`<p class="release-p">${formatInline(line)}</p>`);
  }
  closeLists();

  let html = out.join('\n');

  html = html.replace(/\u0000CODE_BLOCK_(\d+)\u0000/g, (_, idx) => {
    const item = codeBlocks[+idx];
    if (!item) return '';
    const safeCode = escapeHtml(item.code);
    return `<div class="release-code-box">
      <div class="release-code-header">
        <span class="release-code-lang">${escapeHtml(item.lang || 'code')}</span>
        <button type="button" class="release-code-copy-btn" onclick="copyReleaseCode(this)">📋 复制</button>
      </div>
      <pre class="release-code-pre"><code>${safeCode}</code></pre>
    </div>`;
  });

  return html;
}

async function copyTextFallback(text) {
  const str = String(text || '');
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch { /* 非 HTTPS 或权限受限时降级 execCommand */ }
  }
  const ta = document.createElement('textarea');
  ta.value = str;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

window.copyReleaseCode = function(btn) {
  const box = btn.closest('.release-code-box');
  const code = box?.querySelector('pre code');
  if (!code) return;
  const text = code.innerText || code.textContent || '';
  if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.innerHTML;
  const orig = btn.dataset.origLabel;
  if (btn._copyTimer) {
    clearTimeout(btn._copyTimer);
    btn._copyTimer = null;
  }
  copyTextFallback(text).then(ok => {
    if (ok) {
      btn.innerHTML = '✅ 已复制';
      btn.classList.add('copied');
    } else {
      btn.innerHTML = '复制失败';
      btn.classList.remove('copied');
    }
    btn._copyTimer = setTimeout(() => {
      btn.innerHTML = orig;
      btn.classList.remove('copied');
      btn._copyTimer = null;
    }, 2000);
  });
};

function mount(bar) {
  const links = document.createElement('div');
  links.className = 'release-links';
  links.innerHTML = `<button type="button" class="release-tag" aria-haspopup="dialog">版本</button>
    <a href="${repo}" target="_blank" rel="noopener noreferrer" aria-label="GitHub 项目仓库（新窗口）">GitHub ↗</a>`;
  const before = bar.querySelector('#btnKey');
  bar.insertBefore(links, before?.parentNode === bar ? before : null);
  const tag = links.querySelector('button');
  const panel = document.createElement('dialog');
  panel.className = 'release-panel';
  panel.setAttribute('aria-labelledby', 'release-heading');
  panel.innerHTML = `<div class="release-title"><h2 id="release-heading">版本与更新</h2><button type="button" data-close aria-label="关闭">×</button></div>
    <dl><div><dt>当前版本</dt><dd data-current>—</dd></div><div><dt>GitHub 正式版</dt><dd data-latest>—</dd></div>
    <div><dt>上次检查</dt><dd data-time>—</dd></div></dl>
    <div class="release-progress-card" data-progress-card hidden>
      <div class="release-progress-header">
        <span class="release-progress-label" data-progress-label>准备更新...</span>
        <span class="release-progress-pct" data-progress-pct>0%</span>
      </div>
      <div class="release-progress-bar">
        <div class="release-progress-fill" data-progress-fill style="width: 0%"></div>
      </div>
      <div class="release-progress-hint" data-progress-hint>服务保持运行，在途请求零中断</div>
    </div>
    <p role="status" aria-live="polite" data-status></p>
    <div class="release-notes-container" data-notes hidden></div>
    <div class="release-pages"><a data-release href="${repo}/releases" target="_blank" rel="noopener noreferrer">发布说明 ↗</a>
    <a href="https://github.com/suimi8" target="_blank" rel="noopener noreferrer">suimi8 的主页 ↗</a></div>
    <div class="release-actions"><button type="button" data-check>检查更新</button><button type="button" data-install hidden>立即更新</button></div>`;
  document.body.append(panel);
  const field = name => panel.querySelector(`[data-${name}]`);
  const active = state => ['downloading','staging','prepared','draining'].includes(state?.phase);
  let state, enteredVersion, timer, running = false, action = false, waiting = false, firstRetry = true;
  function render(s) {
    const changed = enteredVersion && enteredVersion !== s.version;
    enteredVersion = s.version;
    state = s;
    if (changed) { location.reload(); return; }
    if (active(s)) waiting = true;
    if (s.phase === 'failed' || s.detail || changed) waiting = active(s);
    tag.textContent = s.available ? `发现 ${s.latest}` : s.current;
    tag.classList.toggle('available',s.available);
    field('current').textContent = s.current;
    field('latest').textContent = s.latest || (s.checkedAt && !s.error ? '暂无正式版' : '—');
    field('time').textContent = s.checkedAt ? new Date(s.checkedAt).toLocaleString() : '等待首次检查';
    field('release').href = s.latest && /^v?\d+\.\d+(?:\.\d+)?$/.test(s.latest) ? `${repo}/releases/tag/${s.latest}` : `${repo}/releases`;
    
    const notesEl = field('notes');
    if (s.notes) {
      notesEl.hidden = false;
      notesEl.innerHTML = renderReleaseMarkdown(s.notes);
    } else {
      notesEl.hidden = true;
      notesEl.innerHTML = '';
    }

    const progCard = field('progress-card');
    if (progCard) {
      if (active(s)) {
        progCard.hidden = false;
        const p = s.progress || {};
        const pct = p.pct != null ? p.pct : (s.phase === 'downloading' ? 25 : s.phase === 'staging' ? 65 : s.phase === 'prepared' ? 85 : 95);
        field('progress-fill').style.width = pct + '%';
        field('progress-pct').textContent = pct + '%';
        field('progress-label').textContent = p.label || (s.phase === 'downloading' ? '正在下载更新包…' : s.phase === 'staging' ? '正在解压校验…' : s.phase === 'prepared' ? '准备交接服务…' : `在途请求处理中（${s.active} 个）…`);
        field('progress-hint').textContent = s.active > 0 ? `服务保持正常运行中（${s.active} 个在途请求），平滑交接零中断` : '服务平滑切换中，在途请求零中断';
      } else {
        progCard.hidden = true;
      }
    }

    const phase = {downloading:'正在下载并校验更新包…',staging:'正在校验文件完整性并解压…',prepared:'更新已准备好，正在平滑交接服务…',
      draining: s.active > 0 ? `在途请求持续响应中（${s.active} 个），完成后平滑切入新版…` : '在途请求已就绪，正在无缝切入新版本…'};
    const needsFullUpgrade = s.needsFullUpgrade === true;
    const noKey = !hasAdminKey();
    field('status').textContent = needsFullUpgrade
      ? '此更新变更了启动器或依赖，需下载完整发布包手动升级。'
      : phase[s.phase] || s.detail || s.error || (noKey ? '请先登录管理台以检查或安装更新。' : s.available ?
        (!s.managed ? '请通过启动器启动网关以安装更新。' : !s.verifiedAsset ? '此版本提供手动下载。' : '可安装新版本。更新过程服务不中断，在途请求零影响。') : s.latest ? '当前已是最新正式版。' : '');
    field('status').style.color = needsFullUpgrade ? '#a32d2d' : '';
    field('install').hidden = !(s.available && s.managed && s.verifiedAsset) || needsFullUpgrade;
    field('install').disabled = active(s) || action || !!s.error || needsFullUpgrade || noKey;
    field('check').disabled = active(s) || action || noKey;
  }
  function schedule(ms) {
    clearTimeout(timer);
    if (!document.hidden) timer = setTimeout(refresh,ms);
  }
  async function refresh() {
    if (document.hidden || running || action) return;
    running = true;
    try {
      const r = await fetch('/v1/version',{cache:'no-store', signal:AbortSignal.timeout(4000)});
      if (!r.ok) throw Error();
      render(await r.json());
    } catch { if (panel.open) field('status').textContent = waiting ? '正在切换服务，等待重新连接…' : '暂时无法连接网关。'; }
    finally {
      running = false;
      const boot = !state?.checkedAt && firstRetry;
      if (boot) firstRetry = false;
      schedule(waiting ? 500 : panel.open ? 6000 : boot ? 3500 : 15 * 60_000);
    }
  }
  function hasAdminKey() {
    try { return !!sessionStorage.getItem('gateway_admin'); } catch { return false; }
  }
  function handleAuthExpired(status, msg) {
    try { sessionStorage.removeItem('gateway_admin'); } catch {}
    const errMsg = msg || (status === 403
      ? '权限不足：请使用管理 Key (Admin) 登录后再检查或安装更新'
      : '管理认证已失效，请重新输入管理 Key');
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('gateway:auth-required', { detail: { status, message: errMsg } }));
    }
    const mask = document.querySelector('#maskKey');
    if (mask && !mask.classList.contains('on')) {
      const hint = document.getElementById('keyHint');
      if (hint) {
        hint.innerHTML = `<span style="color:#dc2626;font-weight:600">${escapeHtml(errMsg)}</span>`;
      }
      mask.classList.add('on');
      const inp = document.getElementById('fApi');
      if (inp) inp.focus();
    }
    return errMsg;
  }
  async function api(path, opts = {}) {
    let key = '';
    try { key = sessionStorage.getItem('gateway_admin') || ''; } catch {}
    if (!key) throw new Error('请先登录管理台后再检查或安装更新');
    const r = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), authorization: 'Bearer ' + key } });
    let body = null;
    try { body = await r.json(); } catch {}
    if (r.status === 401 || r.status === 403) {
      throw new Error(handleAuthExpired(r.status, body?.error?.message || body?.message));
    }
    if (!r.ok) {
      let msg = body?.error?.message || body?.message || ('HTTP ' + r.status);
      if (body?.error?.hint && !msg.includes(body.error.hint)) msg += '（' + body.error.hint + '）';
      const ra = r.headers?.get?.('retry-after');
      if (ra && !msg.includes(ra)) msg += `（请 ${ra}s 后重试）`;
      throw new Error(msg);
    }
    return body;
  }
  async function command(name) {
    if (action) return;
    action = true;
    clearTimeout(timer);
    field('check').disabled = field('install').disabled = true;
    field('status').textContent = name === 'check' ? '正在检查 GitHub…' : '正在准备更新…';
    try {
      // 自己读取 sessionStorage 里的管理 Key，不再依赖 webui.html 暴露的 window.api 全局。
      const s = await api('/v1/version/'+name,{method:'POST'});
      action = false;
      render(s);
    } catch (e) {
      action = false;
      if (state) render(state);
      field('status').textContent = e.message;
      if (panel.open && document.querySelector('#maskKey.on')) panel.close();
    } finally { schedule(waiting ? 750 : 10_000); }
  }
  tag.onclick = () => { if (!panel.open) panel.showModal(); void refresh(); };
  field('close').onclick = () => panel.close();
  field('check').onclick = () => void command('check');
  field('install').onclick = () => void command('install');
  panel.addEventListener('close',()=>tag.focus());
  document.addEventListener('visibilitychange',()=>{ if (document.hidden) clearTimeout(timer); else void refresh(); });
  void refresh();
}
