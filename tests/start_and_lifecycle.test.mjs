import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountPool } from '../src/accounts.mjs';
import {
  classifyGatewayProcess,
  handleOccupiedPort,
  inspectPortListener,
  probePortListeners,
  stopGatewayProcess,
} from '../start.mjs';

test('start: classifyGatewayProcess 识别直启、热更新槽位、serve 父进程与未知服务', () => {
  const root = 'D:/proj/claude-free-proxy';
  const dataDir = 'D:/proj/data';

  const direct = classifyGatewayProcess({
    pid: 1001, parentPid: 500, name: 'node.exe',
    commandLine: `"C:\\Program Files\\nodejs\\node.exe" "${root}\\src\\openai-proxy.mjs"`,
    parent: { pid: 500, parentPid: 10, name: 'cmd.exe', commandLine: 'cmd.exe' },
  }, { root, dataDir, platform: 'win32' });
  assert.equal(direct.isProjectProcess, true);
  assert.equal(direct.kind, 'project-gateway');
  assert.equal(direct.supervisorPid, null);

  const staged = classifyGatewayProcess({
    pid: 2002, parentPid: 2000, name: 'node.exe',
    commandLine: `node.exe "${dataDir}/.gateway-updates/8787/11111111-1111-1111-1111-111111111111/src/openai-proxy.mjs"`,
    parent: { pid: 2000, parentPid: 10, name: 'node.exe', commandLine: `node.exe "${root}/src/serve.mjs"` },
  }, { root, dataDir, platform: 'win32' });
  assert.equal(staged.isProjectProcess, true);
  assert.equal(staged.kind, 'staged-gateway');
  assert.equal(staged.supervisorPid, 2000);

  const otherSvc = classifyGatewayProcess({
    pid: 3003, parentPid: 1, name: 'python.exe',
    commandLine: 'python -m http.server 8787',
    parent: null,
  }, { root, dataDir, platform: 'win32' });
  assert.equal(otherSvc.isProjectProcess, false);
  assert.equal(otherSvc.kind, 'other-service');

  // 通过 start.cmd 启动的相对路径 `"node.exe" start.mjs` 作为父守护进程，必须识别为 supervisorPid
  const viaStartCmd = classifyGatewayProcess({
    pid: 45340, parentPid: 29032, name: 'node.exe',
    commandLine: `C:\\Users\\suimi\\.openagents\\nodejs\\node.exe ${root.replace(/\//g, '\\')}\\src\\openai-proxy.mjs`,
    parent: { pid: 29032, parentPid: 8532, name: 'node.exe', commandLine: '"C:\\Users\\suimi\\.openagents\\nodejs\\node.exe" start.mjs' },
  }, { root, dataDir, platform: 'win32' });
  assert.equal(viaStartCmd.isProjectProcess, true);
  assert.equal(viaStartCmd.supervisorPid, 29032);
});

test('start: 端口返回 HTTP 401（旧版网关）时交互提供使用/重启/停止/取消且先停 serve 父进程', async () => {
  const info = {
    pid: 4100, parentPid: 4000, name: 'node.exe',
    commandLine: 'node src/openai-proxy.mjs',
    parent: { pid: 4000, name: 'node.exe', commandLine: 'node src/serve.mjs' },
    isProjectProcess: true, looksLikeOtherGateway: false, supervisorPid: 4000, kind: 'project-gateway',
  };
  const doctor401 = { ok: false, exitCode: 1, httpStatus: 401, output: 'Port 8787 answered HTTP 401' };

  // [1] 使用当前服务：退出码 0，不杀进程
  const logs1 = [];
  let kills1 = 0;
  const r1 = await handleOccupiedPort({
    mode: '', port: 8787, isTTY: true,
    promptFn: async () => '1',
    out: s => logs1.push(s),
    deps: { info, doctor: doctor401, kill: () => { kills1++; }, portInUseFn: async () => true },
  });
  assert.deepEqual(r1, { action: 'exit', exitCode: 0 });
  assert.equal(kills1, 0);
  assert.ok(logs1.some(l => l.includes('HTTP 401')));

  // [2] 重启服务：必须先向 supervisorPid(4000) 发 SIGTERM 再向 workerPid(4100) 发 SIGTERM，并清理后返回 start
  const sigCalls = [];
  let checks = 0;
  const r2 = await handleOccupiedPort({
    mode: '', port: 8787, isTTY: true,
    promptFn: async () => '2',
    out: () => {},
    deps: {
      info, doctor: doctor401,
      kill: (pid, sig) => sigCalls.push([pid, sig]),
      portInUseFn: async () => (++checks < 2),
      delayFn: async () => {},
    },
  });
  assert.deepEqual(r2, { action: 'start' });
  assert.deepEqual(sigCalls, [[4000, 'SIGTERM'], [4100, 'SIGTERM']]);

  // [3] 停止服务：仅停止并释放端口，退出码 0
  let checks3 = 0;
  const r3 = await handleOccupiedPort({
    mode: '', port: 8787, isTTY: true,
    promptFn: async () => '3',
    out: () => {},
    deps: {
      info, doctor: doctor401,
      kill: () => {},
      portInUseFn: async () => (++checks3 < 2),
      delayFn: async () => {},
    },
  });
  assert.deepEqual(r3, { action: 'exit', exitCode: 0 });

  // [4] 取消：退出码 1
  const r4 = await handleOccupiedPort({
    mode: '', port: 8787, isTTY: true,
    promptFn: async () => '4',
    out: () => {},
    deps: { info, doctor: doctor401 },
  });
  assert.deepEqual(r4, { action: 'exit', exitCode: 1 });
});

