import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const BACKOFF_MS = [15_000, 30_000, 60_000, 120_000];
const PROBE_RETRY_MS = 5_000;
// Pending clients hold parsed request bodies. Bound their number and stagger release after recovery.
const MAX_WAITING_REQUESTS = 8;
const RECOVERY_SPACING_MS = 250;
const gates = new WeakMap();

// Retry-After is either delta-seconds or an HTTP date, not a local quota timestamp.
export function parseRetryAfter(value, now = Date.now()) {
  const text = typeof value === 'string' ? value.trim() : '';
  const until = /^\d+$/.test(text) ? now + Number(text) * 1000
    : /[a-z]{3}.*\d{2}:\d{2}:\d{2}/i.test(text) ? Date.parse(text) : NaN;
  return Number.isSafeInteger(until) && Math.abs(until) <= 8.64e15 ? Math.max(now, until) : undefined;
}

export function retryAfterSeconds(retryAt, now = Date.now()) {
  return Number.isFinite(retryAt) ? Math.max(1, Math.ceil((retryAt - now) / 1000)) : undefined;
}

export function upstreamBackoffFile(accountsFile, port) {
  return `${accountsFile}.upstream-backoff-${port}.json`;
}

// A generic 429 does not identify its scope. Pause this pool's inference traffic;
// after the pause, use one incoming request (no background traffic) to check recovery.
export class UpstreamBackoff {
  #retryAt = 0;
  #level = 0;
  #probe = null;
  #file;
  #waiters = new Set();
  #wakeTimer;
  #nextQueuedAt = 0;

  constructor(file = null) {
    this.#file = file;
    if (!file) return;
    try {
      const { version, level, retryAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (version !== 1 || !Number.isInteger(level) || level < 0 || level > BACKOFF_MS.length ||
          !Number.isSafeInteger(retryAt) || retryAt < 0 || retryAt > 8.64e15 ||
          (level === 0) !== (retryAt === 0)) throw new Error('invalid backoff state');
      this.#level = level;
      this.#retryAt = retryAt;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // An unreadable state is not evidence that the upstream is open.
        this.#level = BACKOFF_MS.length;
        this.#retryAt = Date.now() + BACKOFF_MS.at(-1);
        console.warn('[pool] could not restore upstream backoff:', error.code || error.message);
      }
    }
  }

