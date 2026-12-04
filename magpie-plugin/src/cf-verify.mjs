#!/usr/bin/env node
/**
 * cf-verify.mjs —— 「过CF验证」与浏览器登录辅助管理器（Magpie 无外依版）
 *
 * 核心功能：
 *   1. 调起系统可见的 Chrome/Edge 浏览器窗口，直达 claude.ai（或自定义镜像 base）
 *   2. 通过 CDP 种入待恢复账号的 sessionKey，并监听 Cloudflare 验证完成
 *   3. 用户在可见窗口内完成「确认您是真人」点选后，CDP 自动捕获新 cf_clearance 及配套 User-Agent
 *   4. 使用 node:http/https 栈（nodeFetch，零外部依赖）校验组织/邮箱并回调写回凭据
 *   5. 支持单账号即时过CF（verifyCfSingle）、多账号顺序批量过CF（createCfVerifyManager）
 *      以及无 sessionKey 交互式浏览器登录（loginWithBrowser）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execSync, execFileSync } from 'node:child_process';
import { nodeFetch as fetch, resolveProxy } from './node-fetch.mjs';
import { extractSessionKey, DEFAULT_UA } from './upstream.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const LIVE_STATES = new Set(['starting', 'waiting', 'capturing']);
const ALLOCATED_PORTS = new Set();
const PROFILES_IN_USE = new Set();

function hostnameOfBase(base = 'https://claude.ai') {
  const raw = String(base || '').trim();
  if (!raw) return 'claude.ai';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return u.hostname.replace(/^\[|\]$/g, '').replace(/^\./, '').toLowerCase() || 'claude.ai';
  } catch {
    return 'claude.ai';
  }
}

function originOfBase(base = 'https://claude.ai') {
  try {
    return new URL(String(base || 'https://claude.ai')).origin;
  } catch {
    return 'https://claude.ai';
  }
}

function buildCookieParams(name, value, targetOrigin, opts = {}) {
  const host = hostnameOfBase(targetOrigin);
  const isClaude = host === 'claude.ai' || host.endsWith('.claude.ai');
  const params = {
    name,
    value,
    url: `${targetOrigin}/`,
    path: '/',
    secure: targetOrigin.startsWith('https:'),
    httpOnly: opts.httpOnly !== undefined ? opts.httpOnly : true,
    sameSite: opts.sameSite || 'Lax',
  };
  if (isClaude) {
    params.domain = '.claude.ai';
  } else if (host && !net.isIP(host)) {
    params.domain = host;
  }
  return params;
}

/**
 * 为 Chromium 启动参数解析代理标志（剥离代理凭据，仅保留 protocol//host:port）。
 * @param {string} [targetUrl='https://claude.ai']
 * @param {string|boolean} [proxyOpt='auto']
 * @returns {string[]}
 */
export function browserProxyArgs(targetUrl = 'https://claude.ai', proxyOpt = 'auto') {
  if (proxyOpt === 'direct' || proxyOpt === false) return ['--no-proxy-server'];
  const resolved = resolveProxy(targetUrl, proxyOpt);
  if (!resolved) return [];
  try {
    const u = new URL(resolved);
    u.username = '';
    u.password = '';
    const clean = `${u.protocol}//${u.host}`;
    return clean ? [`--proxy-server=${clean}`] : [];
  } catch {
    return [];
  }
}

export function getDefaultBrowserWindows() {
  if (process.platform !== 'win32') return null;
  try {
    const raw = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', '/v', 'ProgId'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500,
      windowsHide: true,
    });
    const progMatch = raw.match(/ProgId\s+REG_SZ\s+([a-zA-Z0-9._-]+)/);
    if (!progMatch) return null;
    const progId = progMatch[1];
    const cmdRaw = execFileSync('reg', ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500,
      windowsHide: true,
    });
    const cmdMatch = cmdRaw.match(/REG_SZ\s+(.+)/);
    if (!cmdMatch) return null;
    const str = cmdMatch[1].trim();
    const exeMatch = str.match(/^"([^"]+)"/) || str.match(/^(\S+)/);
    const exe = exeMatch ? exeMatch[1] : null;
    if (exe && fs.existsSync(exe)) return exe;
  } catch {}
  return null;
}

export function activateBrowserWindow(pid) {
  void pid;
  if (process.platform !== 'win32') return;
  const ps = `
    $names = @('chrome', 'msedge', 'brave', 'chromium')
    $procs = Get-Process $names -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
    if ($procs) {
      $sig = '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);'
      $type = Add-Type -MemberDefinition $sig -Name NativeAct -Namespace Win32 -PassThru -ErrorAction SilentlyContinue
      foreach ($p in $procs) {
        [Win32.NativeAct]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null
        [Win32.NativeAct]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
      }
    }
  `;
  try {
    spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } catch {}
}

