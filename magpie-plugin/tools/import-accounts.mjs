#!/usr/bin/env node
/**
 * import-accounts.mjs —— 反代 accounts.json → magpie plugin-auth.json 批量导入
 *
 * 用法：
 *   node tools/import-accounts.mjs <accounts.json> [--dry-run] [--session] [--disabled] [--config-dir DIR]
 *
 * 默认：
 *   - 导入 enabled !== false 的账号；
 *   - 使用完整 cookie（含 cf_clearance）作为凭据；
 *   - 按凭据 SHA-256 去重，已存在的账号跳过；
 *   - 写入前备份 plugin-auth.json，合并写入，绝不覆盖其它 provider。
 *
 * 示例：
 *   node magpie-plugin/tools/import-accounts.mjs ./accounts.json --dry-run
 *   node magpie-plugin/tools/import-accounts.mjs "C:\path\to\accounts.json"
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { importAccountsFile, magpieConfigDir, PROVIDER_ID } from '../src/import-accounts.mjs';

function main(argv) {
  const args = argv.slice(2);
  const files = [];
  let dryRun = false;
  let mode = 'cookie';
  let includeDisabled = false;
  let configDir = magpieConfigDir();

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run' || a === '-n') dryRun = true;
    else if (a === '--session') mode = 'session';
    else if (a === '--disabled') includeDisabled = true;
    else if (a === '--config-dir') configDir = path.resolve(args[++i] || '');
    else if (a === '--help' || a === '-h') {
      console.log('用法: node tools/import-accounts.mjs <accounts.json> [--dry-run] [--session] [--disabled] [--config-dir DIR]');
      process.exit(0);
    } else if (a.startsWith('-')) {
      console.error(`未知参数: ${a}`);
      process.exit(2);
    } else files.push(a);
  }

  if (!files.length) {
    console.error('缺少 accounts.json 路径');
    process.exit(2);
  }

  let total = { added: 0, updated: 0, skipped: 0, disabled: 0 };
  for (const file of files) {
    try {
      const r = importAccountsFile(path.resolve(file), { dryRun, mode, includeDisabled, configDir });
      console.log(`${dryRun ? '[dry-run] ' : ''}${file}`);
      console.log(`  新增 ${r.added} · 更新 ${r.updated || 0} · 跳过重复/无凭据 ${r.skipped} · 跳过停用 ${r.disabled} · claude-free 账号总数 ${r.total}`);
      console.log(`  auth 文件: ${r.authFile}`);
      total.added += r.added;
      total.updated += r.updated || 0;
      total.skipped += r.skipped;
      total.disabled += r.disabled;
    } catch (e) {
      console.error(`导入失败 ${file}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  if (dryRun) console.log('dry-run 未写入任何文件。去掉 --dry-run 执行真实导入。');
  else if (total.added + total.updated > 0) console.log(`完成。请重启 magpie 插件宿主（关闭再开启插件，或重启 magpie）以加载新账号。provider: ${PROVIDER_ID}`);
}

// 仅直接执行时运行（被测试 import 时不执行）
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main(process.argv);