test('start: 未识别服务需二次确认 yes；旧版吞 SIGTERM 时触发强杀兜底', async () => {
  const unknown = {
    pid: 5100, parentPid: 1, name: 'python.exe', commandLine: 'python app.py',
    isProjectProcess: false, looksLikeOtherGateway: false, supervisorPid: null, kind: 'other-service',
  };
  const doctor401 = { ok: false, exitCode: 1, httpStatus: 401, output: 'HTTP 401' };

  // 未输入 yes 时拒绝停止
  const answers = ['3', 'no'];
  let killed = false;
  const denied = await handleOccupiedPort({
    mode: '', port: 8787, isTTY: true,
    promptFn: async () => answers.shift(),
    out: () => {},
    deps: { info: unknown, doctor: doctor401, kill: () => { killed = true; } },
  });
  assert.deepEqual(denied, { action: 'exit', exitCode: 1 });
  assert.equal(killed, false);

  // stopGatewayProcess 在 SIGTERM 超时后触发强杀并清除匹配的 proxy.pid
  const dir = mkdtempSync(join(tmpdir(), 'cfp-stop-'));
  try {
    writeFileSync(join(dir, 'proxy.pid'), '5200\n', 'utf8');
    let forced = false;
    const stopRes = await stopGatewayProcess(
      { pid: 5200, supervisorPid: null },
      { port: 8787, root: dir, dataDir: dir, waitMs: 50, forceWaitMs: 200, force: true },
      {
        platform: 'linux',
        kill: (_pid, sig) => { if (sig === 'SIGKILL') forced = true; },
        portInUseFn: async () => !forced,
        delayFn: async () => {},
      }
    );
    assert.deepEqual(stopRes, { ok: true, forced: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start: Cage hostagent 识别为端口转发器，重启只停 VM 内反代而不杀宿主机 cage.exe', async () => {
  const cage = classifyGatewayProcess({
    pid: 10772, parentPid: 17808, name: 'cage.exe',
    commandLine: 'E:\\Cage\\resources\\cage.exe hostagent --pidfile C:\\Users\\u\\ha.pid claude-cage-workspace',
    parent: null,
  }, { root: 'D:/proj', dataDir: 'D:/proj', platform: 'win32' });
  assert.equal(cage.isCageForwarder, true);
  assert.equal(cage.kind, 'cage-forwarder');
  assert.equal(cage.isProjectProcess, false);

  const logs = [];
  let hostKills = 0;
  let guestKills = [];
  const r = await handleOccupiedPort({
    mode: '', port: 8787, isTTY: true,
    promptFn: async () => '2',
    out: s => logs.push(s),
    deps: {
      info: cage,
      doctor: { ok: false, httpStatus: 401, output: 'HTTP 401' },
      kill: () => { hostKills++; },
      spawnSyncFn: (exe, args) => {
        if (args[0] === 'run' && args[1] === 'kill') guestKills.push(args.slice(2).join(' '));
        return { status: 0, stdout: '', stderr: '' };
      },
      probeCageGuest: async () => ({ available: true, pids: [74002], cageExe: 'E:\\Cage\\resources\\cage.exe' }),
      portInUseFn: async () => false,
      delayFn: async () => {},
    },
  });
  assert.deepEqual(r, { action: 'start' });
  assert.equal(hostKills, 0, '绝不允许 kill 宿主机 cage.exe');
  assert.deepEqual(guestKills, ['74002'], '只对 VM 内反代 PID 发 TERM');
  assert.ok(logs.some(l => l.includes('Cage')));
});

test('accounts: reloadIfChanged 合并脏内存状态不覆盖外部改动，环境变量兜底生效', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cfp-acct-'));
  const file = join(dir, 'accounts.json');
  const prevMin = process.env.MIN_QUOTA_REMAINING;
  const prevEffort = process.env.DEFAULT_EFFORT;
  process.env.MIN_QUOTA_REMAINING = '0.35';
  process.env.DEFAULT_EFFORT = 'high';
  t.after(() => {
    if (prevMin === undefined) delete process.env.MIN_QUOTA_REMAINING; else process.env.MIN_QUOTA_REMAINING = prevMin;
    if (prevEffort === undefined) delete process.env.DEFAULT_EFFORT; else process.env.DEFAULT_EFFORT = prevEffort;
    rmSync(dir, { recursive: true, force: true });
  });

  writeFileSync(file, JSON.stringify({
    version: 1,
    accounts: [
      { id: 'a1', label: 'A1', enabled: true, sessionKey: 'sk-1', org: 'org-1', stats: { ok: 1, fail: 0 } },
    ],
  }), 'utf8');

  const pool = new AccountPool(file);
  t.after(() => pool.destroy());
  assert.equal(pool.data.minQuotaRemaining, 0.35);
  assert.equal(pool.data.defaultEffort, 'high');

  // 内存中有未落盘增量（_dirty = true）
  const acct = pool.acquire();
  pool.release(acct, true);
  assert.equal(pool._dirty, true);

  // 外部手工改写磁盘（新增账号 a2），并推进 mtime
  await new Promise(r => setTimeout(r, 25));
  writeFileSync(file, JSON.stringify({
    version: 1,
    accounts: [
      { id: 'a1', label: 'A1-edited', enabled: true, sessionKey: 'sk-1', org: 'org-1', stats: { ok: 1, fail: 0 } },
      { id: 'a2', label: 'A2', enabled: true, sessionKey: 'sk-2', org: 'org-2', stats: { ok: 0, fail: 0 } },
    ],
  }), 'utf8');

  assert.equal(pool.reloadIfChanged(), true);
  assert.equal(pool.accounts().length, 2);
  assert.equal(pool.get('a1').label, 'A1-edited');
  assert.equal(pool.get('a1').stats.ok, 2); // 内存中释放递增的 ok=2 未丢失
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.accounts.length, 2);
});

test('accounts: sessionAffinity 跳过刚限流账号并优先选择有 cf_clearance 的健康账号', t => {
  const pool = new AccountPool(null);
  t.after(() => pool.destroy());
  const now = Date.now();
  pool.data.strategy = 'least-loaded';
  pool.data.accounts = [
    {
      id: 'bare-429', label: 'bare', enabled: true, sessionKey: 'sk-1', org: 'o1',
      cookie: '', lastRateLimitAt: now - 5000, cooldownUntil: 0, inflight: 0, stats: { ok: 1, fail: 1, lastUsedAt: 0 },
    },
    {
      id: 'bare-ok', label: 'bare-ok', enabled: true, sessionKey: 'sk-2', org: 'o2',
      cookie: '', cooldownUntil: 0, inflight: 0, stats: { ok: 1, fail: 0, lastUsedAt: 0 },
    },
    {
      id: 'cf-ok', label: 'cf-ok', enabled: true, sessionKey: 'sk-3', org: 'o3',
      cookie: 'sessionKey=sk-3; cf_clearance=abc', cooldownUntil: 0, inflight: 0, stats: { ok: 1, fail: 0, lastUsedAt: 0 },
    },
  ];

  // 即使粘性指向刚撞过 429 的 bare-429，也应切走并优先挑出持有 cf_clearance 的 cf-ok
  const picked = pool.acquire(undefined, 'bare-429');
  assert.equal(picked.id, 'cf-ok');
  pool.release(picked, true);
});

test('start: Windows probePortListeners 使用 EncodedCommand 且支持 netstat 兜底及 [5] 换端口启动', async () => {
  // 1. PowerShell 失败时自动回退到 netstat + tasklist
  const list = probePortListeners(8787, {
    platform: 'win32',
    spawnSyncFn: (cmd) => {
      if (cmd === 'powershell.exe') return { status: 1, stdout: '', stderr: 'ps error' };
      if (cmd === 'netstat') {
        return {
          status: 0,
          stdout: '  TCP    127.0.0.1:8787         0.0.0.0:0              LISTENING       10772\r\n',
        };
      }
      if (cmd === 'tasklist') {
        return { status: 0, stdout: '"cage.exe","10772","Console","3","178,972 K"\r\n' };
      }
      return { status: 1, stdout: '' };
    },
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].pid, 10772);
  assert.equal(list[0].name, 'cage.exe');

  // 2. [5] 改用其他空闲端口启动，不杀死原占用服务
  let killed = false;
  const r5 = await handleOccupiedPort({
    mode: '', port: 8787, isTTY: true,
    promptFn: async () => '5',
    out: () => {},
    deps: {
      info: inspectPortListener(8787, {}, { platform: 'win32', spawnSyncFn: cmd => (
        cmd === 'netstat' ? { status: 0, stdout: '  TCP 127.0.0.1:8787 0.0.0.0:0 LISTENING 10772\n' } :
        cmd === 'tasklist' ? { status: 0, stdout: '"cage.exe","10772"\n' } : { status: 1, stdout: '' }
      ) }),
      doctor: { ok: false, exitCode: 1, httpStatus: 401, output: 'HTTP 401' },
      portInUseFn: async p => p === 8787,
      kill: () => { killed = true; },
    },
  });
  assert.deepEqual(r5, { action: 'start', port: 8788 });
  assert.equal(killed, false);
});