export function findBrowser(opts = {}) {
  const preferDefault = typeof opts === 'boolean' ? opts : !!opts?.preferDefault;
  if (process.env.LOGIN_BROWSER && fs.existsSync(process.env.LOGIN_BROWSER)) {
    return process.env.LOGIN_BROWSER;
  }

  // 1. Linux 平台
  if (process.platform === 'linux') {
    const linuxPaths = [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/lib/chromium/chromium',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
    ];
    for (const p of linuxPaths) {
      try { if (fs.existsSync(p)) return p; } catch {}
    }
    try {
      const found = execSync('which chromium chromium-browser microsoft-edge edge google-chrome 2>/dev/null', {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
      if (found && fs.existsSync(found)) return found;
    } catch {}
    throw new Error('找不到系统自带的 Chromium 浏览器，可用 LOGIN_BROWSER 环境变量指定浏览器路径');
  }

  // 2. macOS 平台
  if (process.platform === 'darwin') {
    const macPaths = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
    for (const p of macPaths) {
      try { if (fs.existsSync(p)) return p; } catch {}
    }
    throw new Error('找不到 Chrome/Edge，可用 LOGIN_BROWSER 环境变量指定浏览器路径');
  }

  // 3. Windows 平台
  const defaultBrowser = getDefaultBrowserWindows();

  const chromePaths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  const edgePaths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];

  if (preferDefault && defaultBrowser && /chrome|edge|brave|chromium|vivaldi|360/i.test(defaultBrowser)) {
    return defaultBrowser;
  }

  for (const p of chromePaths) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }

  if (defaultBrowser && /chrome|edge|brave|chromium|vivaldi|360/i.test(defaultBrowser)) {
    return defaultBrowser;
  }

  for (const p of edgePaths) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }

  if (defaultBrowser) return defaultBrowser;

  throw new Error('找不到可用的浏览器（Chrome/Edge/默认浏览器），可用 LOGIN_BROWSER 环境变量指定浏览器 exe 路径');
}

export function freePort() {
  return new Promise((resolve, reject) => {
    function pick() {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => {
          if (ALLOCATED_PORTS.has(p)) {
            setTimeout(pick, 30);
          } else {
            ALLOCATED_PORTS.add(p);
            resolve(p);
          }
        });
      });
    }
    pick();
  });
}

/** 等 CDP 调试端口就绪；返回 version 信息，超时、取消或进程提前退出返回 null */
export async function waitCdp(port, timeoutSec, flow = null) {
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    if (flow?.state === 'cancelled') return null;
    if (flow?.proc && (flow.proc.exitCode !== null || flow.proc.killed)) {
      return null;
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { proxy: 'direct', timeoutMs: 2000 });
      if (r.ok) return await r.json();
    } catch { /* 端口未就绪 */ }
    if (flow?.state === 'cancelled' || Date.now() >= deadline) return null;
    await sleep(400);
  }
}

/**
 * 把刚拉起的浏览器窗口拉到前台（防止被遮挡）
 */
