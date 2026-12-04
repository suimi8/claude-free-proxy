/**
 * import-accounts.mjs —— 把 claude-free-proxy 的 accounts.json 批量导入 magpie
 *
 * magpie 的 plugin-auth.json 实测格式（OpenCode auth.json 同形）：
 *   {
 *     "claude-free":         { "type": "api", "key": "..." },
 *     "claude-free#a6w60i":  { "type": "api", "key": "..." }
 *   }
 * 同一 provider 的多个账号用 `#<6位id>` 区分；`accountId` 用于界面显示邮箱。
 *
 * 反代 accounts.json 里的每个账号含 sessionKey 与整段 cookie。只存 sessionKey 时
 * 上游仍可用；但 cf_clearance 在整段 cookie 里，因此默认把完整 cookie 作为 key，
 * 由 upstream.makeAccount 解析。元数据（org/base/ua/label）放入 metadata，
 * loader 会读取并用于该账号的请求（见 index.mjs 的 auth.loader）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { extractSessionKey } from './upstream.mjs';

export const PROVIDER_ID = 'claude-free';

const IMPORT_MOST = 100;

export const IMPORT_FROM = {
  en: 'Choose a claude-free-proxy accounts.json, Magpie plugin-auth.json, or a text file with one Claude sessionKey / Cookie per line.',
  froms: {
    zh: '选择 claude-free-proxy 的 accounts.json、Magpie 的 plugin-auth.json，或每行一个 sessionKey / 完整 Cookie 的文本文件。',
    'zh-TW': '選擇 claude-free-proxy 的 accounts.json、Magpie 的 plugin-auth.json，或每行一個 sessionKey / 完整 Cookie 的文字檔。',
    ja: 'claude-free-proxy の accounts.json、Magpie の plugin-auth.json、または 1 行に 1 つの sessionKey / Cookie を記したテキストファイルを選択してください。',
    de: 'Wähle eine claude-free-proxy accounts.json, Magpie plugin-auth.json oder eine Textdatei mit einem Claude sessionKey / Cookie pro Zeile.',
  },
};

export function magpieConfigDir() {
  if (process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, 'magpie');
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR;
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return path.join(home, '.config', 'magpie');
}

function randomSuffix() {
  // 与 magpie 生成的 #a6w60i 风格一致：6 位小写字母数字
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function hasFullCookie(key) {
  return /sessionKey(?:%3D|=)/i.test(String(key || ''));
}

function accountFingerprint(entry) {
  const sk = extractSessionKey(entry?.key || '');
  if (!sk) return '';
  return createHash('sha256').update(sk).digest('hex');
}

/**
 * 从反代账号记录构造 magpie auth 条目
 * @param {object} a accounts.json 中的账号
 * @param {'cookie'|'session'} mode
 */
export function toAuthEntry(a, mode = 'cookie') {
  const cookie = String(a?.cookie || '').trim();
  const rawSk = String(a?.sessionKey || '').trim();
  const sessionKey = rawSk || (hasFullCookie(cookie) ? extractSessionKey(cookie) : '');
  const key = mode === 'session' ? sessionKey : (cookie || sessionKey);
  if (!key) return null;
  const entry = { type: 'api', key };
  if (a.email || a.label) entry.accountId = String(a.email || a.label).split(' · ')[0];
  const metadata = {};
  if (a.org) metadata.org = a.org;
  if (a.base) metadata.base = a.base;
  if (a.ua) metadata.ua = a.ua;
  if (a.id) metadata.proxyAccountId = a.id;
  if (Object.keys(metadata).length) entry.metadata = metadata;
  return entry;
}

/**
 * 读取反代 accounts.json（兼容 {accounts:[...]} 与裸数组）
 */
export function readProxyAccounts(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const json = JSON.parse(raw);
  const list = Array.isArray(json) ? json : json?.accounts;
  if (!Array.isArray(list)) throw new Error('文件里没有 accounts 数组');
  return list;
}

/**
 * 合并进 magpie auth 对象（按 sessionKey SHA-256 去重，已有账号按需原地补全 cookie/accountId/metadata）。
 * @returns {{auth:object, added:number, updated:number, skipped:number, disabled:number, total:number}}
 */
