#!/usr/bin/env node
/**
 * start.mjs —— 一键启动器的实现。start.cmd 只负责两件事：切到 UTF-8 代码页、确认
 * Node 存在，然后把参数转交给这里。
 *
 * 为什么不写在 .cmd 里：cmd.exe 用「控制台代码页」解码脚本文件，UTF-8 的中文注释
 * 会被按 GBK 解释，字节错位后连换行都会被吃掉，整段文字变成「不是内部或外部命令」。
 * 放在 Node 里就没这个问题，中文提示可以正常输出。
 *
 * 用法：
 *   start.cmd            本机模式（只监听 127.0.0.1）
 *   start.cmd lan        局域网模式（其他设备可访问，带强 key）
 *   start.cmd stop       停止当前端口上的本项目网关服务
 *   start.cmd restart    重启当前端口上的本项目网关服务
 *   start.cmd pack       打包迁移到另一台电脑
 */
import net from 'node:net';
import { supervise } from './src/serve.mjs';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dataFile } from './src/paths.mjs';
import { packRelease } from './src/release-files.mjs';
import { createConfigStore } from './src/config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VALID_MODES = new Set(['', 'lan', 'pack', 'stop', 'restart']);

const defaultOut = (s = '') => process.stdout.write(s + '\n');
const defaultErr = (s = '') => process.stderr.write(s + '\n');

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePathForMatch(p, platform = process.platform) {
  const resolved = path.resolve(String(p || '')).replace(/\\/g, '/');
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeCmdForMatch(cmd, platform = process.platform) {
  const normalized = String(cmd || '').replace(/\\/g, '/');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isNodeProcess(proc) {
  if (!proc) return false;
  const name = String(proc.name || '').trim();
  if (/^node(?:\.exe)?$/i.test(name)) return true;
  const cmd = String(proc.commandLine || '');
  return /(?:^|[/\\\s"'])node(?:\.exe)?(?:$|[\s"'])/i.test(cmd);
}

function cmdContainsExactPath(cmd, targetPath, platform = process.platform) {
  const normCmd = normalizeCmdForMatch(cmd, platform);
  const normTarget = normalizePathForMatch(targetPath, platform);
  if (!normCmd || !normTarget) return false;
  const re = new RegExp(`(?:^|[\\s"'=])${escapeRegExp(normTarget)}(?:$|[\\s"'])`);
  return re.test(normCmd);
}

function cmdContainsUpdatesEntry(cmd, baseDir, platform = process.platform) {
  const normCmd = normalizeCmdForMatch(cmd, platform);
  const normBase = normalizePathForMatch(baseDir, platform).replace(/\/+$/, '');
  if (!normCmd || !normBase) return false;
  const re = new RegExp(`(?:^|[\\s"'=])${escapeRegExp(normBase)}/\\.gateway-updates/(?:[^/\\s"']+/)*src/openai-proxy\\.mjs(?:$|[\\s"'])`);
  return re.test(normCmd);
}

function canConnect(port, host) {
  return new Promise(resolve => {
    const s = net.connect({ port, host });
    const done = v => { try { s.destroy(); } catch {} resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1200, () => done(false));
  });
}

/** 端口上有没有人在监听 */
export async function portInUse(port, host = '127.0.0.1') {
  if (await canConnect(port, '127.0.0.1')) return true;
  if (host === '::' || host === '::1') {
    return canConnect(port, '::1');
  }
  return false;
}

/** 读取数据目录或安装目录遗留的 proxy.pid */
export function readManagedPidFile({ dataDir = '', root = HERE } = {}) {
  const candidates = [];
  if (dataDir) candidates.push(path.join(path.resolve(dataDir), 'proxy.pid'));
  const rootPid = path.join(path.resolve(root), 'proxy.pid');
  if (!candidates.includes(rootPid)) candidates.push(rootPid);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (/^[1-9]\d*$/.test(raw)) return { pid: Number(raw), file };
    } catch { /* ignore unreadable pidfile */ }
  }
  return null;
}

function removeMatchingPidFiles(pids, { dataDir = '', root = HERE } = {}) {
  const targets = new Set(pids.filter(p => Number.isInteger(p) && p > 0));
  if (!targets.size) return;
  for (const dir of new Set([dataDir, root].filter(Boolean))) {
    const file = path.join(path.resolve(dir), 'proxy.pid');
    try {
      if (!fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (/^\d+$/.test(raw) && targets.has(Number(raw))) {
        fs.rmSync(file, { force: true });
      }
    } catch { /* ignore */ }
  }
}

/**
 * 判断监听进程是否属于本项目网关（支持直接运行、.gateway-updates 热更新槽位、serve.mjs 父进程、proxy.pid）
 */
export function classifyGatewayProcess(proc, options = {}) {
  if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0) return null;
  const root = options.root || HERE;
  const dataDir = options.dataDir || process.env.DATA_DIR || root;
  const platform = options.platform || process.platform;
  const pidFilePid = options.pidFilePid ?? readManagedPidFile({ dataDir, root })?.pid ?? null;

  const isCurrentEntry = cmdContainsExactPath(proc.commandLine, path.join(root, 'src', 'openai-proxy.mjs'), platform);
  const isStagedEntry = cmdContainsUpdatesEntry(proc.commandLine, root, platform) ||
    (normalizePathForMatch(dataDir, platform) !== normalizePathForMatch(root, platform) &&
      cmdContainsUpdatesEntry(proc.commandLine, dataDir, platform));
  const isProjectServe = cmdContainsExactPath(proc.commandLine, path.join(root, 'src', 'serve.mjs'), platform);

  const parent = proc.parent && Number.isInteger(proc.parent.pid) && proc.parent.pid > 0 ? proc.parent : null;
  const procIsDirectProject = Boolean(isCurrentEntry || isStagedEntry || isProjectServe);
  const parentCmdNorm = parent ? normalizeCmdForMatch(parent.commandLine, platform) : '';
  const parentIsProjectSupervisor = Boolean(
    parent && isNodeProcess(parent) && (
      cmdContainsExactPath(parent.commandLine, path.join(root, 'src', 'serve.mjs'), platform) ||
      cmdContainsExactPath(parent.commandLine, path.join(root, 'start.mjs'), platform) ||
      (procIsDirectProject && /(?:^|[\s"'=/\\])(?:src\/serve|start)\.mjs(?:$|[\s"'])/i.test(parentCmdNorm))
    )
  );
  const parentIsAnyServe = Boolean(
    parent && isNodeProcess(parent) && /(?:^|[\s"'=/\\])(?:src\/serve|start)\.mjs(?:$|[\s"'])/i.test(parentCmdNorm)
  );

  const matchesPidFile = Number.isInteger(pidFilePid) && pidFilePid > 0 &&
    (proc.pid === pidFilePid || proc.parentPid === pidFilePid) &&
    (isNodeProcess(proc) || (parent && isNodeProcess(parent)));

  const isProjectProcess = Boolean(procIsDirectProject || parentIsProjectSupervisor || matchesPidFile);
  // Cage（Claude Cage / Lima）会把虚拟机内的 8787 转发到 Windows 回环。
  // 宿主机上的监听者是 cage.exe hostagent，真正的反代进程在 VM 里。
  // 绝不能 taskkill 这个 cage.exe，否则整个 Cage 环境/端口转发都会断掉。
  const isCageForwarder = /^cage(?:\.exe)?$/i.test(String(proc.name || '').trim()) &&
    /\bhostagent\b/i.test(String(proc.commandLine || ''));
  const looksLikeOtherGateway = !isProjectProcess && !isCageForwarder && isNodeProcess(proc) && (
    /(?:^|[/\s"'=])src\/(?:openai-proxy|serve)\.mjs(?:$|[\s"'])/i.test(normalizeCmdForMatch(proc.commandLine, platform)) ||
    parentIsAnyServe
  );

  const rawSupervisorPid = (parentIsProjectSupervisor || parentIsAnyServe || (matchesPidFile && proc.parentPid === pidFilePid))
    ? (parent?.pid || (proc.parentPid > 0 ? proc.parentPid : null))
    : null;
  const supervisorPid = rawSupervisorPid && rawSupervisorPid !== process.pid ? rawSupervisorPid : null;

  const kind = isCageForwarder ? 'cage-forwarder'
    : isStagedEntry ? 'staged-gateway'
    : isProjectProcess ? 'project-gateway'
    : looksLikeOtherGateway ? 'other-gateway'
    : 'other-service';

  return {
    pid: proc.pid,
    parentPid: proc.parentPid || 0,
    name: proc.name || '',
    commandLine: proc.commandLine || '',
    parent,
    isProjectProcess,
    isCageForwarder,
    looksLikeOtherGateway,
    supervisorPid,
    kind,
  };
}

/** 从 cage.exe 命令行里取出可执行文件完整路径 */
function cageExeFromInfo(info) {
  const cmd = String(info?.commandLine || '');
  const quoted = /^"([^"]+cage\.exe)"/i.exec(cmd);
  if (quoted) return quoted[1];
  const bare = /^\s*(\S+cage\.exe)/i.exec(cmd);
  if (bare) return bare[1];
  return 'cage.exe';
}

/**
 * 在 Cage 虚拟机里查找运行本项目 openai-proxy.mjs 的 node 进程。
 * 通过 `cage run ps -eo pid=,args=` 在 VM 内枚举并在 Node 侧严格筛选，
 * 不把执行探测命令的 shell 自身算进去。
 * @returns {{available:boolean, pids:number[], cageExe:string, error?:string}}
 */
export function probeCageGuestGateway(info, deps = {}) {
  const cageExe = cageExeFromInfo(info);
  const spawnSyncFn = deps.spawnSyncFn || spawnSync;
  let r;
  try {
    r = spawnSyncFn(cageExe, ['run', 'ps', '-eo', 'pid=,args='], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
      cwd: fs.existsSync(path.join(os.homedir(), '.claude-cage-downloads'))
        ? path.join(os.homedir(), '.claude-cage-downloads') : HERE,
    });
  } catch (e) {
    return { available: false, pids: [], cageExe, error: e.message };
  }
  if (r.error || r.status !== 0) {
    return { available: false, pids: [], cageExe, error: String(r.error?.message || r.stderr || '').slice(0, 300) };
  }
  const pids = [];
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const cmd = m[2];
    if (!Number.isInteger(pid) || pid <= 0) continue;
    // 只认真正的 node 进程，且 argv 中有以 openai-proxy.mjs 结尾的脚本路径；
    // 排除 shell -c / grep / ps 等仅命令行文本里包含该名字的进程。
    if (!/(?:^|[/\s"'])node(?:\.exe)?(?:\s|$)/i.test(cmd)) continue;
    if (!/(?:^|[\s"'])\S*openai-proxy\.mjs(?:[\s"']|$)/i.test(cmd)) continue;
    if (/\b(?:sh|bash)\s+(?:-c|-lc)\b/.test(cmd)) continue;
    pids.push(pid);
  }
  return { available: true, pids: [...new Set(pids)], cageExe };
}

/**
 * 停止 Cage VM 内的反代进程并等待宿主机端口转发消失。
 * 只对 VM 内 PID 执行 kill，绝不结束宿主机 cage.exe。
 */
async function stopCageGuestGateway(info, options = {}, deps = {}) {
  const { port, waitMs = 8000, forceWaitMs = 3000 } = options;
  const spawnSyncFn = deps.spawnSyncFn || spawnSync;
  const portInUseFn = deps.portInUseFn || portInUse;
  const delayFn = deps.delayFn || delay;
  const probe = deps.probeCageGuest || (() => probeCageGuestGateway(info, deps));
  const found = await probe();
  if (!found.available) {
    throw new Error(`无法通过 Cage 停止虚拟机内反代：${found.error || 'cage run 不可用'}。请在 Cage 的反代窗口按 Ctrl+C，或改用其他端口。`);
  }
  if (!found.pids.length) {
    // 转发器还在但 VM 内已找不到反代：可能是其他服务占用，不能乱杀
    if (await portInUseFn(port)) {
      throw new Error('Cage 在转发端口，但虚拟机内未找到 openai-proxy.mjs；为避免误停其他服务，请手动核对。');
    }
    return { ok: true, forced: false, alreadyStopped: true };
  }
  for (const pid of found.pids) {
    try { spawnSyncFn(found.cageExe, ['run', 'kill', String(pid)], { encoding: 'utf8', windowsHide: true, timeout: 10000 }); } catch { /* ignore */ }
  }
  const deadline = Date.now() + waitMs;
  while (await portInUseFn(port)) {
    if (Date.now() >= deadline) break;
    await delayFn(250);
  }
  let forced = false;
  if (await portInUseFn(port)) {
    forced = true;
    for (const pid of found.pids) {
      try { spawnSyncFn(found.cageExe, ['run', 'kill', '-9', String(pid)], { encoding: 'utf8', windowsHide: true, timeout: 10000 }); } catch { /* ignore */ }
    }
    const forceDeadline = Date.now() + forceWaitMs;
    while (await portInUseFn(port)) {
      if (Date.now() >= forceDeadline) break;
      await delayFn(200);
    }
  }
  if (await portInUseFn(port)) {
    throw new Error('已停止 Cage 内反代，但宿主机端口仍被转发占用。请在 Cage 中关闭该端口转发，或换一个端口启动（PORT=...）。');
  }
  return { ok: true, forced };
}

function readUnixProcess(pid, spawnSyncFn = spawnSync) {
  const argsRes = spawnSyncFn('ps', ['-ww', '-p', String(pid), '-o', 'ppid=,args='], { encoding: 'utf8', timeout: 2500 });
  if (argsRes.status !== 0 || !argsRes.stdout) return null;
  const m = /^\s*(\d+)\s+(.*)$/.exec(argsRes.stdout.trimEnd());
  if (!m) return null;
  const parentPid = Number(m[1]);
  const commandLine = m[2].trim();
  const commRes = spawnSyncFn('ps', ['-ww', '-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 2500 });
  const rawName = commRes.status === 0 ? (commRes.stdout || '').trim() : '';
  const name = rawName ? path.basename(rawName) : path.basename((commandLine.split(/\s+/)[0] || '').replace(/^["']|["']$/g, ''));
  return { pid: Number(pid), parentPid, name, commandLine };
}

function probeWin32ViaNetstat(port, spawnSyncFn = spawnSync) {
  const ns = spawnSyncFn('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
  if (ns.status !== 0 || !ns.stdout) return [];
  const pids = new Set();
  const portRe = new RegExp(`:${port}\\s`);
  for (const line of ns.stdout.split(/\r?\n/)) {
    if (!/\bLISTENING\b/i.test(line) || !portRe.test(line)) continue;
    const cols = line.trim().split(/\s+/);
    const localAddr = cols[1] || '';
    const state = cols[3] || '';
    const pid = Number(cols[4]);
    if (!/^LISTENING$/i.test(state) || !localAddr.endsWith(`:${port}`) || !Number.isInteger(pid) || pid <= 0) continue;
    pids.add(pid);
  }
  const out = [];
  for (const pid of pids) {
    let name = '';
    const tl = spawnSyncFn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    if (tl.status === 0 && tl.stdout) {
      const m = /^"([^"]+)"/.exec(tl.stdout.trim());
      if (m && !/INFO:/i.test(m[1])) name = m[1];
    }
    out.push({ pid, parentPid: 0, name, commandLine: '', parent: null });
  }
  return out;
}

/**
 * 跨平台探测指定端口的监听进程及一层父进程信息
 * @returns {Array<{pid:number,parentPid:number,name:string,commandLine:string,parent:object|null}>}
 */
export function probePortListeners(port, deps = {}) {
  const platform = deps.platform || process.platform;
  const spawnSyncFn = deps.spawnSyncFn || spawnSync;
  if (platform === 'win32') {
    const probe = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "$ErrorActionPreference = 'Stop'",
      '$ids = @(Get-NetTCPConnection -State Listen -LocalPort ([int]$env:GATEWAY_PROBE_PORT) -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 0 })',
      'if ($ids.Count -eq 0) { exit 0 }',
      '$items = foreach ($id in $ids) {',
      "  $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id) -ErrorAction SilentlyContinue",
      '  if (-not $p) {',
      '    $gp = Get-Process -Id $id -ErrorAction SilentlyContinue',
      '    $gName = if ($gp) { "$($gp.ProcessName).exe" } else { "" }',
      '    [pscustomobject]@{ pid = [int]$id; parentPid = 0; name = $gName; commandLine = ""; parent = $null }',
      '    continue',
      '  }',
      '  $pp = $null',
      '  if ($p.ParentProcessId -gt 0) {',
      "    $pp = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $p.ParentProcessId) -ErrorAction SilentlyContinue",
      '  }',
      '  [pscustomobject]@{',
      '    pid = [int]$p.ProcessId',
      '    parentPid = [int]$p.ParentProcessId',
      '    name = [string]$p.Name',
      '    commandLine = [string]$p.CommandLine',
      '    parent = if ($pp) {',
      '      [pscustomobject]@{',
      '        pid = [int]$pp.ProcessId',
      '        parentPid = [int]$pp.ParentProcessId',
      '        name = [string]$pp.Name',
      '        commandLine = [string]$pp.CommandLine',
      '      }',
      '    } else { $null }',
      '  }',
      '}',
      'if ($items) { @($items) | ConvertTo-Json -Compress -Depth 4 }',
    ].join('\n');
    const encoded = Buffer.from(probe, 'utf16le').toString('base64');
    const r = spawnSyncFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      env: { ...process.env, GATEWAY_PROBE_PORT: String(port) },
    });
    if (r.status === 0 && r.stdout?.trim()) {
      try {
        const parsed = JSON.parse(r.stdout.trim());
        const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
        if (list.length) return list;
      } catch { /* fallback to netstat */ }
    }
    return probeWin32ViaNetstat(port, spawnSyncFn);
  }

  const r = spawnSyncFn('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 2500 });
  if (r.status !== 0 || !r.stdout) return [];
  const pids = [...new Set(r.stdout.split(/\s+/).filter(s => /^\d+$/.test(s)).map(Number).filter(n => n > 0))];
  const out = [];
  for (const pid of pids) {
    const proc = readUnixProcess(pid, spawnSyncFn);
    if (!proc) continue;
    const parent = proc.parentPid > 1 ? readUnixProcess(proc.parentPid, spawnSyncFn) : null;
    out.push({ ...proc, parent });
  }
  return out;
}

/** 探测并返回端口上最具关联性的监听进程分类详情 */
export function inspectPortListener(port, options = {}, deps = {}) {
  const rawList = probePortListeners(port, deps);
  if (!rawList.length) return null;
  const classified = rawList.map(p => classifyGatewayProcess(p, { ...options, platform: deps.platform || process.platform })).filter(Boolean);
  return classified.find(c => c.isProjectProcess) || classified.find(c => c.looksLikeOtherGateway) || classified[0] || null;
}

/** 兼容辅助：仅当端口上明确运行着本项目网关进程时返回其 PID */
export function localGatewayPid(port, options = {}, deps = {}) {
  const info = inspectPortListener(port, options, deps);
  return info?.isProjectProcess ? info.pid : null;
}

/** 运行 doctor.mjs 并解析端口状态与 HTTP 状态码 */
export function runDoctor(port, root = HERE, spawnSyncFn = spawnSync) {
  const r = spawnSyncFn(process.execPath, [path.join(root, 'src', 'doctor.mjs'), String(port)], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  const output = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
  const httpMatch = /answered HTTP (\d+)/i.exec(output);
  const httpStatus = httpMatch ? Number(httpMatch[1]) : (r.status === 0 ? 200 : null);
  return {
    ok: r.status === 0,
    exitCode: r.status ?? 1,
    httpStatus,
    output,
  };
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/**
 * 停止网关进程（若存在 serve.mjs / start.mjs 父进程，必须先停止父进程，防止崩溃自愈拉起新 worker）。
 * 最多等待 5s 释放端口并确认父子进程都退出；若超时且 force=true，则强杀进程树并验证端口释放。
 */
export async function stopGatewayProcess(info, options = {}, deps = {}) {
  const {
    port,
    root = HERE,
    dataDir = process.env.DATA_DIR || HERE,
    waitMs = 5000,
    forceWaitMs = 2000,
    force = true,
  } = options;
  const killFn = deps.kill || process.kill;
  const spawnSyncFn = deps.spawnSyncFn || spawnSync;
  const portInUseFn = deps.portInUseFn || portInUse;
  const delayFn = deps.delayFn || delay;
  const isPidAliveFn = deps.isPidAlive || (deps.kill ? () => false : defaultIsPidAlive);
  const platform = deps.platform || process.platform;

  const workerPid = Number.isInteger(info?.pid) && info.pid > 0 ? info.pid : null;
  const supervisorPid = Number.isInteger(info?.supervisorPid) && info.supervisorPid > 0 && info.supervisorPid !== workerPid
    ? info.supervisorPid
    : null;

  if (!workerPid && !supervisorPid) {
    if (!(await portInUseFn(port))) return { ok: true, forced: false, alreadyFree: true };
    throw new Error(`无法获取端口 ${port} 占用进程的 PID，请手动停止原服务`);
  }

  const anyStillRunning = async () => (
    (await portInUseFn(port)) ||
    isPidAliveFn(supervisorPid) ||
    isPidAliveFn(workerPid)
  );

  // 先通知/停止父守护进程（start.mjs / serve.mjs），防止其触发崩溃自动重启；再停监听子进程
  if (supervisorPid) {
    try { killFn(supervisorPid, 'SIGTERM'); } catch { /* ESRCH / already exited */ }
    await delayFn(platform === 'win32' ? 80 : 120);
  }
  if (workerPid) {
    try { killFn(workerPid, 'SIGTERM'); } catch { /* ESRCH / already exited */ }
  }

  const graceDeadline = Date.now() + waitMs;
  while (await anyStillRunning()) {
    if (Date.now() >= graceDeadline) break;
    await delayFn(200);
  }

  if (!(await anyStillRunning())) {
    await delayFn(100);
    if (!(await portInUseFn(port))) {
      removeMatchingPidFiles([supervisorPid, workerPid], { dataDir, root });
      return { ok: true, forced: false };
    }
  }

  if (!force) {
    throw new Error(`端口 ${port} 在 ${waitMs}ms 内尚未释放，请检查原启动窗口`);
  }

  // 旧版网关可能存在吞 SIGTERM 的 bug 或父进程未及时退出，显式重启/停止时强杀进程树兜底
  if (platform === 'win32') {
    if (supervisorPid) {
      spawnSyncFn('taskkill', ['/PID', String(supervisorPid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    }
    if (workerPid) {
      spawnSyncFn('taskkill', ['/PID', String(workerPid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    }
  } else {
    if (supervisorPid) {
      try { killFn(supervisorPid, 'SIGKILL'); } catch { /* ignore */ }
    }
    if (workerPid) {
      try { killFn(workerPid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }

  const forceDeadline = Date.now() + forceWaitMs;
  while (await anyStillRunning()) {
    if (Date.now() >= forceDeadline) break;
    await delayFn(150);
  }

  if (await portInUseFn(port)) {
    throw new Error(`端口 ${port} 强制终止进程后仍未释放，请手动检查原启动窗口或系统进程`);
  }

  removeMatchingPidFiles([supervisorPid, workerPid], { dataDir, root });
  return { ok: true, forced: true };
}

function describePortConflict(port, doctor, info, out = defaultOut) {
  const statusLabel = doctor.ok
    ? `就绪 (HTTP 200)`
    : doctor.httpStatus
      ? `异常响应 HTTP ${doctor.httpStatus}（旧版本网关或未授权/其他服务）`
      : `健康检查未通过（${doctor.output || '连接无响应'}）`;
  out('');
  out(`   端口 ${port} 已被占用`);
  out(`   端口状态 : ${statusLabel}`);
  if (info) {
    out(`   监听进程 : PID ${info.pid} (${info.name || 'unknown'})`);
    if (info.supervisorPid) {
      out(`   守护进程 : PID ${info.supervisorPid} (${info.parent?.name || 'serve.mjs'})`);
    }
    const ownerLabel = info.isProjectProcess
      ? (doctor.ok ? '已识别为本项目网关' : '已识别为本项目网关（旧版本或未就绪实例）')
      : info.isCageForwarder
        ? 'Cage 虚拟机端口转发（真正的反代在 VM 内；重启只会停 VM 内反代，不会结束 cage.exe）'
        : info.looksLikeOtherGateway
          ? '未识别为当前目录文件（疑似其他目录旧版网关，操作前需二次确认）'
          : '未识别为本项目文件（其他服务，操作前需二次确认）';
    out(`   归属识别 : ${ownerLabel}`);
  } else {
    out('   监听进程 : 未探测到具体进程详情（操作前需二次确认）');
  }
}

async function confirmUnknownProcess(promptFn, actionLabel, out) {
  const ans = (await promptFn(`   警告：该进程未被自动识别为本项目文件，确认${actionLabel}请输入 yes：`)).trim().toLowerCase();
  if (ans !== 'yes') {
    out('   已取消。');
    return false;
  }
  return true;
}

async function findFreePort(startPort, host = '127.0.0.1', portInUseFn = portInUse) {
  for (let p = startPort + 1; p <= Math.min(65535, startPort + 50); p++) {
    if (!(await portInUseFn(p, host))) return p;
  }
  return null;
}

/**
 * 处理端口已被占用时的 stop / restart / 启动交互分支
 * @returns {Promise<{action:'start'|'exit', exitCode?:number, port?:number}>}
 */
export async function handleOccupiedPort({
  mode,
  port,
  root = HERE,
  dataDir = process.env.DATA_DIR || HERE,
  isTTY = Boolean(process.stdin.isTTY),
  promptFn = null,
  out = defaultOut,
  errOut = defaultErr,
  deps = {},
}) {
  const spawnSyncFn = deps.spawnSyncFn || spawnSync;
  const info = deps.info !== undefined ? deps.info : inspectPortListener(port, { root, dataDir }, deps);

  const ask = async (question) => {
    if (promptFn) return promptFn(question);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return await rl.question(question); }
    finally { rl.close(); }
  };

  // Cage 转发器：只停 VM 内反代；普通进程：按项目进程方式停止
  const stopExisting = () => info?.isCageForwarder
    ? stopCageGuestGateway(info, { port, root, dataDir, force: true }, deps)
    : stopGatewayProcess(info, { port, root, dataDir, force: true }, deps);

  if (mode === 'stop') {
    const doctor = deps.doctor || runDoctor(port, root, spawnSyncFn);
    describePortConflict(port, doctor, info, out);
    if (!info?.isProjectProcess && !info?.isCageForwarder) {
      if (!isTTY) {
        errOut(`   端口 ${port} 占用进程未被识别为本项目网关，非交互模式下拒绝停止。`);
        return { action: 'exit', exitCode: 1 };
      }
      if (!(await confirmUnknownProcess(ask, '停止该进程', out))) {
        return { action: 'exit', exitCode: 1 };
      }
    }
    await stopExisting();
    out(`   已停止服务并释放端口 ${port}。`);
    return { action: 'exit', exitCode: 0 };
  }

  const doctor = deps.doctor || runDoctor(port, root, spawnSyncFn);
  describePortConflict(port, doctor, info, out);

  if (mode === 'restart') {
    if (!info?.isProjectProcess && !info?.isCageForwarder) {
      if (!isTTY) {
        errOut(`   端口 ${port} 占用进程未被识别为本项目网关，非交互模式下拒绝自动重启。`);
        return { action: 'exit', exitCode: 1 };
      }
      if (!(await confirmUnknownProcess(ask, '停止该进程并用当前版本启动', out))) {
        return { action: 'exit', exitCode: 1 };
      }
    }
    out(info?.isCageForwarder ? '   正在停止 Cage 虚拟机内的旧反代（保留 Cage 本身）...' : '   正在停止现有服务并准备重启...');
    await stopExisting();
    return { action: 'start' };
  }

  if (!isTTY) {
    if (doctor.ok) {
      out('   已有就绪网关在运行，保持现有服务。');
      return { action: 'exit', exitCode: 0 };
    }
    out('   该端口被其他服务或旧版本占用；现有进程继续运行。请核对端口或执行 restart / 交互式处理。');
    return { action: 'exit', exitCode: 1 };
  }

  const portInUseFn = deps.portInUseFn || portInUse;

  out('');
  out('   [1] 使用当前服务（保持现有进程运行并退出）');
  out('   [2] 重启服务（停止现有服务并用当前版本启动）');
  out('   [3] 停止服务（仅停止现有服务并释放端口）');
  out('   [4] 取消');
  if (!doctor.ok) {
    out(`   [5] 改用其他空闲端口启动本项目（不影响当前 ${port} 端口服务）`);
  }
  const def = doctor.ok ? '1' : '4';
  const maxChoice = !doctor.ok ? '5' : '4';
  const rawChoice = (await ask(`   请选择 [1-${maxChoice}]（默认 ${def}）：`)).trim();
  const choice = rawChoice || def;

  if (choice === '1') {
    out('   保持现有服务运行。');
    return { action: 'exit', exitCode: 0 };
  }
  if (choice === '2') {
    if (!info?.isProjectProcess && !info?.isCageForwarder && !(await confirmUnknownProcess(ask, '停止并重启', out))) {
      return { action: 'exit', exitCode: 1 };
    }
    out(info?.isCageForwarder ? '   正在停止 Cage 虚拟机内的旧反代（保留 Cage 本身）...' : '   正在停止现有服务并准备重启...');
    await stopExisting();
    return { action: 'start' };
  }
  if (choice === '3') {
    if (!info?.isProjectProcess && !info?.isCageForwarder && !(await confirmUnknownProcess(ask, '停止', out))) {
      return { action: 'exit', exitCode: 1 };
    }
    out('   正在停止现有服务...');
    await stopExisting();
    out(`   已停止服务并释放端口 ${port}。`);
    return { action: 'exit', exitCode: 0 };
  }
  if (choice === '5' && !doctor.ok) {
    const altPort = deps.altPort ?? await findFreePort(port, '127.0.0.1', portInUseFn);
    if (!altPort) {
      errOut(`   未能找到可用的备用端口（已检查 ${port + 1}..${Math.min(65535, port + 50)}）。`);
      return { action: 'exit', exitCode: 1 };
    }
    out(`   将改用空闲端口 ${altPort} 启动本项目（原 ${port} 端口服务保持不动）。`);
    return { action: 'start', port: altPort };
  }

  out('   已取消。');
  return { action: 'exit', exitCode: 1 };
}

export async function main(argv = process.argv, deps = {}) {
  const out = deps.out || defaultOut;
  const errOut = deps.errOut || defaultErr;
  const bar = () => out('  ' + '='.repeat(58));
  const mode = (argv[2] || '').toLowerCase();
  if (!VALID_MODES.has(mode)) {
    errOut(`未知模式: ${mode}（可用：lan / pack / stop / restart）`);
    process.exitCode = 1;
    return;
  }

  if (mode === 'pack') {
    out('已校验发布包：' + packRelease(HERE, argv[3]));
    return;
  }

  const CONFIG_FILE = dataFile('config.json', process.env.CONFIG_FILE);
  const CFG = createConfigStore(CONFIG_FILE);
  CFG.load();
  const SRV = CFG.serverConfig();
  const PORT = +(process.env.PORT || SRV.port || 8787);
  const dataDir = process.env.DATA_DIR || HERE;
  const isLan = mode === 'lan' || (mode === 'restart' && (argv[3] || '').toLowerCase() === 'lan');
  const host = process.env.HOST || (isLan ? '0.0.0.0' : (SRV.host || '127.0.0.1'));

  const env = {
    PORT: String(process.env.PORT || PORT),
    HOST: host,
    CONFIG_FILE,
    CACHE_MODE: process.env.CACHE_MODE || 'stats',
    ACCOUNT_QUEUE_BUDGET_MS: process.env.ACCOUNT_QUEUE_BUDGET_MS || '30000',
    // 全局上游请求节奏整形（默认 2 次/秒）：摊平 CLI 智能体的脉冲并发，减少边缘频控 429。
    // 设 0 或更小可关闭；只约束请求发起节奏，不影响在途流式生成。
    UPSTREAM_MAX_RPS: process.env.UPSTREAM_MAX_RPS ?? '2',
  };
  // 只有用户自己显式设了环境变量才透传，否则 auth 完全由 config.json 的 keys 决定
  if (process.env.LOCAL_API_KEY) env.LOCAL_API_KEY = process.env.LOCAL_API_KEY;

  let activePort = PORT;
  const portInUseFn = deps.portInUseFn || portInUse;
  if (await portInUseFn(PORT, host)) {
    const decision = await handleOccupiedPort({
      mode,
      port: PORT,
      root: HERE,
      dataDir,
      isTTY: deps.isTTY ?? Boolean(process.stdin.isTTY),
      promptFn: deps.promptFn,
      out,
      errOut,
      deps,
    });
    if (decision.action === 'exit') {
      process.exitCode = decision.exitCode ?? 0;
      return;
    }
    if (decision.port) {
      activePort = decision.port;
      env.PORT = String(decision.port);
    }
  } else if (mode === 'stop') {
    const pidInfo = readManagedPidFile({ dataDir, root: HERE });
    if (pidInfo) removeMatchingPidFiles([pidInfo.pid], { dataDir, root: HERE });
    out(`   端口 ${PORT} 当前未运行网关服务。`);
    return;
  }

  // ---------------------------------------------------------- 启动
  out('');
  bar();
  out(`   模式   : ${isLan || (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') ? '局域网（其他设备可访问）' : '本机'}`);
  out(`   地址   : http://${host === '0.0.0.0' ? '<本机局域网IP>' : host}:${activePort}     (WebUI 与 API 同端口)`);
  out(`   配置   : ${path.basename(CONFIG_FILE)}   （API Key / 账号池在这里改并热加载；端口 / 监听地址修改后需重启）`);

  const keyList = CFG.list();
  out(`   API Key: 共 ${keyList.length} 个`);
  for (const k of keyList.slice(0, 5)) {
    const flag = k.expired ? '已过期' : k.quota_exhausted ? '额度用尽'
      : k.enabled === false ? '已停用' : '可用';
    const shown = k.key_masked ? String(k.key_masked).slice(0, 3) + '****' : '••••';
    out(`            · ${k.name}  ${shown}  [${flag}]`);
  }
  if (keyList.length > 5) out(`            · … 还有 ${keyList.length - 5} 个，去 WebUI 看`);

  out('   停止   : 在原启动窗口按 Ctrl+C（或执行 start.cmd stop）');
  bar();

  if (CFG.wasCreated()) {
    out('首次运行：请在本机私有 config.json 中查看管理和调用 Key，不要分享该文件。');
  }

  if (!fs.existsSync(dataFile('accounts.json', process.env.ACCOUNTS_FILE))) {
    out('');
    out('   提示：还没有账号，启动后打开 WebUI 点「手动输入」添加。');
  }
  if (isLan) {
    out('');
    out(`   其他设备填 http://<本机局域网IP>:${env.PORT}/v1，Key 用你在 config.json 里配的那个。`);
    out('   注意：能访问该端口的人都会消耗你的账号额度，不要暴露到公网。');
  }
  out('');

  const superviseFn = deps.superviseFn || supervise;
  await superviseFn({ root: HERE, env: { ...process.env, ...env } });
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const argPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === argPath.toLowerCase()
    : selfPath === argPath;
})();

if (isMain) {
  main().catch(err => {
    defaultOut('');
    defaultOut('  出错了：' + (err && err.message ? err.message : String(err)));
    process.exitCode = 1;
  });
}