export function focusBrowserWindow(pid) {
  if (process.platform === 'win32') {
    const ps = `$TargetPid = ${pid || 0}; Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class Win32Focus {[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);}' -ErrorAction SilentlyContinue; $d = (Get-Date).AddSeconds(12); while ((Get-Date) -lt $d) { $p = $null; if ($TargetPid -gt 0) { $p = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; }; if (-not $p) { $p = Get-Process -Name chrome, msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -Last 1; }; if ($p) { [Win32Focus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [Win32Focus]::BringWindowToTop($p.MainWindowHandle) | Out-Null; [Win32Focus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; exit 0; }; Start-Sleep -Milliseconds 400; }; exit 1;`;
    try {
      const b64 = Buffer.from(ps, 'utf16le').toString('base64');
      spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {}
  } else if (process.platform === 'linux') {
    try {
      const targetPid = pid ? Number(pid) : 0;
      const shCmd = targetPid > 0
        ? `wids=$(xdotool search --all --pid ${targetPid} 2>/dev/null); for w in $wids; do xdotool windowactivate --sync "$w" 2>/dev/null; xdotool windowraise "$w" 2>/dev/null; done; xdotool search --onlyvisible --class chromium windowactivate 2>/dev/null || true`
        : `xdotool search --onlyvisible --class chromium windowactivate 2>/dev/null || true`;
      spawn('sh', ['-c', shCmd], { stdio: 'ignore', env: process.env });
    } catch {}
  }
}

/** 极简 CDP 客户端 */
export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.addEventListener('message', ev => {
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (!m.id || !this.pending.has(m.id)) return;
      const { resolve, reject, timer } = this.pending.get(m.id);
      this.pending.delete(m.id);
      clearTimeout(timer);
      m.error ? reject(new Error(m.error.message || 'CDP error')) : resolve(m.result);
    });
  }

  static async connect(url) {
    if (typeof WebSocket === 'undefined') {
      throw new Error('需要 Node.js 22+（全局 WebSocket）；当前版本不支持 CDP 连接');
    }
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP 连接超时')), 8000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('CDP 连接失败（调试端口拒绝 WebSocket 连接）')); }, { once: true });
    });
    return new CDP(ws);
  }

  call(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时: ${method}`));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  close() { try { this.ws.close(); } catch { /* noop */ } }
}

/**
 * 过滤出 claude.ai 域（及可选自定义 base 域）的 cookie
 */
export function claudeCookies(cookies, base = 'https://claude.ai') {
  const baseHost = hostnameOfBase(base);
  return (cookies || []).filter(c => {
    const d = String(c.domain || '').replace(/^\./, '').toLowerCase();
    if (!d) return false;
    if (d === 'claude.ai' || d.endsWith('.claude.ai')) return true;
    if (baseHost && baseHost !== 'claude.ai') {
      return d === baseHost || d.endsWith(`.${baseHost}`);
    }
    return false;
  });
}

/** 取回目标站点及 claude.ai 域下的全部 cookie（含 HttpOnly） */
export async function readCookies(flow, base = flow?.base || 'https://claude.ai') {
  const origin = `${originOfBase(base)}/`;
  const urls = origin === 'https://claude.ai/' ? [origin] : [origin, 'https://claude.ai/'];

  // 1) 页面级 Network.getCookies
  try {
    if (flow.pageCdp && flow.pageCdp.ws.readyState === 1) {
      const r = await flow.pageCdp.call('Network.getCookies', { urls });
      if (Array.isArray(r?.cookies) && r.cookies.length) return r.cookies;
    }
  } catch { /* 断线走下面兜底 */ }

  // 2) 浏览器级 Storage.getCookies（Chrome/Edge 100+，非无痕模式兜底）
  try {
    if (flow.cdp && flow.cdp.ws.readyState === 1) {
      const r = await flow.cdp.call('Storage.getCookies');
      if (Array.isArray(r?.cookies)) return r.cookies;
    }
  } catch { /* 老版本回退到页面 target */ }

  // 3) 页面级 Network.getAllCookies
  if (flow.pageCdp && flow.pageCdp.ws.readyState === 1) {
    try {
      const r = await flow.pageCdp.call('Network.getAllCookies');
      return r?.cookies || [];
    } catch {}
  }
  return [];
}

/** 用新捕获的 cookie 和 ua 验证登录态并获取组织信息与邮箱 */
export async function validateLogin({ cookie, ua = DEFAULT_UA, base = 'https://claude.ai', proxy = 'auto' } = {}) {
  const cleanBase = String(base || 'https://claude.ai').replace(/\/+$/, '');
  const headers = {
    cookie,
    'user-agent': ua || DEFAULT_UA,
    accept: 'application/json',
    origin: cleanBase,
    referer: cleanBase + '/',
  };

  let email = '';
  try {
    const bootR = await fetch(`${cleanBase}/api/bootstrap`, {
      headers,
      proxy,
      timeoutMs: 10000,
    });
    if (bootR.ok) {
      const bootData = await bootR.json().catch(() => null);
      if (bootData?.account?.email_address) {
        email = String(bootData.account.email_address).toLowerCase().trim();
      }
    }
  } catch {}

  const r = await fetch(`${cleanBase}/api/organizations`, {
    headers,
    proxy,
    timeoutMs: 15000,
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${txt.slice(0, 120)}`);
  let arr;
  try { arr = JSON.parse(txt); } catch { throw new Error('组织接口返回非 JSON'); }
  const list = Array.isArray(arr) ? arr : (arr.data || []);
  const org = list[0]?.uuid;
  if (!org) throw new Error('未返回组织信息（登录可能未完成）');
  return { org, name: list[0]?.name || '', plan: list[0]?.rate_limit_tier || '', email };
}

