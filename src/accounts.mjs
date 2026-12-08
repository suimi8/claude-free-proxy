/**
 * accounts.mjs —— 多账号池
 *
 * 职责：
 *   - 账号存储（accounts.json，原子写）
 *   - 选择策略：round-robin（默认）/ least-loaded（按 5h 窗口用量）
 *   - 每账号并发上限（perAccountConcurrency）
 *   - 失败冷却（rate_limit / auth / challenge / error，按连续失败次数指数退避）
 *   - 池级 failover（一个账号挂了自动换下一个）
 *   - quota 记录（上游 SSE 的 message_limit 事件）
 *
 * 账号字段：
 *   id            池内唯一 id
 *   label         显示名
 *   sessionKey    认证凭据（sk-ant-sid02-...），必填
 *   cookie        完整 cookie 串（可选，Desktop 账号带 cf_clearance 时用）
 *   org           组织 uuid，必填（可由 discoverOrg 自动补全）
 *   base          上游 base，默认 https://claude.ai（测试时可指向 mock）
 *   ua            与 cf_clearance 绑定的 UA
 *   enabled       是否参与轮询
 *   source        desktop | manual
 *
 * 运行时字段（不落盘）：inflight
 */
import fs from 'node:fs';
import path from 'node:path';
import { fetch as undiciFetch } from 'undici';
import {
  getSharedDispatcher,
  hasCfClearance,
  hasRecentRateLimit,
  selectOptimalAccount,
  windowLive,
} from './network-optimizer.mjs';
import { encryptField, decryptField } from './crypto-vault.mjs';
import { upstreamBackoffFor } from './upstream-backoff.mjs';

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export const DEFAULT_BASE = 'https://claude.ai';

/** 冷却档位（毫秒），按连续失败次数递增 */
const COOLDOWN = {
  // 429 瞬时速率限制 / 边缘限流（无 resetsAt 时间戳）：
  // 5 小时配额耗尽由 exhaustedUntil 处理（带精确恢复时刻，进 429 耗尽池）；
  // 无 resetsAt 的 429 均为上游/Cloudflare 瞬时频控（通常 15~60 秒自动恢复），
  // 绝不能按 10m/30m 惩罚，否则会导致全池账号瞬间雪崩耗尽！
  rate_limit:   [15e3, 30e3, 60e3, 120e3],    // 瞬时限流：15s/30s/1m/2m
  // 429 concurrents：上游并发槽是「确定性释放」——前一个 completion 跑完就空出来（实测 1~5s）。
  // 所以固定 1.5s 冷却，不随 failStreak 递增：并发满只是排队，不是账号出问题，
  // 惩罚性递增（3s/10s/30s）会让多子代理并发场景雪崩式恶化。
  concurrency:  [1500],
  auth:         [300e3, 900e3, 1800e3],       // 401/403：5m/15m/30m
  challenge:    [300e3, 900e3, 1800e3],       // Cloudflare 挑战：5m/15m/30m
  transient:    [3e3, 8e3, 20e3],             // 网络抖动/5xx：短冷却 3s，给断开的连接释放时间，防止并发立即重踩
  error:        [15e3, 60e3, 300e3],          // 其它：15s/1m/5m
};

/** 401/403 连续 3 次后自动禁用的时长，到期自动恢复 */
const AUTO_DISABLE_MS = 60 * 60 * 1000;
/** auth 连续失败多少次自动禁用账号 */
const AUTO_DISABLE_STREAK = 3;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** 可选的选号策略（accounts.json 的 strategy 字段 / env / 构造参数都必须在其中） */
const STRATEGIES = ['round-robin', 'least-loaded', 'optimal'];
/** strategy 缺失或非法时的回退值 */
const DEFAULT_STRATEGY = 'least-loaded';

/**
 * 日志打码：账号 label 多为邮箱，进终端 / 日盘时只留首字符与域名；
 * 非邮箱 label 保留首尾各 2 个字符。id、org、lastError、冷却原因、配额数字不打码（排障要用）。
 */
export function maskLabel(label) {
  const s = String(label ?? '');
  if (!s) return '';
  const at = s.indexOf('@');
  if (at > 0 && at < s.length - 1) return s[0] + '***' + s.slice(at);
  if (s.length <= 2) return '***';
  if (s.length <= 4) return s[0] + '***' + s.slice(-1);
  return s.slice(0, 2) + '***' + s.slice(-2);
}

/** 同步睡 ms（Node 没有同步 sleep；Atomics.wait 可以）——给原子落盘的重试用 */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* noop */ }
}

/** 负载分：优先 5h 窗口用量，再看在途请求数。已过 resets_at 的旧窗口读数按 0 处理 */
function loadScore(a, now = Date.now()) {
  const w = a.quota?.windows || {};
  let u = windowLive(w['5h'], now) ? (w['5h'].utilization ?? w['5h'].utilised ?? w['5h'].used) : 0;
  if (typeof u !== 'number') u = 0;
  else if (u > 1) u = u / 100;      // 兼容百分比写法
  return u * 100 + a.inflight * 0.01;
}

/**
 * 预判停用阈值：message_limit 报告某窗口利用率达到该比例、且上游给出明确恢复时刻时，
 * 不等下一次真实 429 才停，提前把账号收进 429 耗尽池 —— 把「撞墙」变成「提前让路」，
 * 消除「利用率已打满还继续选它 -> 客户端挨个吃 429」的滞后窗口。
 */
const PROACTIVE_EXHAUST_UTILIZATION = 0.95;

/**
 * 解析 message_limit 的 resets_at（epoch 秒/毫秒或 ISO 字符串）。
 * 返回严格大于 now 的毫秒时间戳；缺失 / 无效 / 已过期一律返回 0。
 */
function parseWindowResetAt(v, now = Date.now()) {
  if (v == null) return 0;
  let t = 0;
  if (typeof v === 'number' && Number.isFinite(v)) {
    t = v < 1e12 ? v * 1000 : v;
  } else if (typeof v === 'string') {
    const s = v.trim();
    if (/^\d{9,}$/.test(s)) t = Number(s) < 1e12 ? Number(s) * 1000 : Number(s);
    else { const p = Date.parse(s); if (Number.isFinite(p)) t = p; }
  }
  return t > now && t <= 8.64e15 ? t : 0;
}

/** 归一化黑名单域名条目：小写、去掉开头 @ 与空白；空串丢弃 */
function normalizeDomain(d) {
  return String(d ?? '').trim().toLowerCase().replace(/^@+/, '');
}

/** 从 email/label 中提取域名（最后一个 @ 之后的部分）；无 @ 返回 '' */
function accountDomain(input) {
  const s = String(input ?? '');
  const at = s.lastIndexOf('@');
  if (at < 0 || at === s.length - 1) return '';
  return s.slice(at + 1).trim().toLowerCase();
}

/**
 * 账号剩余额度比例 0..1：取 5h（当前会话）与 7d（本周）里更紧的那个窗口。
 * 两个窗口都没有有效数据返回 null（还没请求过 / 读数已过期 -> 视为充足）。
 * utilization 兼容 0..1 与 0..100 两种写法。
 */
function quotaRemaining(a, now = Date.now()) {
  if (a.exhaustedUntil && a.exhaustedUntil > now) return 0;
  const w = a.quota?.windows || {};
  let min = null;
  for (const k of ['5h', '7d']) {
    if (!windowLive(w[k], now)) continue;
    const u = w[k].utilization ?? w[k].utilised ?? w[k].used;
    if (typeof u !== 'number') continue;
    const used = u > 1 ? u / 100 : u;
    const r = Math.max(0, Math.min(1, 1 - used));
    min = min == null ? r : Math.min(min, r);
  }
  return min;
}

