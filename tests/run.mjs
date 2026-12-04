// Test launcher with full data-path isolation.
//
// src/openai-proxy.mjs has import-time side effects (reads config.json /
// accounts.json, builds the account pool, may spawn MCP servers). Every test
// file that imports it therefore runs with DATA_DIR and friends pointed at a
// throwaway temp directory, so the real gateway data is never touched.
//
// Usage:
//   npm test                      run every tests/*.test.mjs
//   npm test -- auth_roles        run files whose name contains "auth_roles"
//   npm test -- tests/x.test.mjs  run one explicit file
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const testsDir = join(root, 'tests');
const all = readdirSync(testsDir).filter(f => f.endsWith('.test.mjs')).sort();

const args = process.argv.slice(2);
let files = all;
if (args.length) {
  files = [...new Set(args.flatMap(a => {
    if (a.includes('/') || a.includes('\\')) {
      const abs = resolve(a);
      return all.filter(f => join(testsDir, f) === abs);
    }
    return all.filter(f => f.includes(a));
  }))];
}
if (!files.length) {
  console.error('No test files matched:', args);
  process.exit(1);
}

const iso = mkdtempSync(join(tmpdir(), 'cfp-test-'));
mkdirSync(join(iso, 'usage'), { recursive: true });
const env = {
  ...process.env,
  DATA_DIR: iso,
  CONFIG_FILE: join(iso, 'config.json'),
  ACCOUNTS_FILE: join(iso, 'accounts.json'),
  UPSTREAM_FILE: join(iso, 'upstream.json'),
  USAGE_DIR: join(iso, 'usage'),
  GATEWAY_UPDATE_CHECK: '0',
};

console.log(`[run] ${files.length} file(s), isolated data dir ${iso}`);
const r = spawnSync(process.execPath, ['--test', ...files.map(f => join(testsDir, f))], {
  cwd: root, env, stdio: 'inherit',
});
try {
  rmSync(iso, { recursive: true, force: true });
} catch (e) {
  console.warn(`[run] could not remove temp dir ${iso}: ${e.code || e.message}`);
}
process.exit(r.status ?? 1);