/** 清扫遗留的临时 profile */
export function sweepStaleProfiles() {
  let entries;
  try { entries = fs.readdirSync(os.tmpdir(), { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (!/^(?:claude-cf-verify-|claude-free-login-|claude-free-har-|cfv-manual-test)/.test(ent.name)) continue;
    const full = path.join(os.tmpdir(), ent.name);
    if (PROFILES_IN_USE.has(full)) continue;
    try {
      fs.rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      console.log(`[profile-sweep] 已清理遗留临时目录 ${ent.name}`);
    } catch { /* 可能被残留 Chrome 进程占用，下次启动再清 */ }
  }
}

function cleanupSession(f, onAfterCleanup = null) {
  if (f.port) ALLOCATED_PORTS.delete(f.port);
  try { f.pageCdp?.close(); } catch { /* noop */ }
  try { f.cdp?.close(); } catch { /* noop */ }
  if (f.proc && !f.proc.killed && f.proc.exitCode === null) {
    if (process.platform === 'win32') {
      try { spawn('taskkill', ['/PID', String(f.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* noop */ }
    } else {
      try { f.proc.kill('SIGTERM'); } catch { /* noop */ }
    }
  }
  if (f.profile) {
    const profile = f.profile;
    f.profile = '';
    setTimeout(() => {
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); } catch { /* noop */ }
      PROFILES_IN_USE.delete(profile);
    }, 800).unref?.();
  }
  onAfterCleanup?.();
}

/** 连接页面 target 并确保导航到目标 URL */
async function connectPage(f, url) {
  for (let i = 0; i < 12; i++) {
    if (f.state === 'cancelled') return null;
    if (f.proc && (f.proc.exitCode !== null || f.proc.killed)) return null;
    try {
      const list = await (await fetch(`http://127.0.0.1:${f.port}/json/list`, {
        proxy: 'direct',
        timeoutMs: 2000,
      })).json();
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) {
        const p = await CDP.connect(page.webSocketDebuggerUrl);
        try {
          await p.call('Page.enable');
          await p.call('Page.addScriptToEvaluateOnNewDocument', {
            source: `try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}`,
          }).catch(() => {});
          await p.call('Runtime.evaluate', {
            expression: `try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}`,
          }).catch(() => {});
          const cur = String(page.url || '');
          if (!cur || cur === 'about:blank') await p.call('Page.navigate', { url });
        } catch { /* 导航失败不影响后续 */ }
        return p;
      }
    } catch { /* 端口还没就绪 */ }
    await sleep(500);
  }
  return null;
}

/**
 * 启动可见无痕浏览器并建立页面级 CDP 会话（供过CF与浏览器登录复用）。
 */
async function launchIncognitoSession(f, { target, proxy = 'auto', profilePrefix = 'claude-cf-verify-', onExitState = null, closeHint = '' }) {
  const exe = findBrowser();
  f.browser = path.basename(exe);
  f.port = await freePort();
  if (f.state === 'cancelled') return false;

  f.profile = path.join(os.tmpdir(), `${profilePrefix}${f.id}`);
  fs.mkdirSync(f.profile, { recursive: true });
  PROFILES_IN_USE.add(f.profile);

  const rnd = (n) => Math.floor(Math.random() * n);
  const pick = (arr) => arr[rnd(arr.length)];
  const SIZES = [[1366, 768], [1440, 900], [1536, 864], [1600, 900], [1680, 1050], [1920, 1080], [1280, 800], [1856, 1044]];
  const LANGS = ['ja-JP,ja,en-US,en;q=0.8', 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7', 'ja,en-US;q=0.9,en;q=0.8', 'ja-JP,ja,en;q=0.8'];
  const [pw, ph] = pick(SIZES);
  const fsize = [pw + rnd(25) - 12, ph + rnd(25) - 12];
  const flang = pick(LANGS);
  f.fingerprint = { size: `${fsize[0]}x${fsize[1]}`, lang: flang, tz: 'Asia/Tokyo', incognito: true };

  const args = [
    `--remote-debugging-port=${f.port}`,
    `--user-data-dir=${f.profile}`,
    '--incognito',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,OptimizationHints',
    '--disable-infobars',
    `--window-size=${fsize[0]},${fsize[1]}`,
    `--accept-lang=${flang}`,
    ...browserProxyArgs(target, proxy),
    '--new-window',
    target,
  ];
  const env = { ...process.env };
  if (process.platform === 'linux' && !env.DISPLAY) {
    try {
      const xFiles = fs.readdirSync('/tmp/.X11-unix');
      const found = xFiles.find(name => /^X\d+$/.test(name));
      if (found) env.DISPLAY = ':' + found.slice(1);
    } catch {}
    if (!env.DISPLAY) env.DISPLAY = ':77';
  }

  if (f.state === 'cancelled') return false;

  f.proc = spawn(exe, args, { stdio: 'ignore', windowsHide: false, env });
  f.proc.on('error', e => {
    if (f.state !== 'cancelled') {
      f.state = 'error';
      f.message = `浏览器启动失败：${e.message}`;
    }
    onExitState?.();
  });
  f.proc.on('exit', () => {
    if (LIVE_STATES.has(f.state)) {
      f.state = 'closed';
      f.message = closeHint || '浏览器窗口已被关闭';
    }
    onExitState?.();
  });

  const ver = await waitCdp(f.port, 60, f);
  if (f.state === 'cancelled') return false;
  if (!ver?.webSocketDebuggerUrl) {
    if (f.state !== 'closed' && f.state !== 'error') {
      f.state = 'error';
      f.message = '浏览器已启动，但调试端口 60 秒内没就绪（可能被安全软件拦截），请重试';
    }
    return false;
  }

  f.cdp = await CDP.connect(ver.webSocketDebuggerUrl);
  try { const v = await f.cdp.call('Browser.getVersion'); f.ua = v?.userAgent || ''; } catch {}

  f.pageCdp = await connectPage(f, target);
  if (f.state === 'cancelled') return false;
  if (!f.pageCdp) {
    if (f.state !== 'closed' && f.state !== 'error') {
      f.state = 'error';
      f.message = '无法连接页面调试通道，无痕模式下无法种入登录态，请重试';
    }
    return false;
  }

  try { await f.pageCdp.call('Emulation.setTimezoneOverride', { timezoneId: f.fingerprint.tz }); } catch { /* noop */ }
  try { await f.pageCdp.call('Emulation.setLocaleOverride', { locale: 'ja-JP' }); } catch { /* noop */ }
  return true;
}

/**
 * 创建过CF流程管理器。
 *
 * @param {{onCapture?: Function, webUrl?: string|Function, timeoutMs?: number, proxy?: string|boolean, onBatchDone?: Function}} [opts]
 *   onCapture({ accountId, cookie, ua, org, name, plan, email }) → 回调写回凭据
 */
export function createCfVerifyManager(opts = {}) {
  const {
    onCapture,
    webUrl = 'https://claude.ai/',
    timeoutMs = 5 * 60 * 1000,
    proxy = 'auto',
    onBatchDone,
  } = opts;

  sweepStaleProfiles();

  const flows = new Map();
  const MAX_FLOW_HISTORY = 100;
  let active = null;

  function stateOf(f) {
    return {
      id: f.id,
      account_id: f.accountId,
      state: f.state,
      message: f.message,
      browser: f.browser || '',
      fingerprint: f.fingerprint || null,
      startedAt: f.startedAt,
      expiresAt: f.expiresAt,
      account: f.account || null,
    };
  }

  function state(fid) {
    const f = flows.get(fid);
    if (f) return stateOf(f);
    if (batch && batch.id === fid) return batchStateOf(batch);
    return null;
  }

  function activeFlow() {
    return active && LIVE_STATES.has(active.state) ? active : null;
  }

  function cleanup(f) {
    cleanupSession(f, () => {
      if (active === f) active = null;
    });
  }

  async function run(f) {
    try {
      const defaultTarget = typeof webUrl === 'function' ? webUrl() : webUrl;
      const target = (f.base && String(f.base).trim()) || defaultTarget || 'https://claude.ai/';
      const targetOrigin = originOfBase(target);
      f.base = targetOrigin;

      console.log(`[cfverify] ${f.id} 正在启动过CF浏览器 (${targetOrigin})`);
      const ok = await launchIncognitoSession(f, {
        target,
        proxy,
        profilePrefix: 'claude-cf-verify-',
        onExitState: () => { if (active === f) active = null; },
        closeHint: '浏览器窗口已被关闭，未捕获到新的 cf_clearance；可重新发起',
      });
      if (!ok) {
        if (f.state !== 'cancelled') {
          try { f.proc?.kill(); } catch { /* noop */ }
        }
        return;
      }

      const seeded = await f.pageCdp.call(
        'Network.setCookie',
        buildCookieParams('sessionKey', f.sessionKey, targetOrigin, { httpOnly: true, sameSite: 'Lax' }),
      ).catch(() => null);
      if (!(seeded === true || seeded?.success === true)) {
        if (f.state !== 'cancelled') {
          f.state = 'error';
          f.message = '种入 sessionKey 失败（页面级 CDP 拒绝），请重试';
        }
        try { f.proc?.kill(); } catch { /* noop */ }
        return;
      }
      await f.pageCdp.call('Page.reload', { ignoreCache: true }).catch(() => {});

      focusBrowserWindow(f.proc.pid);
      if (f.state === 'cancelled') return;
      f.state = 'waiting';
      f.message = `已弹出浏览器并载入 ${hostnameOfBase(targetOrigin)} —— 请在窗口里完成 Cloudflare 验证`
        + '（「确认您是真人」点选等），通过后自动捕获新 cf_clearance 并写回凭据';

      let consecutiveFails = 0;
      while (Date.now() < f.expiresAt && f.state !== 'cancelled' && f.state !== 'closed') {
        if (f.proc && (f.proc.exitCode !== null || f.proc.killed)) break;
        let cookies = [];
        try {
          cookies = claudeCookies(await readCookies(f, targetOrigin), targetOrigin);
          consecutiveFails = 0;
        } catch (e) {
          console.warn(`[cfverify] ${f.id} 读取 cookie 失败: ${e.message}`);
          f.message = `读取浏览器 cookie 失败（${e.message}），重试中…`;
          if (++consecutiveFails >= 4) {
            f.state = 'closed';
            f.message = '浏览器连接已断开，未捕获到新的 cf_clearance；可重新发起';
            if (active === f) active = null;
            break;
          }
          cookies = [];
        }

        if (cookies.some(c => c.name === 'cf_clearance' && c.value)) {
          f.state = 'capturing';
          f.message = '✅ 检测到新 cf_clearance，正在校验登录态并写回凭据…';
          const cookie = cookies.map(c => `${c.name}=${c.value}`).join('; ');
          const ua = f.ua || DEFAULT_UA;
          const info = await validateLogin({ cookie, ua, base: targetOrigin, proxy });
          const payload = {
            accountId: f.accountId,
            cookie,
            ua,
            org: info.org,
            name: info.name,
            plan: info.plan,
            email: info.email || '',
          };
          const account = onCapture ? await onCapture(payload) : null;
          f.account = account || { id: f.accountId };
          f.state = 'done';
          f.message = '✅ cf_clearance 已更新并写回凭据';
          console.log(`[cfverify] ${f.id} 账号 ${f.accountId} 新 cf_clearance 已更新 (org=${info.org} plan=${info.plan || '-'})`);
          break;
        }
        await sleep(1500);
      }

      if (LIVE_STATES.has(f.state)) {
        f.state = 'timeout';
        f.message = '过CF超时（未在限定时间内捕获到新 cf_clearance），可重新发起';
      }
    } catch (e) {
      if (f.state !== 'cancelled' && f.state !== 'closed') {
        f.state = 'error';
        f.message = e.message || String(e);
        console.warn(`[cfverify] ${f.id} 流程异常: ${f.message}`);
      }
    } finally {
      cleanup(f);
      try { f.onDone?.(f); } catch { /* noop */ }
    }
  }

  /* —— 批量过CF：顺序弹窗逐个捕获，一次只弹一个浏览器窗口 —— */
  const BATCH_LIVE = new Set(['starting', 'running']);
  let batch = null;

  function batchStateOf(b) {
    return {
      id: b.id,
      state: b.state,
      message: b.current ? `${b.index + 1}/${b.total} · ${b.current.message}` : b.message,
      startedAt: b.startedAt,
      batch: {
        index: b.index,
        total: b.total,
        current_account_id: b.current ? b.current.accountId : null,
        results: b.results,
      },
    };
  }

  function batchLive() {
    return batch && BATCH_LIVE.has(batch.state) ? batch : null;
  }

  function makeFlow(accountId, sessionKey, flowOpts = {}) {
    const sk = extractSessionKey(sessionKey);
    const f = {
      id: 'cf' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      accountId,
      sessionKey: sk,
      base: flowOpts.base ? String(flowOpts.base).trim() : '',
      onDone: typeof flowOpts.onDone === 'function' ? flowOpts.onDone : null,
      state: 'starting',
      message: '正在启动浏览器…',
      startedAt: Date.now(),
      expiresAt: Date.now() + timeoutMs,
    };
    flows.set(f.id, f);
    if (flows.size > MAX_FLOW_HISTORY) {
      for (const [fid, old] of flows) {
        if (flows.size <= MAX_FLOW_HISTORY) break;
        if (!LIVE_STATES.has(old.state) && old !== active) flows.delete(fid);
      }
    }
    active = f;
    return f;
  }

  async function driveBatch(b) {
    while (b.queue.length && b.state === 'running') {
      const item = b.queue.shift();
      const f = makeFlow(item.id, item.sessionKey, { base: item.base });
      b.current = f;
      console.log(`[cfverify] 批量 ${b.index + 1}/${b.total}：账号 ${item.id} 开始过CF`);
      await run(f);
      b.results.push({ id: item.id, ok: f.state === 'done', state: f.state, message: f.message });
      b.index++;
      b.current = null;
      if (f.state === 'closed' && b.state === 'running' && b.queue.length) {
        b.state = 'cancelled';
        b.message = '检测到浏览器窗口被关闭，批量已停止';
        console.log(`[cfverify] ${b.message}`);
      }
    }
    const okN = b.results.filter(x => x.ok).length;
    const cancelled = b.state === 'cancelled';
    b.message = `批量过CF结束：成功 ${okN}/${b.total}` + (cancelled ? '（中途取消，剩余账号未处理）' : '');
    b.state = cancelled ? 'cancelled' : 'done';
    console.log(`[cfverify] ${b.message} (${b.results.map(x => `${x.id}:${x.ok ? 'ok' : x.state}`).join(' ')})`);
    try { onBatchDone?.(batchStateOf(b)); } catch { /* noop */ }
  }

  return {
    /**
     * 发起一次「手动过CF」。
     * @param {string} accountId
     * @param {string} sessionKey
     * @param {{ base?: string, onDone?: Function }} [flowOpts]
     */
    start(accountId, sessionKey, flowOpts = {}) {
      const sk = extractSessionKey(sessionKey);
      if (!sk) return { ok: false, error: '该账号没有 sessionKey，无法过CF（请重新登录导入）' };
      const b = batchLive();
      if (b) return { ok: false, error: `批量过CF进行中（${b.index + 1}/${b.total}），等它完成` };
      const cur = activeFlow();
      if (cur) {
        if (cur.accountId === accountId) return { ok: true, flowId: cur.id, reused: true };
        return { ok: false, error: `已有一个过CF流程在进行中（账号 ${cur.accountId}），等它完成后再试` };
      }
      const f = makeFlow(accountId, sk, flowOpts);
      run(f);
      return { ok: true, flowId: f.id };
    },

    /**
     * 一键批量过CF：顺序逐个弹窗验证。
     * @param {Array<{id: string, sessionKey: string, base?: string}>} items
     */
    startBatch(items) {
      const list = (Array.isArray(items) ? items : [])
        .map(x => (x && x.id ? { id: x.id, sessionKey: extractSessionKey(x.sessionKey), base: x.base } : null))
        .filter(x => x && x.id && x.sessionKey);
      if (!list.length) return { ok: false, error: '没有可过CF的账号（缺 sessionKey）' };
      const cur = batchLive();
      if (cur) return { ok: true, flowId: cur.id, reused: true };
      const single = activeFlow();
      if (single) return { ok: false, error: `单个过CF流程进行中（账号 ${single.accountId}），等它完成后再批量` };
      const b = {
        id: 'cfB' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        queue: list,
        index: 0,
        total: list.length,
        results: [],
        current: null,
        state: 'running',
        message: `批量过CF：共 ${list.length} 个账号，逐个弹出浏览器…`,
        startedAt: Date.now(),
      };
      batch = b;
      driveBatch(b).catch(e => {
        b.state = 'error';
        b.message = e.message || String(e);
        try { onBatchDone?.(batchStateOf(b)); } catch { /* noop */ }
      });
      return { ok: true, flowId: b.id };
    },

    /** 取消批量或单账号过CF流程 */
    cancel(fid) {
      if (batch && batch.id === fid && BATCH_LIVE.has(batch.state)) {
        batch.state = 'cancelled';
        batch.message = '正在取消（当前账号完成后停止）…';
        if (batch.current && LIVE_STATES.has(batch.current.state)) {
          batch.current.state = 'cancelled';
          batch.current.message = '已取消';
          cleanup(batch.current);
        }
        return true;
      }
      const f = flows.get(fid);
      if (f && LIVE_STATES.has(f.state)) {
        f.state = 'cancelled';
        f.message = '已取消';
        cleanup(f);
        return true;
      }
      return false;
    },

    state,
    activeFlow: () => (active ? stateOf(active) : null),
    activeBatch: () => (batch && BATCH_LIVE.has(batch.state) ? batchStateOf(batch) : null),
  };
}

/**
 * 单账号即时过CF验证（同步 await 结果，支持 AbortSignal）。
 */
export async function verifyCfSingle({
  accountId = 'account',
  sessionKey,
  base = 'https://claude.ai',
  proxy = 'auto',
  timeoutMs = 5 * 60 * 1000,
  signal,
} = {}) {
  const sk = extractSessionKey(sessionKey);
  if (!sk) return { ok: false, state: 'error', message: '缺少 sessionKey，无法过 CF' };
  if (signal?.aborted) return { ok: false, state: 'cancelled', message: '已取消' };

  const cleanBase = String(base || 'https://claude.ai').replace(/\/+$/, '');
  let captured = null;
  let settled = false;

  return await new Promise((resolve) => {
    let flowId = null;
    let mgr = null;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(res);
    };

    const onAbort = () => {
      if (mgr && flowId) mgr.cancel(flowId);
      finish({ ok: false, state: 'cancelled', message: '已取消' });
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    mgr = createCfVerifyManager({
      webUrl: `${cleanBase}/`,
      timeoutMs,
      proxy,
      onCapture: async (payload) => {
        captured = payload;
        return { id: payload.accountId };
      },
    });

    const res = mgr.start(accountId, sk, {
      base: cleanBase,
      onDone: (f) => {
        if (f.state === 'done' && captured) {
          finish({
            ok: true,
            cookie: captured.cookie,
            ua: captured.ua,
            org: captured.org,
            name: captured.name,
            plan: captured.plan,
            email: captured.email || '',
          });
        } else {
          finish({
            ok: false,
            state: f.state || 'error',
            message: f.message || '过 CF 失败',
          });
        }
      },
    });

    if (!res.ok) {
      finish({ ok: false, state: 'error', message: res.error || '无法启动过 CF 流程' });
      return;
    }
    flowId = res.flowId;
    if (signal?.aborted) onAbort();
  });
}

/**
 * 弹出无痕浏览器让用户登录 Claude（不预置 sessionKey），捕获登录后的 sessionKey / cookie / ua / org / email。
 */
export async function loginWithBrowser({
  base = 'https://claude.ai',
  proxy = 'auto',
  timeoutMs = 5 * 60 * 1000,
  signal,
} = {}) {
  if (signal?.aborted) return { ok: false, state: 'cancelled', message: '已取消' };

  sweepStaleProfiles();
  const cleanBase = String(base || 'https://claude.ai').replace(/\/+$/, '');
  const targetOrigin = originOfBase(cleanBase);
  const target = `${cleanBase}/login`;
  const f = {
    id: 'lg' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    base: targetOrigin,
    state: 'starting',
    message: '正在启动浏览器…',
    startedAt: Date.now(),
    expiresAt: Date.now() + timeoutMs,
  };

  const onAbort = () => {
    f.state = 'cancelled';
    f.message = '已取消';
    cleanupSession(f);
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const ok = await launchIncognitoSession(f, {
      target,
      proxy,
      profilePrefix: 'claude-free-login-',
      closeHint: '浏览器窗口已被关闭，未完成登录',
    });
    if (f.state === 'cancelled') {
      return { ok: false, state: 'cancelled', message: '已取消' };
    }
    if (!ok) {
      return { ok: false, state: f.state || 'error', message: f.message || '浏览器启动失败' };
    }

    focusBrowserWindow(f.proc.pid);
    f.state = 'waiting';
    f.message = '请在弹出的浏览器窗口中登录 Claude，登录成功后将自动捕获凭据';

    let consecutiveFails = 0;
    while (Date.now() < f.expiresAt && f.state !== 'cancelled' && f.state !== 'closed') {
      if (f.proc && (f.proc.exitCode !== null || f.proc.killed)) {
        if (LIVE_STATES.has(f.state)) {
          f.state = 'closed';
          f.message = '浏览器窗口已被关闭，未完成登录';
        }
        break;
      }

      let cookies = [];
      try {
        cookies = claudeCookies(await readCookies(f, targetOrigin), targetOrigin);
        consecutiveFails = 0;
      } catch (e) {
        if (++consecutiveFails >= 4) {
          f.state = 'closed';
          f.message = `浏览器连接已断开（${e.message}）`;
          break;
        }
        cookies = [];
      }

      const skCookie = cookies.find(c => c.name === 'sessionKey' && c.value);
      if (skCookie) {
        const hasCf = cookies.some(c => c.name === 'cf_clearance' && c.value);
        const cookie = cookies.map(c => `${c.name}=${c.value}`).join('; ');
        const ua = f.ua || DEFAULT_UA;
        let info = null;
        if (hasCf) {
          f.state = 'capturing';
          info = await validateLogin({ cookie, ua, base: cleanBase, proxy });
        } else {
          try {
            info = await validateLogin({ cookie, ua, base: cleanBase, proxy });
          } catch {
            info = null;
          }
        }
        if (info) {
          f.state = 'done';
          return {
            ok: true,
            cookie,
            sessionKey: skCookie.value,
            ua,
            org: info.org,
            name: info.name,
            plan: info.plan,
            email: info.email || '',
          };
        }
      }
      await sleep(1500);
    }

    if (f.state === 'cancelled') {
      return { ok: false, state: 'cancelled', message: '已取消' };
    }
    if (f.state === 'closed') {
      return { ok: false, state: 'closed', message: f.message || '浏览器窗口已被关闭，未完成登录' };
    }
    if (LIVE_STATES.has(f.state)) {
      f.state = 'timeout';
      f.message = '登录超时（未在限定时间内完成登录）';
    }
    return { ok: false, state: f.state || 'timeout', message: f.message || '登录超时' };
  } catch (e) {
    if (f.state === 'cancelled') return { ok: false, state: 'cancelled', message: '已取消' };
    if (f.state === 'closed') return { ok: false, state: 'closed', message: f.message || '浏览器窗口已被关闭' };
    return { ok: false, state: 'error', message: e.message || String(e) };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    cleanupSession(f);
  }
}

/**
 * 一键打开并登录 Claude 官方网页端
 */
export async function openClaudeWebBrowser({
  sessionKey,
  org = '',
  cookie = '',
  ua = '',
  proxy = 'auto',
  targetUrl = 'https://claude.ai/new',
} = {}) {
  void ua;
  const sk = extractSessionKey(sessionKey);
  if (!sk || !sk.startsWith('sk-ant-')) {
    throw new Error('无效的 sessionKey');
  }
  const targetOrigin = originOfBase(targetUrl);
  const exe = findBrowser({ preferDefault: true });
  const port = await freePort();
  const profile = path.join(os.tmpdir(), `claude-web-user-${Buffer.from(sk).toString('hex').slice(-8)}`);
  fs.mkdirSync(profile, { recursive: true });

  if (process.platform === 'win32') {
    try {
      for (const file of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        const p = path.join(profile, file);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    } catch {}
  }

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msStartupBoost,Translate,OptimizationHints',
    '--disable-background-mode',
    '--disable-backgrounding-occluded-windows',
    ...browserProxyArgs(targetUrl, proxy),
    '--new-window',
    'about:blank',
  ];

  const proc = spawn(exe, args, {
    stdio: 'ignore',
    windowsHide: false,
    env: process.env,
    detached: true,
  });
  proc.unref();
  const browserPid = proc.pid;

  const ver = await waitCdp(port, 25);
  if (!ver?.webSocketDebuggerUrl) {
    throw new Error('浏览器已启动，但调试端口连接超时');
  }

  let pageCdp = null;
  for (let i = 0; i < 15; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, {
        proxy: 'direct',
        timeoutMs: 2000,
      })).json();
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) {
        pageCdp = await CDP.connect(page.webSocketDebuggerUrl);
        break;
      }
    } catch {}
    await sleep(400);
  }

  if (!pageCdp) throw new Error('无法连接浏览器页面调试通道');

  try {
    await pageCdp.call('Page.enable');
    await pageCdp.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}`,
    }).catch(() => {});

    await pageCdp.call(
      'Network.setCookie',
      buildCookieParams('sessionKey', sk, targetOrigin, { httpOnly: true, sameSite: 'Lax' }),
    );

    if (cookie) {
      const cfMatch = /(?:^|;\s*)cf_clearance=([^;]+)/.exec(cookie);
      if (cfMatch) {
        await pageCdp.call(
          'Network.setCookie',
          buildCookieParams('cf_clearance', cfMatch[1], targetOrigin, { httpOnly: true, sameSite: 'None' }),
        ).catch(() => {});
      }
    }

    if (org) {
      await pageCdp.call(
        'Network.setCookie',
        buildCookieParams('lastActiveOrg', org, targetOrigin, { httpOnly: false, sameSite: 'Lax' }),
      ).catch(() => {});
    }

    await pageCdp.call('Page.navigate', { url: targetUrl }).catch(() => {});

    activateBrowserWindow(browserPid);
    focusBrowserWindow(browserPid);
  } catch (err) {
    console.warn(`[open-web] 设置 cookie 或导航异常: ${err.message}`);
  } finally {
    if (pageCdp) {
      try { pageCdp.close(); } catch {}
    }
  }

  return { ok: true, browser: path.basename(exe), pid: browserPid };
}