function accountBlockReason(a, now, cap) {
  if (a.sessionInvalid) return 'session_invalid';
  if (!a.enabled) return 'disabled';
  if (a.exhaustedUntil > now) return 'exhausted';
  if (!a.sessionKey || !a.org) return 'missing_credentials';
  if (a.cooldownUntil > now) return 'cooldown';
  if (!(a.inflight < cap)) return 'busy';
  return null;
}

export class AccountPool {
  /**
   * @param {string} file  accounts.json 路径
   * @param {object} opts  { strategy, perAccountConcurrency, maxFailover, waitTimeoutMs }
   */
  constructor(file, opts = {}) {
    this.file = file;
    // 只有显式给了（env 或参数）才覆盖 accounts.json 里的值，否则以文件为准
    const envConc = process.env.PER_ACCOUNT_CONCURRENCY;
    this.opts = {
      strategy: opts.strategy || process.env.ACCOUNT_STRATEGY || '',
      perAccountConcurrency: opts.perAccountConcurrency != null ? +opts.perAccountConcurrency
        : (envConc != null && envConc !== '' ? +envConc : 0),
      maxFailover: +(opts.maxFailover || process.env.MAX_FAILOVER || 3),
      waitTimeoutMs: +(opts.waitTimeoutMs || process.env.ACCOUNT_WAIT_TIMEOUT_MS || 30000),
    };
    this.data = this._defaultData();
    this.rr = 0;
    this._dirty = false;
    this._saveTimer = null;
    this._exitHandler = () => {
      try { this.flushSave(); } catch { /* noop on exit */ }
    };
    if (typeof process !== 'undefined' && process.on) {
      // 仅挂载 beforeExit：绝不在信号上注册只落盘不退出的处理器，避免吞掉 POSIX/Docker 的 SIGINT/SIGTERM
      process.on('beforeExit', this._exitHandler);
    }
    this.load();
  }

  _defaultData() {
    return {
      version: 1,
      strategy: this.opts.strategy || 'least-loaded',
      perAccountConcurrency: this.opts.perAccountConcurrency || 1,
      minQuotaRemaining: undefined,
      maxFailover: this.opts.maxFailover || 3,
      waitTimeoutMs: this.opts.waitTimeoutMs || 30000,
      sessionAffinity: true,
      pruneContext: undefined,
      pruneMaxToolChars: undefined,
      pruneKeepRecentTools: undefined,
      maxContextTokens: undefined,
      defaultEffort: undefined,
      domainBlacklist: [],
      accounts: [],
    };
  }

