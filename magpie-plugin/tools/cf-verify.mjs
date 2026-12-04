#!/usr/bin/env node
/**
 * cf-verify.mjs —— magpie plugin-auth.json 批量过 Cloudflare 验证工具
 *
 * 用法：
 *   node tools/cf-verify.mjs [--missing-cf | --all | --account <substr>] [--proxy <url|direct|auto>] [--timeout <sec>] [--config-dir DIR] [--dry-run]
 *
 * 默认：
 *   - 当未指定 --account / --missing-cf / --all 时，默认 --missing-cf（仅筛选缺少 cf_clearance= 的 claude-free 账号）
 *   - 实际运行前创建一次时间戳备份（plugin-auth.json.bak-cf-<stamp>），每次捕获立即原子写回 plugin-auth.json（0600）
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { magpieConfigDir, PROVIDER_ID } from '../src/import-accounts.mjs';
import { extractSessionKey } from '../src/upstream.mjs';
import { createCfVerifyManager } from '../src/cf-verify.mjs';

export function hasCfClearance(key) {
  return /(?:^|;\s*)cf_clearance=[^;\s]+/i.test(String(key || ''));
}

export function parseArgs(args) {
  const opts = {
    configDir: magpieConfigDir(),
    account: '',
    missingCf: false,
    all: false,
    proxy: 'auto',
    timeoutSec: 300,
    dryRun: false,
    help: false,
  };

  const readVal = (flag, inlineVal, i) => {
    if (inlineVal !== undefined) {
      if (!inlineVal) throw new Error(`参数 ${flag} 缺少值`);
      return { val: inlineVal, nextIdx: i };
    }
    const next = args[i + 1];
    if (next === undefined || next === '') throw new Error(`参数 ${flag} 缺少值`);
    return { val: next, nextIdx: i + 1 };
  };

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;

    if (flag === '--dry-run' || flag === '-n') {
      opts.dryRun = true;
    } else if (flag === '--missing-cf') {
      opts.missingCf = true;
    } else if (flag === '--all') {
      opts.all = true;
    } else if (flag === '--help' || flag === '-h') {
      opts.help = true;
    } else if (flag === '--config-dir') {
      const r = readVal(flag, inlineVal, i);
      opts.configDir = path.resolve(r.val);
      i = r.nextIdx;
    } else if (flag === '--account') {
      const r = readVal(flag, inlineVal, i);
      opts.account = r.val;
      i = r.nextIdx;
    } else if (flag === '--proxy') {
      const r = readVal(flag, inlineVal, i);
      opts.proxy = r.val;
      i = r.nextIdx;
    } else if (flag === '--timeout') {
      const r = readVal(flag, inlineVal, i);
      const sec = Number(r.val);
      if (!Number.isFinite(sec) || sec <= 0) {
        throw new Error(`无效的 --timeout 秒数: ${r.val}`);
      }
      opts.timeoutSec = sec;
      i = r.nextIdx;
    } else {
      throw new Error(`未知参数: ${raw}`);
    }
  }

  if (!opts.account && !opts.missingCf && !opts.all) {
    opts.missingCf = true;
  }
  return opts;
}

export function filterAuthEntries(auth, opts = {}) {
  if (!auth || typeof auth !== 'object') return [];
  const accountQuery = String(opts.account || '').trim().toLowerCase();
  const list = [];

  for (const [name, entry] of Object.entries(auth)) {
    if (name !== PROVIDER_ID && !name.startsWith(`${PROVIDER_ID}#`)) continue;
    if (!entry || typeof entry !== 'object' || entry.type !== 'api' || !entry.key) continue;

    if (accountQuery) {
      const nameHit = name.toLowerCase().includes(accountQuery);
      const idHit = String(entry.accountId || '').toLowerCase().includes(accountQuery);
      if (!nameHit && !idHit) continue;
    }

    const hasCf = hasCfClearance(entry.key);
    if (!opts.all && opts.missingCf && hasCf) continue;

    const sessionKey = extractSessionKey(entry.key);
    if (!sessionKey) continue;

    list.push({
      name,
      accountId: entry.accountId ? String(entry.accountId) : '',
      hasCf,
      sessionKey,
      base: entry.metadata?.base ? String(entry.metadata.base) : undefined,
    });
  }

  return list;
}

export function writeAuthAtomic(authFile, auth) {
  const dir = path.dirname(authFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${authFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(auth, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, authFile);
  try { fs.chmodSync(authFile, 0o600); } catch { /* Windows 忽略 POSIX 权限 */ }
}