  #save() {
    if (!this.#file) return;
    const tmp = `${this.#file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, level: this.#level, retryAt: this.#retryAt }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, this.#file);
    } catch (error) {
      console.warn('[pool] could not persist upstream backoff:', error.code || error.message);
      try { fs.unlinkSync(tmp); } catch { /* No temporary file to clean up. */ }
    }
  }

  status(now = Date.now()) {
    if (this.#retryAt > now) return { state: 'backoff', retry_at: this.#retryAt };
    if (this.#probe) return { state: 'probing', retry_at: null };
    if (this.#level) return { state: 'awaiting_probe', retry_at: null };
    return { state: 'open', retry_at: null };
  }

  #blocked(now) {
    return Object.assign(new Error('upstream rate limit backoff active'), {
      code: 'UPSTREAM_RATE_BACKOFF', status: 429, kind: 'rate_limit', retryable: false,
      retryAt: this.#retryAt > now ? this.#retryAt : now + PROBE_RETRY_MS,
    });
  }

  check(probe = null, now = Date.now()) {
    if (this.#retryAt > now || (this.#probe && this.#probe !== probe)) throw this.#blocked(now);
  }

  get waiting() { return this.#waiters.size; }

  // Reserve the one recovery probe before borrowing an account. No timer sends upstream traffic.
  async waitForAdmission(signal, deadline) {
    signal?.throwIfAborted();
    const now = Date.now();
    if (!this.waiting && this.#retryAt <= now && !this.#probe) return this.admit(null, now);
    if (deadline <= now || this.#retryAt > deadline || this.waiting >= MAX_WAITING_REQUESTS) throw this.#blocked(now);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#waiters.delete(entry);
        reject(signal.reason);
        this.#drain();
      };
      const entry = { deadline, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
      this.#waiters.add(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#drain();
    });
  }

  #drain() {
    clearTimeout(this.#wakeTimer);
    this.#wakeTimer = null;
    if (!this.waiting) return;
    const now = Date.now();
    let nextWake = Infinity;
    for (const entry of this.#waiters) {
      if (entry.deadline < now || this.#retryAt > entry.deadline) {
        this.#waiters.delete(entry);
        entry.cleanup();
        entry.reject(this.#blocked(now));
      }
    }
    if (!this.waiting) return;
    if (!this.#probe) {
      const nextAdmission = Math.max(this.#retryAt, this.#nextQueuedAt);
      if (nextAdmission > now) nextWake = Math.min(nextWake, nextAdmission);
      else {
        const [first] = this.#waiters;
        this.#waiters.delete(first);
        first.cleanup();
        first.resolve(this.admit(null, now));
        this.#nextQueuedAt = now + RECOVERY_SPACING_MS;
        if (!this.#probe) nextWake = Math.min(nextWake, this.#nextQueuedAt);
      }
    }
    for (const entry of this.#waiters) {
      if (entry.deadline <= now) {
        this.#waiters.delete(entry);
        entry.cleanup();
        entry.reject(this.#blocked(now));
      } else {
        nextWake = Math.min(nextWake, entry.deadline);
      }
    }
    if (this.waiting && Number.isFinite(nextWake)) {
      this.#wakeTimer = setTimeout(() => this.#drain(), Math.min(2_147_483_647, Math.max(1, nextWake - now)));
    }
  }

  admit(probe = null, now = Date.now()) {
    this.check(probe, now);
    if (this.#level && !this.#probe) this.#probe = Symbol('rate limit recovery');
    return this.#probe;
  }

  limited(upstreamRetryAt, now = Date.now()) {
    const previousDeadline = this.#retryAt;
    const newWindow = previousDeadline <= now;
    if (newWindow) this.#level = Math.min(this.#level + 1, BACKOFF_MS.length);
    // Simultaneous failures already in flight do not escalate the ladder. A real
    // upstream deadline can extend it, but a shorter one never cancels it.
    if (newWindow || upstreamRetryAt != null) {
      const retryAt = upstreamRetryAt ?? (now + BACKOFF_MS[this.#level - 1]);
      this.#retryAt = Math.max(this.#retryAt, retryAt, now + 1000);
    }
    this.#probe = null;
    if (this.#retryAt !== previousDeadline) this.#save();
    this.#drain();
    return this.#retryAt;
  }

  recovered(probe) {
    if (!probe || this.#probe !== probe) return;
    this.#level = 0;
    this.#retryAt = 0;
    this.#probe = null;
    this.#save();
    this.#drain();
  }

  abandon(probe) {
    if (probe && this.#probe === probe) {
      this.#probe = null;
      this.#drain();
    }
  }
}

// Quota lookups do not own an inference slot; their failures must not release one.
export function recordUpstreamRateLimit(pool, backoff, acct, error, { probe = false } = {}) {
  const now = Date.now();
  const resetsAt = error.resetsAt > now && error.resetsAt <= 8.64e15 ? error.resetsAt : undefined;
  error.resetsAt = resetsAt;
  const retryAt = error.kind !== 'concurrency' && !resetsAt ? backoff.limited(error.upstreamRetryAt, now) : 0;
  const cooldown = pool.fail(acct, error.kind, error.message, {
    resetsAt, reason: error.reason, retryAfterUntil: error.upstreamRetryAt, probe,
  });
  error.retryAt = retryAt || (now + cooldown);
}

export function upstreamBackoffFor(pool, file = null) {
  let gate = gates.get(pool);
  if (!gate) gates.set(pool, gate = new UpstreamBackoff(file));
  return gate;
}