export function mergeAccounts(auth, accounts, { mode = 'cookie', includeDisabled = false, prefix = PROVIDER_ID } = {}) {
  const next = { ...(auth && typeof auth === 'object' ? auth : {}) };
  const existing = new Map(); // skHash -> authKeyName
  for (const [name, entry] of Object.entries(next)) {
    if (name !== prefix && !name.startsWith(prefix + '#')) continue;
    const fp = accountFingerprint(entry);
    if (fp) existing.set(fp, name);
  }
  let added = 0, updated = 0, skipped = 0, disabled = 0;
  for (const a of accounts) {
    if (!includeDisabled && a.enabled === false) { disabled++; continue; }
    const entry = toAuthEntry(a, mode);
    if (!entry) { skipped++; continue; }
    const fp = accountFingerprint(entry);
    if (!fp) { skipped++; continue; }
    if (existing.has(fp)) {
      const curName = existing.get(fp);
      const cur = next[curName];
      const upgradeKey = !hasFullCookie(cur?.key) && hasFullCookie(entry.key);
      const upgradeAccountId = Boolean(entry.accountId && !cur?.accountId);
      const curMeta = cur?.metadata && typeof cur.metadata === 'object' ? cur.metadata : {};
      const entryMeta = entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};
      const upgradeMeta = Object.keys(entryMeta).some(
        (k) => entryMeta[k] !== undefined && entryMeta[k] !== '' && (curMeta[k] === undefined || curMeta[k] === ''),
      );
      if (upgradeKey || upgradeAccountId || upgradeMeta) {
        const merged = { ...(cur && typeof cur === 'object' ? cur : { type: 'api' }) };
        if (upgradeKey) merged.key = entry.key;
        if (upgradeAccountId) merged.accountId = entry.accountId;
        if (upgradeMeta) merged.metadata = { ...curMeta, ...entryMeta };
        next[curName] = merged;
        updated++;
      } else {
        skipped++;
      }
      continue;
    }
    let name = prefix;
    if (next[name]) {
      do { name = `${prefix}#${randomSuffix()}`; } while (next[name]);
    }
    next[name] = entry;
    existing.set(fp, name);
    added++;
  }
  return {
    auth: next,
    added,
    updated,
    skipped,
    disabled,
    total: Object.keys(next).filter(n => n === prefix || n.startsWith(prefix + '#')).length,
  };
}

/**
 * 执行导入：读取反代文件 -> 合并 -> 原子写 plugin-auth.json（0600）。
 * @param {string} file
 * @param {{configDir?:string, dryRun?:boolean, mode?:'cookie'|'session', includeDisabled?:boolean, backup?:boolean}} opts
 */