  // ---------------------------------------------------------------- 存储
  load() {
    this._lastLoadOk = false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && Array.isArray(raw.accounts)) {
        const decryptedAccounts = raw.accounts.map(a => {
          if (!a) return a;
          return {
            ...a,
            sessionKey: decryptField(a.sessionKey),
            cookie: decryptField(a.cookie),
          };
        });
        this.data = { ...this._defaultData(), ...raw, accounts: decryptedAccounts };
        this._lastLoadOk = true;
      }
    } catch { /* 首次运行，用空池 */ }
    try { this._mtime = fs.statSync(this.file).mtimeMs; } catch { /* noop */ }

    // 环境变量/构造参数优先于文件；都没给就保留文件值，兜底 1
    if (this.opts.strategy) this.data.strategy = this.opts.strategy;
    if (!STRATEGIES.includes(this.data.strategy)) {
      // 非法值（手工改坏 / 环境变量拼错）一律回退默认，否则 acquire 会静默落到 round-robin 分支
      if (!this._strategyWarned) {
        this._strategyWarned = true;
        console.warn(`[pool] strategy "${this.data.strategy}" 无效（可选：${STRATEGIES.join(' | ')}）-> 回退为 ${DEFAULT_STRATEGY}`);
      }
      this.data.strategy = DEFAULT_STRATEGY;
    }
    if (this.opts.perAccountConcurrency > 0) {
      this.data.perAccountConcurrency = this.opts.perAccountConcurrency;
    } else if (!(this.data.perAccountConcurrency > 0)) {
      this.data.perAccountConcurrency = 1;
    }

    // 额度切换阈值：文件里有就用文件（WebUI 可改），否则 MIN_QUOTA_REMAINING，默认 0.2（剩余 20% 切走）
    if (typeof this.data.minQuotaRemaining !== 'number' || !Number.isFinite(this.data.minQuotaRemaining)
        || this.data.minQuotaRemaining < 0 || this.data.minQuotaRemaining >= 1) {
      const e = process.env.MIN_QUOTA_REMAINING;
      this.data.minQuotaRemaining =
        e != null && e !== '' && Number.isFinite(+e) ? Math.min(0.99, Math.max(0, +e)) : 0.2;
    }

    // 域名黑名单：命中域名的账号拒绝入池（add / 批量导入统一拦截）。
    // 文件字段接受数组或逗号/换行分隔的字符串；env ACCOUNT_DOMAIN_BLACKLIST 以逗号分隔追加。
    {
      const fromFile = Array.isArray(this.data.domainBlacklist)
        ? this.data.domainBlacklist
        : String(this.data.domainBlacklist ?? '').split(/[\s,;，；]+/);
      const fromEnv = String(process.env.ACCOUNT_DOMAIN_BLACKLIST ?? '').split(/[\s,;，；]+/);
      const set = new Set();
      for (const d of [...fromFile, ...fromEnv]) {
        const norm = normalizeDomain(d);
        if (norm) set.add(norm);
      }
      this.data.domainBlacklist = [...set];
    }

    if (typeof this.data.maxFailover !== 'number' || this.data.maxFailover < 1) {
      this.data.maxFailover = this.opts.maxFailover || 3;
    }
    if (typeof this.data.waitTimeoutMs !== 'number' || this.data.waitTimeoutMs < 1000) {
      this.data.waitTimeoutMs = this.opts.waitTimeoutMs || 30000;
    }
    if (typeof this.data.sessionAffinity !== 'boolean') {
      this.data.sessionAffinity = true;
    }
    if (typeof this.data.pruneContext !== 'boolean') {
      const v = String(process.env.PRUNE_CONTEXT ?? '').trim().toLowerCase();
      this.data.pruneContext = v !== 'off' && v !== 'false' && v !== '0';
    }
    if (typeof this.data.pruneMaxToolChars !== 'number' || !Number.isFinite(this.data.pruneMaxToolChars) || this.data.pruneMaxToolChars < 200) {
      const envMax = Number(process.env.PRUNE_MAX_TOOL_CHARS);
      this.data.pruneMaxToolChars = Number.isFinite(envMax) && envMax >= 200 ? Math.floor(envMax) : 8000;
    }
    if (typeof this.data.pruneKeepRecentTools !== 'number' || !Number.isFinite(this.data.pruneKeepRecentTools) || this.data.pruneKeepRecentTools < 0) {
      const rawKeep = process.env.PRUNE_KEEP_RECENT_TOOLS;
      const envKeep = rawKeep != null && rawKeep !== '' ? Number(rawKeep) : NaN;
      this.data.pruneKeepRecentTools = Number.isFinite(envKeep) && envKeep >= 0 ? Math.floor(envKeep) : 4;
    }
    if (typeof this.data.maxContextTokens !== 'number' || !Number.isFinite(this.data.maxContextTokens)
        || (this.data.maxContextTokens !== 0 && this.data.maxContextTokens < 8000)) {
      const rawMaxCtx = String(process.env.MAX_CONTEXT_TOKENS ?? '').trim().toLowerCase();
      if (rawMaxCtx === '0' || rawMaxCtx === 'off' || rawMaxCtx === 'false') {
        this.data.maxContextTokens = 0;
      } else {
        const envCtx = rawMaxCtx !== '' ? Number(rawMaxCtx) : NaN;
        this.data.maxContextTokens = Number.isFinite(envCtx) && envCtx >= 8000 ? Math.floor(envCtx) : 140000;
      }
    }
    if (typeof this.data.defaultEffort !== 'string' || !['low', 'medium', 'high', 'xhigh', 'max'].includes(this.data.defaultEffort)) {
      const eff = String(process.env.DEFAULT_EFFORT || 'max').trim().toLowerCase();
      this.data.defaultEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(eff) ? eff : 'max';
    }

    // 保留已有账号的运行时状态，避免刷新凭据时把冷却/在途计数清零
    const prev = this._byId || new Map();
    this._byId = new Map();
    let credChanged = 0;
    for (const a of this.data.accounts) {
      this._init(a);
      const old = prev.get(a.id);
      if (old) {
        a.inflight = old.inflight;
        if (old.sessionKey !== a.sessionKey) {
          // 凭据换了（手工轮换 sessionKey）：视为新账号，清掉旧冷却与 429 耗尽态
          credChanged++;
          a.stats = { ok: old.stats.ok, fail: 0, lastUsedAt: old.stats.lastUsedAt, lastError: '' };
          this._resetCredentialState(a);
        } else {
          a.sessionInvalid ||= old.sessionInvalid;
          a.retryAfterUntil = old.retryAfterUntil || 0;
          a.cooldownUntil = Math.max(old.cooldownUntil || 0, a.retryAfterUntil);
          a.failStreak = old.failStreak;
          a.streaks = old.streaks || {};
          a.stats = { ...a.stats, ...old.stats };
        }
      }
      this._byId.set(a.id, a);
    }
    // 重置结果要落盘：否则下次重启时磁盘上仍是旧凭据的 exhaustedUntil / cooldown，耗尽态会「复活」
    if (credChanged) this.scheduleSave(1000);
    return this.data.accounts;
  }

  /**
   * 凭据（sessionKey）变化 = 事实上的新账号：旧凭据留下的惩罚状态全部作废。
   * 热加载（load，外部脚本改了 sessionKey）与手工改 key（set）共用，避免两处不一致。
   * 必须在 _init 之后调用（_init 会按 lastError 里的 resetsAt 重新补回 exhaustedUntil）。
   */
  _resetCredentialState(a) {
    a.sessionInvalid = false;
    a.cooldownUntil = 0;
    a.retryAfterUntil = 0;
    a.failStreak = 0;
    a.streaks = {};
    a.exhaustedUntil = 0;       // 429 耗尽池一并出：旧凭据的配额窗口对新凭据没有参考意义
    a.exhaustedReason = '';
    a.exhaustedAt = 0;
    a.last429At = 0;
    a.lastRateLimitAt = 0;
    if (a.stats) a.stats.lastError = '';
  }

  _init(a) {
    a.enabled = a.enabled !== false;
    a.inflight = a.inflight || 0;
    a.cooldownUntil = a.cooldownUntil || 0;
    a.autoDisabledAt = a.autoDisabledAt || 0;   // auth 连败自动禁用的时刻（0=未被自动禁用）
    a.exhaustedUntil = a.exhaustedUntil || 0;   // 429 配额耗尽：配额窗口恢复的时刻（0=不在耗尽池）
    a.exhaustedReason = a.exhaustedReason || '';
    a.exhaustedAt = a.exhaustedAt || 0;
    a.failStreak = a.failStreak || 0;
    a.streaks = a.streaks || {};   // 每类错误独立的连续失败计数（决定各自冷却档位）
    a.stats = { ok: 0, fail: 0, lastUsedAt: 0, lastError: '', tokensInEst: 0, tokensOutEst: 0, ...(a.stats || {}) };
    if (/\b403\b/.test(a.stats.lastError) && /"error_code"\s*:\s*"account_session_invalid"/.test(a.stats.lastError)) a.sessionInvalid = true;
    a.quota = a.quota || {};
    a.ua = a.ua || DEFAULT_UA;
    a.base = a.base || DEFAULT_BASE;
    a.createdAt = a.createdAt || Date.now();

    // 智能校准：若最后一次报错包含明确的 resetsAt 且当前仍在限制窗口内，
    // 自动补齐 exhaustedUntil 与 cooldownUntil，杜绝「无冷却显示但实际用不了」的悬空状态。
    const now = Date.now();
    a.retryAfterUntil = Number.isSafeInteger(a.retryAfterUntil) && a.retryAfterUntil > now ? a.retryAfterUntil : 0;
    a.cooldownUntil = Math.max(a.cooldownUntil, a.retryAfterUntil);
    if ((!a.exhaustedUntil || a.exhaustedUntil <= now) && a.stats?.lastError) {
      const m = /resetsAt\\?":\s*(\d{9,})/.exec(a.stats.lastError);
      if (m) {
        let ts = +m[1];
        if (ts < 1e12) ts *= 1000;
        if (ts > now) {
          a.exhaustedUntil = ts;
          a.exhaustedReason = a.exhaustedReason || 'five_hour';
          a.cooldownUntil = Math.max(a.cooldownUntil || 0, ts);
          if (!a.exhaustedAt) a.exhaustedAt = a.stats.lastUsedAt || now;
        }
      }
    }

    // 智能校准：若因历史版本瞬时 429 被误判了长达 30 分钟的惩罚性冷却（且非 5h 耗尽池），
    // 自动将其平滑收敛到至多 120 秒（瞬时速率限制最大冷却上限），解除全池冻结状态。
    if (a.cooldownUntil && a.cooldownUntil > now + 120e3 && (!a.exhaustedUntil || a.exhaustedUntil <= now)) {
      a.cooldownUntil = Math.max(now + 120e3, a.retryAfterUntil);
    }
  }

  save() {
    if (!this.file) return;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
    const out = {
      ...this.data,
      accounts: this.data.accounts.map(a => {
        const { inflight, ...rest } = a;   // 运行时字段不落盘
        return {
          ...rest,
          sessionKey: encryptField(rest.sessionKey),
          cookie: encryptField(rest.cookie),
        };
      }),
    };
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 使用带进程号与时间随机戳的唯一临时文件名，彻底杜绝高并发下写同一 .tmp 文件引起的锁死与覆盖冲突
    const tmp = `${this.file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    // Windows 上目标文件被其他句柄占用时，rename 会抛 EPERM/EACCES/EBUSY。
    // 指数避让重试几次，绕开微秒级锁窗口；最终失败则安全清理临时文件避免垃圾堆积。
    let lastErr = null;
    for (let i = 0; i < 8; i++) {
      try {
        fs.renameSync(tmp, this.file);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) break;
        sleepSync(20 * (i + 1));
      }
    }
    if (lastErr) {
      try { fs.unlinkSync(tmp); } catch { /* noop */ }
      throw lastErr;
    }
    try { this._mtime = fs.statSync(this.file).mtimeMs; } catch { /* noop */ }
  }

  /**
   * 异步防抖 / 批量合并落盘：
   * 在高并发请求（数十至上百 QPS）场景下，高频状态更新（addTokens、updateQuota、release）
   * 仅更新内存状态并合并至定时批次落盘，彻底消除 Windows 磁盘写冲突与事件循环 I/O 锁风暴。
   */
  scheduleSave(delayMs = 1000) {
    if (!this.file) return;
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      if (this._dirty) {
        try {
          this.save();
        } catch (err) {
          console.error('[pool] 异步批量落盘异常:', err?.message || err);
        }
      }
    }, delayMs);
    if (typeof this._saveTimer?.unref === 'function') {
      this._saveTimer.unref();
    }
  }

  /**
   * 立即刷新脏数据落盘（关闭前、热加载前或退出前调用）
   */
  flushSave() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._dirty && this.file) {
      this.save();
    }
  }

  /**
   * 销毁池实例并清理进程退出钩子与定时器
   */
  destroy() {
    this.flushSave();
    if (typeof process !== 'undefined' && process.removeListener && this._exitHandler) {
      process.removeListener('beforeExit', this._exitHandler);
    }
  }

  // ---------------------------------------------------------------- 查询
  accounts() { return this.data.accounts; }
  get(id) { return this.data.accounts.find(a => a.id === id) || null; }

  /** 本地选号条件；请求是否放行由上游退避门控单独判断（含单次恢复探测）。 */
  eligible(now = Date.now(), exclude) {
    const cap = this.data.perAccountConcurrency;
    const hasExclude = exclude ? (id) => (typeof exclude.has === 'function' ? exclude.has(id) : Array.isArray(exclude) ? exclude.includes(id) : false) : null;
    return this.data.accounts.filter(a =>
      !accountBlockReason(a, now, cap) &&
      (!hasExclude || !hasExclude(a.id)));
  }

  /**
   * 选一个账号并占用一个并发额度。
   * @param {Set<string>} [exclude] 本轮 failover 已经试过的账号
   * @param {string} [preferredId] 智能会话粘性：优先使用同一会话上次处理的账号（保护 Prompt Cache）
   * @returns {object|null} 拿不到返回 null
   */
  acquire(exclude, preferredId) {
    const now = Date.now();
    let list = this.eligible(now, exclude);
    if (!list.length) return null;

    const thr = +this.data.minQuotaRemaining;

    // 智能会话粘性 (Session Affinity)：
    // 只要该会话首选账号在可用列表中（eligible 已保证其 inflight < cap 且未冷却未排除），
    // 且剩余额度未破阈值，优先锁定该账号，确保吃满 Anthropic 官方前缀缓存（命中率 85%+）。
    // 若首选账号近期刚触发过 429，且池里还有其他非近期 429 的健康账号，则跳过粘性锁定切往更健康账号。
    if (this.data.sessionAffinity !== false && preferredId) {
      const pref = list.find(a => a.id === preferredId);
      if (pref) {
        const r = quotaRemaining(pref, now);
        const quotaOk = r == null || thr <= 0 || r >= thr;
        if (quotaOk) {
          const healthyPool = thr > 0
            ? list.filter(a => { const q = quotaRemaining(a, now); return q == null || q >= thr; })
            : list;
          const stickyCheckList = healthyPool.length ? healthyPool : list;
          const hasHealthierNon429 = hasRecentRateLimit(pref, now) &&
            stickyCheckList.some(a => a.id !== pref.id && !hasRecentRateLimit(a, now));
          if (!hasHealthierNon429) {
            pref.inflight++;
            pref.stats.lastUsedAt = Date.now();
            return pref;
          }
        }
      }
    }

    // 额度低于阈值就切走：剩余 < minQuotaRemaining（默认 20%）的账号本轮不选。
    // 只剩一个候选、或全都低于阈值时降级照用，避免整个池拒绝服务。
    if (thr > 0 && list.length > 1) {
      const fresh = list.filter(a => {
        const r = quotaRemaining(a, now);
        return r == null || r >= thr;
      });
      if (fresh.length && fresh.length < list.length) {
        if (Date.now() - (this._quotaLogAt || 0) > 10000) {   // 限频，避免每请求刷屏
          this._quotaLogAt = Date.now();
          console.info(`[pool] 剩余额度低于 ${Math.round(thr * 100)}%，本次跳过 ${list.length - fresh.length} 个候选账号`);
        }
        list = fresh;
      }
    }

    // 优先选择近期没有 429 / 限频记录的绝对健康账号
    const nonRateLimited = list.filter(a => !hasRecentRateLimit(a, now));
    const effectiveList = nonRateLimited.length ? nonRateLimited : list;

    let pick;
    if (this.data.strategy === 'least-loaded') {
      pick = effectiveList.slice().sort((x, y) => {
        const x429 = hasRecentRateLimit(x, now) ? 1 : 0;
        const y429 = hasRecentRateLimit(y, now) ? 1 : 0;
        if (x429 !== y429) return x429 - y429;
        const rx = quotaRemaining(x, now) ?? 1;
        const ry = quotaRemaining(y, now) ?? 1;
        if (Math.abs(rx - ry) > 0.1) return ry - rx;
        const infDiff = (x.inflight || 0) - (y.inflight || 0);
        if (infDiff !== 0) return infDiff;
        const cfDiff = (hasCfClearance(y) ? 1 : 0) - (hasCfClearance(x) ? 1 : 0);
        if (cfDiff !== 0) return cfDiff;
        return (loadScore(x, now) - loadScore(y, now)) || (x.stats.lastUsedAt - y.stats.lastUsedAt);
      })[0];
    } else if (this.data.strategy === 'optimal') {
      pick = selectOptimalAccount(effectiveList, exclude, preferredId, {
        perAccountConcurrency: this.data.perAccountConcurrency,
      });
    } else {
      // round-robin：优先在健康列表中循环
      const ids = new Set(effectiveList.map(a => a.id));
      const n = this.data.accounts.length;
      for (let i = 0; i < n; i++) {
        const idx = (this.rr + i) % n;
        const a = this.data.accounts[idx];
        if (ids.has(a.id)) { pick = a; this.rr = (idx + 1) % n; break; }
      }
      pick = pick || effectiveList[0];
    }

    if (!pick) return null;

    pick.inflight++;
    if (!pick.stats) pick.stats = { ok: 0, fail: 0, lastUsedAt: 0, lastError: '' };
    pick.stats.lastUsedAt = Date.now();
    return pick;
  }

  release(a, ok = true) {
    if (!a) return;
    const cur = this.get(a.id) || a;   // 热加载后对象可能已被替换，按 id 找当前对象
    cur.inflight = Math.max(0, cur.inflight - 1);
    if (ok) {
      const now = Date.now();
      const cooling = (cur.cooldownUntil || 0) > now || (cur.exhaustedUntil || 0) > now;
      cur.stats.ok++;
      if (cooling) {
        // 账号正处于冷却/耗尽期：这次「成功」几乎一定是并发在途请求在限流发生前发出的旧结果。
        // 不能让它抹掉兄弟请求刚记下的惩罚，否则冷却形同虚设、同一账号会被反复拿出来撞 429。
        // 只清可见错误文本（供排障），保留 cooldownUntil / streaks / failStreak。
        cur.stats.lastError = '';
      } else {
        // 账号确实健康：成功一次，所有类别的连续失败计数清零，恢复正常状态
        cur.failStreak = 0;
        cur.streaks = {};
        cur.stats.lastError = '';
        cur.cooldownUntil = 0;
        cur.retryAfterUntil = 0;
        cur.last429At = 0;
        cur.lastRateLimitAt = 0;
      }
    }
    // 成功释放仅更新内存状态并通过 scheduleSave 批量防抖落盘，彻底消除高并发写盘风暴
    this.scheduleSave(1000);
  }

  /**
   * 记一次失败并进入冷却。
   * @param {'rate_limit'|'auth'|'challenge'|'transient'|'error'|'concurrency'} kind
   * @param {string} message
   * @param {{resetsAt?:number, reason?:string, retryAfterUntil?:number}} [extra] 上游恢复时间为 epoch 毫秒
   * @returns {number} 冷却毫秒数
   */
  fail(a, kind, message, extra = {}) {
    if (!a) return 0;
    const cur = this.get(a.id) || a;
    if (!extra.probe) cur.inflight = Math.max(0, cur.inflight - 1);
    if (kind === 'session_invalid') {
      if (cur.sessionKey !== extra.sessionKey) return 0;
      cur.sessionInvalid = true;
      cur.stats.fail++;
      cur.stats.lastError = '403 account_session_invalid';
      this.save();
      return 0;
    }
    cur.stats.fail++;
    cur.stats.lastError = String(message || '').slice(0, 200);
    cur.failStreak++;

    const now = Date.now();
    const lastFail = cur.lastFailAt || 0;
    cur.lastFailAt = now;
    // 孤立失败保护：若距离上次失败超过 5 分钟，说明并非持续雪崩，清空历史连续失败计数，给账号崭新机会
    if (lastFail && (now - lastFail > 5 * 60 * 1000)) {
      cur.streaks = {};
      cur.failStreak = 1;
    }

    // 按错误类别各自累计再选档：concurrency/transient 这类秒级故障连续出现，
    // 不该把 rate_limit 档位顶上去（反之亦然）。
    cur.streaks = cur.streaks || {};
    cur.streaks[kind] = (cur.streaks[kind] || 0) + 1;

    const headerDeadline = extra.retryAfterUntil == null ? 0 : Math.max(now + 1000, extra.retryAfterUntil);
    cur.retryAfterUntil = Math.max(cur.retryAfterUntil || 0, headerDeadline);
    if (kind === 'rate_limit' && extra.resetsAt) {
      // 配额用尽（上游 exceeded_limit）：上游给了**精确的恢复时刻**，
      // 就按那个时刻收紧进「429 耗尽池」，不要按 1m/3m/10m/30m 的阶梯反复试 ——
      // 阶梯冷却会在窗口还没恢复时又把账号拿出来撞，白白消耗 failover 配额。
      const until = Math.max(cur.exhaustedUntil || 0, extra.resetsAt);
      cur.exhaustedUntil = until;
      cur.exhaustedReason = extra.reason || 'quota';
      cur.exhaustedAt = Date.now();
      cur.last429At = Date.now();
      cur.lastRateLimitAt = Date.now();
      cur.cooldownUntil = Math.max(cur.cooldownUntil || 0, until, cur.retryAfterUntil);
      const ms = until - now;
      console.warn(`[pool] ${maskLabel(cur.label)} 配额用尽(${cur.exhaustedReason}) -> 列入 429 耗尽池，`
        + `${new Date(until).toLocaleString('zh-CN')} 恢复（约 ${Math.ceil(ms / 60000)} 分钟后自动回到有效池）`);
    } else {
      const ladder = COOLDOWN[kind] || COOLDOWN.error;
      let ms = ladder[Math.min(cur.streaks[kind] - 1, ladder.length - 1)];
      // 边缘/出口 IP 级瞬时频控（429 无 resetsAt 且非并发满）：账号本身没坏（额度还在），
      // 是全局请求节奏触发的边缘限流，通常 15~60 秒自动恢复。风暴期它会同时命中大量健康账号，
      // 按阶梯爬到 2 分钟只会把好账号批量罚出池（「有额度却 429」）；全池刹车由门控（UpstreamBackoff）负责，
      // 单账号这里固定一档 15s 喘息即可。上游带了 Retry-After 时仍以 header 为准（headerDeadline 优先）。
      if (kind === 'rate_limit' && !extra.resetsAt) {
        ms = COOLDOWN.rate_limit[0];
        cur.last429At = now;
        cur.lastRateLimitAt = now;
      }
      cur.cooldownUntil = Math.max(cur.cooldownUntil || 0, cur.retryAfterUntil, headerDeadline || now + ms);
    }

    // 401/403 连续 3 次：登录态基本已失效，自动禁用，别再反复消耗 failover 配额
    //（冷却档位最多 30 分钟，过期后又会被选中、又 403，无限循环）。
    // 60 分钟后自动恢复一次（streaks 保留 -> 再坏就再一次失败即重新禁用，每小时至多探测 1 次）；
    // 手动恢复 PATCH /v1/accounts/{id} {"enabled":true} 会清零 streaks，给全新机会。
    if (kind === 'auth' && cur.enabled && (cur.streaks.auth || 0) >= AUTO_DISABLE_STREAK) {
      cur.enabled = false;
      cur.autoDisabledAt = Date.now();
      console.warn(`[pool] ${maskLabel(cur.label)} 连续 ${cur.streaks.auth} 次 401/403 -> 自动禁用 60 分钟（恢复：PATCH /v1/accounts/${cur.id} {"enabled":true} 或等自动恢复）`);
    }

    this.save();
    return Math.max(0, cur.cooldownUntil - now);
  }

  /**
   * 被自动禁用的账号到期后恢复（由 openai-proxy 的定时器调用）。
   * 不清 streaks：账号若真坏了，恢复后第一次 403 就会重新禁用（每小时至多探测 1 次）；
   * 若好了，成功一次即清零所有 streaks。
   */
  autoRestoreDisabled(now = Date.now()) {
    let n = 0;
    for (const a of this.data.accounts) {
      if (a.enabled === false && a.autoDisabledAt && now - a.autoDisabledAt >= AUTO_DISABLE_MS) {
        a.enabled = true;
        a.autoDisabledAt = 0;
        n++;
        console.log(`[pool] ${maskLabel(a.label)} 自动禁用 60 分钟到期 -> 恢复启用（连续失败计数保留，再坏会立即重新禁用）`);
      }
    }
    if (n) this.save();
    return n;
  }

  /**
   * 429 耗尽池的账号：配额窗口到期后自动回到有效池（由 openai-proxy 的定时器调用）。
   * 恢复时刻用上游给的 resetsAt，不自己拍脑袋。
   */
  restoreExhausted(now = Date.now()) {
    let n = 0;
    for (const a of this.data.accounts) {
      if (!a.exhaustedUntil) continue;
      if (now < a.exhaustedUntil) continue;
      const waited = Math.round((now - (a.exhaustedAt || now)) / 60000);
      const until = a.exhaustedUntil;
      a.exhaustedUntil = 0;
      a.exhaustedReason = '';
      a.exhaustedAt = 0;
      // 收紧时设的冷却也要一起清掉，否则账号虽然出池了，冷却还挂在未来 -> 依然选不到。
      // 只清「就是这条耗尽冷却」的那一个（之后别的错误另设的冷却不动）。
      if (a.cooldownUntil && a.cooldownUntil <= until + 1000) {
        a.cooldownUntil = a.retryAfterUntil > now ? a.retryAfterUntil : 0;
      }
      a.failStreak = 0;
      a.streaks = {};
      a.last429At = 0;
      a.lastRateLimitAt = 0;
      n++;
      console.log(`[pool] ${maskLabel(a.label)} 配额窗口已恢复（等了 ${waited} 分钟）-> 解除配额阻塞`);
    }
    if (n) this.save();
    return n;
  }

  /** 池里下一个「429 耗尽」账号恢复的时刻（ms），没有则 null */
  nextRestoreAt(now = Date.now()) {
    let t = 0;
    for (const a of this.data.accounts) {
      if (a.exhaustedUntil > now && (!t || a.exhaustedUntil < t)) t = a.exhaustedUntil;
    }
    return t || null;
  }

  /** 记录上游 SSE 的 message_limit 事件，供 least-loaded 策略使用（落盘，重启不丢） */
  updateQuota(a, limit, opts = {}) {
    if (!a || !limit || typeof limit !== 'object') return;
    a.quota = { ...limit, updatedAt: Date.now() };
    if (opts?.clearStaleExhausted) {
      if (a.sessionInvalid) a.sessionInvalid = false;
      if (a.autoDisabledAt) a.autoDisabledAt = 0;
      if (a.stats?.lastError) a.stats.lastError = '';
      if (a.exhaustedUntil > 0 && !this._findExhaustedWindow(a.quota)) {
        a.exhaustedUntil = 0;
        a.exhaustedReason = null;
        a.exhaustedAt = 0;
      }
    }
    this._proactiveExhaust(a);
    this.scheduleSave(1000);
  }

  /** 查找利用率已达预判耗尽阈值的配额窗口（5h/7d） */
  _findExhaustedWindow(quota, now = Date.now()) {
    const wins = quota?.windows || {};
    for (const k of ['5h', '7d']) {
      const w = wins[k];
      if (!w) continue;
      let u = w.utilization ?? w.utilised ?? w.used;
      if (typeof u !== 'number') continue;
      if (u > 1) u = u / 100;
      const resetAt = parseWindowResetAt(w.resets_at ?? w.resetsAt, now);
      if (u >= PROACTIVE_EXHAUST_UTILIZATION) {
        return { key: k, utilization: u, resetAt };
      }
    }
    return null;
  }

  /**
   * 额度预判停用：某窗口利用率 >= PROACTIVE_EXHAUST_UTILIZATION 且上游给出恢复时刻时，
   * 提前进 429 耗尽池（与真实 429 的 resetsAt 语义一致，到期由 restoreExhausted 自动解除）。
   * 只在能延长现有耗尽期时更新，避免覆盖掉 fail() 记下的更准确状态。
   */
  _proactiveExhaust(a) {
    const now = Date.now();
    const hit = this._findExhaustedWindow(a.quota, now);
    if (hit && hit.resetAt > now) {
      const until = Math.max(a.exhaustedUntil || 0, hit.resetAt);
      if (until > (a.exhaustedUntil || 0)) {
        a.exhaustedUntil = until;
        a.exhaustedReason = hit.key === '7d' ? 'seven_day' : 'five_hour';
        a.exhaustedAt = a.exhaustedAt || now;
        console.warn(`[pool] ${maskLabel(a.label)} ${hit.key} 窗口利用率 ${Math.round(hit.utilization * 100)}%`
          + ` -> 预判进入 429 耗尽池，${new Date(until).toLocaleString('zh-CN')} 恢复`);
      }
    }
  }

  /** 累计本地估算 token（上游不返回 usage；只用于展示"已用多少"，不是配额） */
  noteTokens(a, inEst = 0, outEst = 0) {
    return this.addTokens(a, inEst, outEst);
  }

  /**
   * 高并发安全增加已用 token 计数并触发防抖批量落盘
   * @param {object|string} a 账号对象或账号 id
   * @param {number} inEst 输入 token 估算
   * @param {number} outEst 输出 token 估算
   */
  addTokens(a, inEst = 0, outEst = 0) {
    if (!a || (!inEst && !outEst)) return;
    const cur = (typeof a === 'string' ? this.get(a) : this.get(a?.id)) || a;
    if (!cur || !cur.stats) return;
    cur.stats.tokensInEst = (cur.stats.tokensInEst || 0) + inEst;
    cur.stats.tokensOutEst = (cur.stats.tokensOutEst || 0) + outEst;
    this.scheduleSave(1000);
  }

  // ---------------------------------------------------------------- 变更
  add(input) {
    const sk = String(input.sessionKey || '').trim();
    if (!sk) throw Object.assign(new Error('sessionKey is required'), { status: 400 });

    // 域名黑名单：命中则拒绝入池。已有账号的凭据刷新同样拦截，避免黑名单域名借「重新导入」变相回流；
    // 若确需保留该账号，请先从黑名单移除该域名（WebUI 系统设置 / POST /v1/pool / accounts.json）。
    const domain = accountDomain(input.email || input.label || '');
    if (domain && this.isDomainBlocked(domain)) {
      throw Object.assign(
        new Error(`域名 "${domain}" 在账号池黑名单中，已拒绝入池（可在系统设置「域名黑名单」中调整）`),
        { status: 400, code: 'DOMAIN_BLACKLISTED' });
    }

    let a = this.data.accounts.find(x => x.sessionKey === sk);
    if (a) {
      if (input.org) a.org = input.org;
      if (input.label) a.label = input.label;
      if (input.ua) a.ua = input.ua;
      if (input.cookie) a.cookie = input.cookie;
      if (input.base) a.base = input.base;
      if (input.email) a.email = input.email;
      a.enabled = true;
      a.failStreak = 0;
      a.streaks = {};
      a.cooldownUntil = 0;
      a.autoDisabledAt = 0;   // 重新导入/刷新凭据 = 全新机会
      a.last429At = 0;
      a.lastRateLimitAt = 0;
      this.save();
      return { account: a, created: false };
    }

    a = {
      id: 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      label: input.label || `account-${this.data.accounts.length + 1}`,
      sessionKey: sk,
      cookie: input.cookie || '',
      org: input.org || '',
      email: input.email || '',
      base: input.base || DEFAULT_BASE,
      ua: input.ua || DEFAULT_UA,
      enabled: true,
      source: input.source || 'manual',
      createdAt: Date.now(),
    };
    this._init(a);
    this.data.accounts.push(a);
    this.save();
    return { account: a, created: true };
  }

  /** 以 sessionKey 为幂等键更新（Desktop 账号每次刷新都走这里） */
  upsert(input) {
    return this.add({ ...input, source: input.source || 'desktop' }).account;
  }

  remove(id) {
    const i = this.data.accounts.findIndex(a => a.id === id);
    if (i < 0) return false;
    this.data.accounts.splice(i, 1);
    this.save();
    return true;
  }

  /** 域名是否命中黑名单（精确匹配，大小写不敏感） */
  isDomainBlocked(domain) {
    const d = normalizeDomain(domain);
    return !!d && (this.data.domainBlacklist || []).includes(d);
  }

  set(id, patch) {
    const a = this.get(id);
    if (!a) return null;
    if (typeof patch.enabled === 'boolean') a.enabled = patch.enabled;
    if (patch.label) a.label = String(patch.label).slice(0, 60);
    if (patch.org) a.org = patch.org;
    if (patch.sessionKey && String(patch.sessionKey).trim() !== a.sessionKey) {
      if (patch.cookie === undefined) a.cookie = '';
      a.sessionKey = String(patch.sessionKey).trim();
      this._resetCredentialState(a);   // 换了凭据 = 新账号：旧冷却 / 连败 / 429 耗尽池一并作废
    }
    if (patch.cookie !== undefined) a.cookie = String(patch.cookie || '');
    if (patch.clearError && a.stats) a.stats.lastError = '';
    if (patch.base) a.base = patch.base;
    if (patch.ua) a.ua = patch.ua;
    if (typeof patch.sessionInvalid === 'boolean') a.sessionInvalid = patch.sessionInvalid;
    if (patch.clearExhausted || patch.exhaustedUntil === 0 || patch.resetState) {
      a.exhaustedUntil = 0;
      a.exhaustedReason = '';
      a.exhaustedAt = 0;
    }
    if (patch.resetState) {
      a.sessionInvalid = false;
      a.autoDisabledAt = 0;
      a.retryAfterUntil = 0;
      a.cooldownUntil = 0;
      a.failStreak = 0;
      a.streaks = {};
      a.last429At = 0;
      a.lastRateLimitAt = 0;
      if (a.stats) a.stats.lastError = '';
    }
    if (typeof patch.cooldownUntil === 'number') {
      if (patch.cooldownUntil === 0) {
        a.retryAfterUntil = 0;
        a.cooldownUntil = 0;
        a.failStreak = 0;
        a.streaks = {};
        a.last429At = 0;
        a.lastRateLimitAt = 0;
        if (a.stats) a.stats.lastError = '';
      } else {
        a.cooldownUntil = Math.max(patch.cooldownUntil, a.retryAfterUntil || 0);
      }
    }
    if (patch.enabled) { a.failStreak = 0; a.streaks = {}; a.cooldownUntil = a.retryAfterUntil || 0; a.autoDisabledAt = 0; }
    this.save();
    return a;
  }

  /** 一键清除所有账号的冷却与连续失败状态（例如误报恢复后，可选包含 429 耗尽池） */
  clearAllCooldowns(includeExhausted = false, force = false) {
    let count = 0;
    const now = Date.now();
    for (const a of this.data.accounts) {
      const hasCd = (a.cooldownUntil && a.cooldownUntil > 0) || (a.failStreak && a.failStreak > 0)
        || (force && (a.retryAfterUntil > 0 || a.sessionInvalid || a.autoDisabledAt));
      const isExh = includeExhausted && a.exhaustedUntil && a.exhaustedUntil > now;
      const isCf = a.stats && /cloudflare|challenge/i.test(a.stats.lastError || '');
      if (hasCd || isExh || isCf || (force && a.stats?.lastError)) {
        if (force) {
          a.retryAfterUntil = 0;
          a.cooldownUntil = 0;
          a.sessionInvalid = false;
          a.autoDisabledAt = 0;
        } else {
          a.cooldownUntil = a.retryAfterUntil > now ? a.retryAfterUntil : 0;
        }
        a.failStreak = 0;
        a.streaks = {};
        a.last429At = 0;
        a.lastRateLimitAt = 0;
        if (includeExhausted) {
          a.exhaustedUntil = 0;
          a.exhaustedReason = '';
          a.exhaustedAt = 0;
        }
        if (a.stats) a.stats.lastError = '';
        count++;
      }
    }
    if (count > 0) this.save();
    return count;
  }

  /**
   * 文件被外部改动时热加载（手工编辑 accounts.json 不用重启）。
   * 若内存同时存在未落盘的增量状态（_dirty），先加载磁盘最新配置，再合并内存运行时/增量状态后写回，
   * 绝不盲目 flushSave 覆写磁盘手工修改。
   */
  reloadIfChanged() {
    let mtime = 0;
    try { mtime = fs.statSync(this.file).mtimeMs; } catch { return false; }
    if (mtime === this._mtime) return false;

    const wasDirty = this._dirty;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    const memById = wasDirty ? new Map((this.data.accounts || []).map(a => [a.id, structuredClone(a)])) : null;
    this._dirty = false;
    this._mtime = mtime;
    this.load();

    if (!this._lastLoadOk) {
      if (wasDirty) this.scheduleSave(1000);
      return false;
    }

    if (wasDirty && memById) {
      let mergedAny = false;
      for (const a of this.data.accounts) {
        const mem = memById.get(a.id);
        if (!mem || mem.sessionKey !== a.sessionKey) continue;
        mergedAny = true;
        a.inflight = mem.inflight || 0;
        a.stats = {
          ...a.stats,
          ok: Math.max(a.stats?.ok || 0, mem.stats?.ok || 0),
          fail: Math.max(a.stats?.fail || 0, mem.stats?.fail || 0),
          tokensInEst: Math.max(a.stats?.tokensInEst || 0, mem.stats?.tokensInEst || 0),
          tokensOutEst: Math.max(a.stats?.tokensOutEst || 0, mem.stats?.tokensOutEst || 0),
          lastUsedAt: Math.max(a.stats?.lastUsedAt || 0, mem.stats?.lastUsedAt || 0),
          lastError: (mem.stats?.ok || 0) > (a.stats?.ok || 0) && mem.stats?.lastError === ''
            ? ''
            : (a.stats?.lastError || mem.stats?.lastError || ''),
        };
        if ((mem.quota?.updatedAt || 0) > (a.quota?.updatedAt || 0)) {
          a.quota = mem.quota;
        }
        if ((mem.exhaustedUntil || 0) > (a.exhaustedUntil || 0)) {
          a.exhaustedUntil = mem.exhaustedUntil;
          a.exhaustedReason = mem.exhaustedReason || a.exhaustedReason;
          a.exhaustedAt = mem.exhaustedAt || a.exhaustedAt;
        }
        if ((mem.stats?.ok || 0) > (a.stats?.ok || 0) && mem.cooldownUntil === 0 && mem.failStreak === 0) {
          a.cooldownUntil = 0;
          a.retryAfterUntil = 0;
          a.failStreak = 0;
          a.streaks = {};
          a.last429At = 0;
          a.lastRateLimitAt = 0;
        } else {
          a.retryAfterUntil = Math.max(a.retryAfterUntil || 0, mem.retryAfterUntil || 0);
          a.cooldownUntil = Math.max(a.cooldownUntil || 0, mem.cooldownUntil || 0, a.retryAfterUntil);
          if (mem.last429At) a.last429At = Math.max(a.last429At || 0, mem.last429At);
          if (mem.lastRateLimitAt) a.lastRateLimitAt = Math.max(a.lastRateLimitAt || 0, mem.lastRateLimitAt);
        }
      }
      if (mergedAny) {
        try { this.save(); } catch { this.scheduleSave(1000); }
      }
    }
    return true;
  }

  setStrategy(s) {
    if (!STRATEGIES.includes(s)) {
      throw Object.assign(new Error('strategy must be round-robin | least-loaded | optimal'), { status: 400 });
    }
    this.data.strategy = s;
    this.save();
  }

  /** 池配置（WebUI 设置用）：缺哪个字段就只改哪个 */
  configure(opts = {}) {
    if (opts.strategy != null && opts.strategy !== '') this.setStrategy(opts.strategy);
    if (opts.perAccountConcurrency != null) {
      const c = +opts.perAccountConcurrency;
      if (!Number.isFinite(c) || c < 1 || c > 32) {
        throw Object.assign(new Error('perAccountConcurrency 必须在 1..32 之间'), { status: 400 });
      }
      this.data.perAccountConcurrency = Math.floor(c);
    }
    if (opts.minQuotaRemaining != null) {
      const q = +opts.minQuotaRemaining;
      if (!Number.isFinite(q) || q < 0 || q >= 1) {
        throw Object.assign(new Error('minQuotaRemaining 必须在 0..0.99 之间'), { status: 400 });
      }
      this.data.minQuotaRemaining = q;
    }
    if (opts.maxFailover != null) {
      const f = +opts.maxFailover;
      if (!Number.isFinite(f) || f < 1 || f > 20) {
        throw Object.assign(new Error('maxFailover 必须在 1..20 之间'), { status: 400 });
      }
      this.data.maxFailover = Math.floor(f);
    }
    if (opts.waitTimeoutMs != null) {
      const w = +opts.waitTimeoutMs;
      if (!Number.isFinite(w) || w < 1000 || w > 300000) {
        throw Object.assign(new Error('waitTimeoutMs 必须在 1000..300000 毫秒之间'), { status: 400 });
      }
      this.data.waitTimeoutMs = Math.floor(w);
    }
    if (opts.pruneContext != null) {
      this.data.pruneContext = Boolean(opts.pruneContext);
    }
    if (opts.pruneMaxToolChars != null) {
      const m = +opts.pruneMaxToolChars;
      if (!Number.isFinite(m) || m < 200 || m > 100000) {
        throw Object.assign(new Error('pruneMaxToolChars 必须在 200..100000 之间'), { status: 400 });
      }
      this.data.pruneMaxToolChars = Math.floor(m);
    }
    if (opts.pruneKeepRecentTools != null) {
      const k = +opts.pruneKeepRecentTools;
      if (!Number.isFinite(k) || k < 0 || k > 20) {
        throw Object.assign(new Error('pruneKeepRecentTools 必须在 0..20 之间'), { status: 400 });
      }
      this.data.pruneKeepRecentTools = Math.floor(k);
    }
    const rawMaxCtx = opts.maxContextTokens ?? opts.max_context_tokens;
    if (rawMaxCtx != null) {
      const c = +rawMaxCtx;
      if (!Number.isFinite(c) || (c !== 0 && (c < 8000 || c > 1000000))) {
        throw Object.assign(new Error('maxContextTokens 必须为 0（关闭）或在 8000..1000000 之间'), { status: 400 });
      }
      this.data.maxContextTokens = Math.floor(c);
    }
    if (opts.sessionAffinity !== undefined) {
      this.data.sessionAffinity = Boolean(opts.sessionAffinity);
    }
    if (opts.defaultEffort != null && opts.defaultEffort !== '') {
      const eff = String(opts.defaultEffort).toLowerCase();
      if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(eff)) {
        throw Object.assign(new Error('defaultEffort 必须是 low|medium|high|xhigh|max 之一'), { status: 400 });
      }
      this.data.defaultEffort = eff;
    }
    if (opts.domainBlacklist != null) {
      const list = Array.isArray(opts.domainBlacklist)
        ? opts.domainBlacklist
        : String(opts.domainBlacklist ?? '').split(/[\s,;，；]+/);
      const set = new Set();
      for (const d of list) {
        const norm = normalizeDomain(d);
        if (norm) set.add(norm);
      }
      this.data.domainBlacklist = [...set];
    }
    this.save();
    return {
      strategy: this.data.strategy,
      per_account_concurrency: this.data.perAccountConcurrency,
      min_quota_remaining: this.data.minQuotaRemaining,
      max_failover: this.data.maxFailover,
      wait_timeout_ms: this.data.waitTimeoutMs,
      session_affinity: this.data.sessionAffinity !== false,
      prune_context: this.data.pruneContext,
      prune_max_tool_chars: this.data.pruneMaxToolChars,
      prune_keep_recent_tools: this.data.pruneKeepRecentTools,
      max_context_tokens: this.data.maxContextTokens,
      default_effort: this.data.defaultEffort,
      domain_blacklist: this.data.domainBlacklist,
    };
  }

  /** 对外状态（sessionKey 打码） */
  status(now = Date.now()) {
    const thr = +this.data.minQuotaRemaining;
    const cap = this.data.perAccountConcurrency;
    const gate = upstreamBackoffFor(this);
    const backoff = gate.status(now);
    const blocked = new Map(this.data.accounts.map(a => [a, accountBlockReason(a, now, cap)]));
    const localEligible = [...blocked.values()].filter(reason => reason === null).length;
    // At most one request may check recovery; regular inference remains unavailable until it succeeds.
    const gateReason = backoff.state === 'open' ? null : `upstream_${backoff.state}`;
    const availableCount = gateReason ? 0 : localEligible;
    return {
      strategy: this.data.strategy,
      per_account_concurrency: this.data.perAccountConcurrency,
      min_quota_remaining: this.data.minQuotaRemaining,
      max_failover: this.data.maxFailover,
      wait_timeout_ms: this.data.waitTimeoutMs,
      session_affinity: this.data.sessionAffinity !== false,
      prune_context: this.data.pruneContext,
      prune_max_tool_chars: this.data.pruneMaxToolChars,
      prune_keep_recent_tools: this.data.pruneKeepRecentTools,
      max_context_tokens: this.data.maxContextTokens,
      default_effort: this.data.defaultEffort,
      domain_blacklist: this.data.domainBlacklist,
      total: this.data.accounts.length,
      enabled: this.data.accounts.filter(a => a.enabled).length,
      eligible_now: availableCount,
      valid_pool: availableCount,
      local_eligible_now: localEligible,
      upstream_backoff: backoff,
      waiting_for_upstream: gate.waiting,
      exhausted_pool: this.data.accounts.filter(a => a.exhaustedUntil > now).length,
      next_restore_at: this.nextRestoreAt(now),
      accounts: this.data.accounts.map(a => {
        const sk = a.sessionKey || '';
        const remaining = quotaRemaining(a, now);
        const reason = blocked.get(a) || gateReason;
        const exhausted = a.exhaustedUntil > now;
        const raw5 = a.quota?.windows?.['5h'] ?? null;
        const raw7 = a.quota?.windows?.['7d'] ?? null;
        // 已过 resets_at 的读数属于上一周期：保留原始值供排查，但标记 stale，
        // 不再当作「当前已用 88%」展示或参与低额度判断
        const quota5 = raw5 && windowLive(raw5, now) ? raw5 : null;
        const quota7 = raw7 && windowLive(raw7, now) ? raw7 : null;
        return {
          id: a.id,
          label: a.label,
          source: a.source,
          enabled: a.enabled,
          org: a.org,
          session_key: sk ? '••••' : '',
          inflight: a.inflight,
          capacity: cap,
          has_cf_clearance: hasCfClearance(a),   // 是否持有 CF 通行证（裸 sessionKey 账号最容易被边缘软限流）
          cooldown_remaining_s: Math.max(0, Math.ceil(((a.cooldownUntil || 0) - now) / 1000)),
          exhausted,
          exhausted_until: a.exhaustedUntil || null,
          exhausted_reason: a.exhaustedReason || null,
          exhausted_restore_in_s: exhausted
            ? Math.max(0, Math.ceil((a.exhaustedUntil - now) / 1000)) : 0,
          available: reason === null,
          unavailable_reason: reason,
          pool: exhausted ? 'exhausted' : (!a.enabled ? 'disabled' : (reason ? 'unavailable' : 'valid')),
          auto_disabled: !!a.autoDisabledAt,          // 401/403 连败被自动禁用（60 分钟后自动恢复）
          auto_disabled_at: a.autoDisabledAt || null,
          fail_streak: a.failStreak,
          auth_fail_streak: a.streaks?.auth || 0,     // 登录态连续失败次数（3 次自动禁用）
          ok: a.stats.ok,
          fail: a.stats.fail,
          last_error: a.stats.lastError,
          quota_5h: quota5,
          quota_7d: quota7,
          quota_5h_stale: !!raw5 && !quota5,
          quota_7d_stale: !!raw7 && !quota7,
          quota_5h_last: raw5,
          quota_7d_last: raw7,
          quota_remaining: remaining,                       // 0..1（两窗口取更紧的），null=无数据
          low_quota: remaining != null && thr > 0 && remaining < thr,   // 低于阈值 -> 轮询已切走
          quota_updated_at: a.quota?.updatedAt || null,
          quota_detail: a.quota?.windows ? {
            status: a.quota.type || a.quota.resolved?.status || null,
            representative_claim: a.quota.representativeClaim || null,
            resolved_limit: a.quota.resolved?.limit || null,
            rate_limits: a.quota.rate_limits || null,
            probed: !!a.quota.probedAt,
            windows_raw: a.quota.windows || null,
          } : null,
          tokens_in_est: a.stats.tokensInEst || 0,
          tokens_out_est: a.stats.tokensOutEst || 0,
          created_at: a.createdAt || null,
          last_used_at: a.stats.lastUsedAt || null,
        };
      }),
    };
  }
}

/**
 * 用 sessionKey（或完整 cookie）自动发现 org。
 * 实测 GET /api/organizations 只要 sessionKey 就返回 200。
 */
export async function discoverOrg(sessionKey, base = DEFAULT_BASE, ua = DEFAULT_UA, opts = {}) {
  const cleanBase = String(base || DEFAULT_BASE).replace(/\/+$/, '');
  const cookieHeader = opts?.cookie ? String(opts.cookie) : `sessionKey=${sessionKey}`;
  const r = await undiciFetch(`${cleanBase}/api/organizations`, {
    dispatcher: getSharedDispatcher(),
    headers: {
      cookie: cookieHeader,
      'user-agent': ua,
      accept: 'application/json',
      origin: cleanBase,
      referer: cleanBase + '/',
    },
    signal: AbortSignal.timeout(15000),
  });
  const txt = await r.text();
  if (!r.ok) {
    throw Object.assign(new Error(`discover_org ${r.status}: ${txt.slice(0, 200)}`),
      { status: r.status, kind: r.status === 429 ? 'rate_limit' : 'auth' });
  }
  const arr = JSON.parse(txt);
  const list = Array.isArray(arr) ? arr : (arr.data || []);
  const org = list[0]?.uuid;
  if (!org) throw Object.assign(new Error('no organization returned'), { status: 404 });
  return { org, name: list[0]?.name || '', plan: list[0]?.rate_limit_tier || '' };
}

export { sleep };