export function applyCapturedCredential(auth, entryName, { cookie, ua, org, email }) {
  const cur = auth[entryName];
  if (!cur || typeof cur !== 'object') return false;
  const curMeta = cur.metadata && typeof cur.metadata === 'object' ? cur.metadata : {};
  const nextEntry = {
    ...cur,
    type: cur.type || 'api',
    key: cookie,
    metadata: {
      ...curMeta,
      org,
      ua,
    },
  };
  if (!nextEntry.accountId && email) {
    nextEntry.accountId = email;
  }
  auth[entryName] = nextEntry;
  return true;
}

function printHelp() {
  console.log(
    '用法: node tools/cf-verify.mjs [--missing-cf | --all | --account <substr>] [--proxy <url|direct|auto>] [--timeout <sec>] [--config-dir DIR] [--dry-run]',
  );
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const authFile = path.join(opts.configDir, 'plugin-auth.json');
  if (!fs.existsSync(authFile)) {
    console.log(`未找到 ${authFile}，没有需要处理的 ${PROVIDER_ID} 账号。`);
    process.exit(0);
  }

  let auth;
  try {
    auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  } catch (e) {
    console.error(`读取 ${authFile} 失败（非合法 JSON）: ${e.message}`);
    process.exit(1);
  }

  const matched = filterAuthEntries(auth, opts);
  if (opts.dryRun) {
    console.log(`[dry-run] 匹配 ${matched.length} 个账号 (${authFile}):`);
    for (const item of matched) {
      console.log(`  ${item.name} | ${item.accountId || '-'} | hasCf=${item.hasCf}`);
    }
    process.exit(0);
  }

  if (!matched.length) {
    console.log(`没有匹配的 ${PROVIDER_ID} 账号（auth 文件: ${authFile}）。`);
    process.exit(0);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupFile = `${authFile}.bak-cf-${stamp}`;
  fs.copyFileSync(authFile, backupFile);
  console.log(`已备份: ${backupFile}`);
  console.log(`准备过 CF 验证: 共 ${matched.length} 个账号（一次仅打开 1 个浏览器窗口）`);

  let updatedCount = 0;
  let mgr;
  let flowId = null;

  const donePromise = new Promise((resolve) => {
    mgr = createCfVerifyManager({
      proxy: opts.proxy,
      timeoutMs: Math.round(opts.timeoutSec * 1000),
      onCapture: async ({ accountId, cookie, ua, org, email }) => {
        let latestAuth = auth;
        try {
          if (fs.existsSync(authFile)) {
            latestAuth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
          }
        } catch {
          latestAuth = auth;
        }
        if (applyCapturedCredential(latestAuth, accountId, { cookie, ua, org, email })) {
          writeAuthAtomic(authFile, latestAuth);
          auth = latestAuth;
          updatedCount++;
          console.log(`  [已写回] ${accountId}${email ? ` (${email})` : ''} | org=${org}`);
        }
        return { id: accountId };
      },
      onBatchDone: (finalState) => {
        resolve(finalState);
      },
    });
  });

  const started = mgr.startBatch(
    matched.map(item => ({
      id: item.name,
      sessionKey: item.sessionKey,
      ...(item.base ? { base: item.base } : {}),
    })),
  );

  if (!started.ok) {
    console.error(`无法启动批量过 CF: ${started.error}`);
    process.exit(1);
  }
  flowId = started.flowId;

  const onSig = () => {
    console.log('\n收到中断信号，正在取消批量过 CF…');
    if (flowId) mgr.cancel(flowId);
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  const finalState = await donePromise;
  process.off('SIGINT', onSig);
  process.off('SIGTERM', onSig);

  console.log(`${finalState?.message || '批量过 CF 完成'}；共写回 ${updatedCount} 个账号。`);
  if (finalState?.state === 'error') process.exit(1);
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main(process.argv).catch((err) => {
    console.error(`执行失败: ${err?.message || err}`);
    process.exit(1);
  });
}