export function importAccountsFile(file, opts = {}) {
  const configDir = opts.configDir || magpieConfigDir();
  const authFile = path.join(configDir, 'plugin-auth.json');
  const accounts = readProxyAccounts(file);
  let auth = {};
  if (fs.existsSync(authFile)) {
    try { auth = JSON.parse(fs.readFileSync(authFile, 'utf8')); }
    catch (e) { throw new Error(`现有 ${authFile} 不是合法 JSON，已停止以免覆盖凭据：${e.message}`); }
  }
  const result = mergeAccounts(auth, accounts, opts);
  if (!opts.dryRun && (result.added > 0 || result.updated > 0)) {
    if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
    if (opts.backup !== false && fs.existsSync(authFile)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      fs.copyFileSync(authFile, `${authFile}.bak-import-${stamp}`);
    }
    const tmp = `${authFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(result.auth, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, authFile);
    try { fs.chmodSync(authFile, 0o600); } catch { /* Windows 忽略 POSIX 权限 */ }
  }
  return { ...result, authFile, dryRun: !!opts.dryRun, file };
}

function mergeBatchEntry(cur, next) {
  if (!cur) return next;
  const key = !hasFullCookie(cur.key) && hasFullCookie(next.key) ? next.key : cur.key;
  const accountId = cur.accountId || next.accountId;
  const metadata = (cur.metadata || next.metadata)
    ? { ...(cur.metadata || {}), ...(next.metadata || {}) }
    : undefined;
  const out = { type: 'api', key };
  if (accountId) out.accountId = accountId;
  if (metadata && Object.keys(metadata).length) out.metadata = metadata;
  return out;
}

function pluginAuthValToEntry(val, mode) {
  const rawKey = String(val?.key || '').trim();
  if (!rawKey) return null;
  const key = mode === 'session' && hasFullCookie(rawKey) ? extractSessionKey(rawKey) : rawKey;
  if (!key) return null;
  const entry = { type: 'api', key };
  if (val.accountId) entry.accountId = String(val.accountId);
  if (val.metadata && typeof val.metadata === 'object') {
    const meta = { ...val.metadata };
    if (Object.keys(meta).length) entry.metadata = meta;
  }
  return entry;
}

/**
 * 批量解析文本导入内容（供 magpie UI 批量导入钩子使用）：
 * 支持 accounts.json、plugin-auth.json、单个账号 JSON 对象，或逐行 sessionKey / Cookie 文本。
 * @param {string|string[]} texts
 * @param {{mode?:'cookie'|'session', includeDisabled?:boolean, signal?:AbortSignal}} [opts]
 */
export async function importSignInTexts(texts, { mode = 'cookie', includeDisabled = false, signal } = {}) {
  const inputs = Array.isArray(texts) ? texts : (typeof texts === 'string' ? [texts] : []);
  const deduped = new Map(); // sessionKey -> authEntry
  const failures = [];

  const addEntry = (entry) => {
    if (!entry?.key) return false;
    const sk = extractSessionKey(entry.key);
    if (!sk) return false;
    deduped.set(sk, mergeBatchEntry(deduped.get(sk), entry));
    return true;
  };

  for (const rawText of inputs) {
    if (signal?.aborted) break;
    const text = String(rawText ?? '').trim();
    if (!text) continue;

    let parsed;
    let isJson = false;
    try {
      parsed = JSON.parse(text);
      isJson = true;
    } catch { /* 非 JSON，走逐行文本解析 */ }

    if (isJson) {
      let addedFromJson = 0;
      if (Array.isArray(parsed) || (parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts))) {
        const list = Array.isArray(parsed) ? parsed : parsed.accounts;
        for (const a of list) {
          if (!a || typeof a !== 'object') continue;
          if (!includeDisabled && a.enabled === false) continue;
          if (addEntry(toAuthEntry(a, mode))) addedFromJson++;
        }
      } else if (
        parsed &&
        typeof parsed === 'object' &&
        (typeof parsed.sessionKey === 'string' || typeof parsed.cookie === 'string' || typeof parsed.key === 'string')
      ) {
        if (includeDisabled || parsed.enabled !== false) {
          const entry = toAuthEntry({
            ...parsed,
            key: undefined,
            cookie: parsed.cookie || (parsed.key && hasFullCookie(parsed.key) ? parsed.key : ''),
            sessionKey: parsed.sessionKey || (parsed.key && !hasFullCookie(parsed.key) ? parsed.key : ''),
          }, mode);
          if (addEntry(entry)) addedFromJson++;
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [name, val] of Object.entries(parsed)) {
          if (name !== PROVIDER_ID && !name.startsWith(PROVIDER_ID + '#')) continue;
          if (!val || typeof val !== 'object' || !val.key) continue;
          if (!includeDisabled && val.enabled === false) continue;
          if (addEntry(pluginAuthValToEntry(val, mode))) addedFromJson++;
        }
      }
      if (addedFromJson === 0) {
        failures.push({ type: 'failed', error: 'no claude-free credentials found in JSON' });
      }
      continue;
    }

    let addedFromLines = 0;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (!/^sk-ant-/i.test(line) && !hasFullCookie(line)) continue;
      const isCookie = hasFullCookie(line);
      const entry = toAuthEntry({
        cookie: isCookie ? line : '',
        sessionKey: isCookie ? extractSessionKey(line) : line,
      }, mode);
      if (addEntry(entry)) addedFromLines++;
    }
    if (addedFromLines === 0) {
      failures.push({ type: 'failed', error: 'no valid sessionKey or cookie lines found' });
    }
  }

  const allEntries = [...deduped.values()];
  const results = allEntries.slice(0, IMPORT_MOST).map((entry) => ({
    type: 'success',
    provider: PROVIDER_ID,
    key: entry.key,
    ...(entry.accountId ? { accountId: entry.accountId } : {}),
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
  }));
  results.push(...failures);
  if (allEntries.length > IMPORT_MOST) {
    results.push({
      type: 'failed',
      error: `imported first ${IMPORT_MOST} accounts (${allEntries.length - IMPORT_MOST} more skipped; cap ${IMPORT_MOST})`,
    });
  }
  return results;
}
