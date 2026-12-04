#!/usr/bin/env node
/**
 * kyc-check.mjs —— 批量查询 magpie plugin-auth.json 中 claude-free 账号的 KYC 状态（只读）
 *
 * 用法：
 *   node tools/kyc-check.mjs [--config-dir DIR] [--account SUBSTR] [--concurrency N] [--proxy URL|direct|auto] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { magpieConfigDir, PROVIDER_ID } from '../src/import-accounts.mjs';
import { checkAccountKyc, formatKycSummary } from '../src/kyc.mjs';

const DEFAULT_CONCURRENCY = 4;

function printHelp() {
  console.log(
    '用法: node tools/kyc-check.mjs [--config-dir DIR] [--account SUBSTR] [--concurrency N] [--proxy URL|direct|auto] [--json]\n'
    + '\n'
    + '选项:\n'
    + '  --config-dir DIR         指定 magpie 配置目录（默认自动检测）\n'
    + '  --account SUBSTR         按条目 ID 或 accountId 大小写不敏感子串过滤\n'
    + '  --concurrency N          并发查询数（1..10，默认 4）\n'
    + '  --proxy URL|direct|auto  代理设置（默认 auto；若账号 metadata.proxy 已设置则优先）\n'
    + '  --json                   以 JSON 格式输出结构化结果\n'
    + '  -h, --help               显示帮助信息',
  );
}

function clampConcurrency(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(1, Math.min(10, Math.trunc(n)));
}

function parseArgs(argv) {
  const opts = {
    configDir: magpieConfigDir(),
    account: '',
    concurrency: DEFAULT_CONCURRENCY,
    proxy: 'auto',
    json: false,
    help: false,
  };
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--config-dir' || a.startsWith('--config-dir=')) {
      const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
      if (!val) throw new Error('缺少 --config-dir 参数值');
      opts.configDir = path.resolve(val);
    } else if (a === '--account' || a.startsWith('--account=')) {
      const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
      if (val === undefined) throw new Error('缺少 --account 参数值');
      opts.account = String(val);
    } else if (a === '--concurrency' || a.startsWith('--concurrency=')) {
      const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
      const clamped = clampConcurrency(val);
      if (clamped === null) throw new Error(`无效的 --concurrency 值: ${val}`);
      opts.concurrency = clamped;
    } else if (a === '--proxy' || a.startsWith('--proxy=')) {
      const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
      if (!val) throw new Error('缺少 --proxy 参数值');
      opts.proxy = String(val);
    } else {
      throw new Error(`未知参数: ${a}`);
    }
  }
  return opts;
}

function loadProviderAccounts(authFile, accountFilter) {
  if (!fs.existsSync(authFile)) {
    throw new Error(`未找到 auth 文件: ${authFile}`);
  }
  let rawAuth;
  try {
    rawAuth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  } catch (e) {
    throw new Error(`解析 ${authFile} 失败: ${e.message}`);
  }
  if (!rawAuth || typeof rawAuth !== 'object' || Array.isArray(rawAuth)) {
    throw new Error(`${authFile} 格式无效（需要 JSON 对象）`);
  }

  const filter = accountFilter.trim().toLowerCase();
  const entries = [];
  for (const [id, entry] of Object.entries(rawAuth)) {
    if (id !== PROVIDER_ID && !id.startsWith(`${PROVIDER_ID}#`)) continue;
    if (!entry || typeof entry !== 'object' || entry.type !== 'api' || !entry.key) continue;
    const accountId = entry.accountId ? String(entry.accountId) : null;
    if (filter) {
      const matchId = id.toLowerCase().includes(filter);
      const matchAccountId = accountId ? accountId.toLowerCase().includes(filter) : false;
      if (!matchId && !matchAccountId) continue;
    }
    entries.push({ id, accountId, entry });
  }
  return entries;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

function summarizeResults(accounts) {
  const summary = { ok: 0, pending: 0, denied: 0, portalWarning: 0, error: 0 };
  for (const { result } of accounts) {
    if (!result || !result.ok || !Array.isArray(result.orgs) || !result.orgs.length) {
      summary.error++;
      continue;
    }
    if (result.orgs.some((o) => o.link?.kind === 'portal')) {
      summary.portalWarning++;
    }
    if (result.orgs.some((o) => o.status?.key === 'denied')) {
      summary.denied++;
    } else if (result.orgs.some((o) => o.status?.key === 'pending')) {
      summary.pending++;
    } else if (result.orgs.some((o) => o.status?.tone === 'ok')) {
      summary.ok++;
    } else {
      summary.error++;
    }
  }
  return summary;
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const authFile = path.join(opts.configDir, 'plugin-auth.json');
  let items;
  try {
    items = loadProviderAccounts(authFile, opts.account);
  } catch (e) {
    if (opts.json) {
      console.log(JSON.stringify({
        total: 0,
        summary: { ok: 0, pending: 0, denied: 0, portalWarning: 0, error: 0 },
        accounts: [],
        error: e.message,
      }, null, 2));
    } else {
      console.error(e.message);
    }
    process.exit(1);
  }

  const accounts = await runPool(items, opts.concurrency, async ({ id, accountId, entry }) => {
    const result = await checkAccountKyc(entry.key, {
      base: entry.metadata?.base,
      ua: entry.metadata?.ua,
      proxy: entry.metadata?.proxy || opts.proxy,
    });
    return { id, accountId, result };
  });

  const summary = summarizeResults(accounts);

  if (opts.json) {
    console.log(JSON.stringify({
      total: accounts.length,
      summary,
      accounts,
    }, null, 2));
    return;
  }

  if (!accounts.length) {
    console.log(`未找到匹配的 ${PROVIDER_ID} 账号（auth 文件: ${authFile}）。`);
    return;
  }

  for (const { id, accountId, result } of accounts) {
    const label = accountId ? `${id} (${accountId})` : id;
    console.log(`${label}: ${formatKycSummary(result)}`);
  }
  console.log(
    `共 ${accounts.length} 个账号：正常 ${summary.ok} · 审核中/需验证 ${summary.pending} · 已拒绝 ${summary.denied} · 门户警告 ${summary.portalWarning} · 查询失败 ${summary.error}`,
  );
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  await main(process.argv);
}
