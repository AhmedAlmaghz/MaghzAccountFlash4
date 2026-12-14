import { traceSend } from './sendTrace';

/**
 * Race a promise against a wall clock — extracted verbatim from chatEngine.ts
 * (D-phase decomposition). On expiry the loser is detached (late rejection
 * swallowed) and `fallback` is returned — the caller proceeds degraded
 * instead of hanging. Real rejections propagate. The timeout is traced +
 * warned with its label so the console tells slow (deadline-hit logged)
 * apart from stuck (nothing logged at all).
 */
export function deadlineOr<T>(p: Promise<T>, ms: number, fallback: T, label = 'op'): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error('__deadline__')), ms);
  });
  // Phase-0: normalize through Promise.resolve — a synchronously-returned
  // value (or a throwing .then access) must degrade through the fallback,
  // never blow up the caller with a TypeError. This was the root cause of
  // the long-failing stall test: the mocked complete() returned a plain
  // object, `p.then` was undefined, and the fallback answer was swallowed.
  const promise = Promise.resolve(p);
  return Promise.race([
    promise.then(
      (v) => { clearTimeout(timer); return v; },
      (e) => { clearTimeout(timer); throw e; },
    ),
    timeout,
  ]).catch((e) => {
    if (e instanceof Error && e.message === '__deadline__') {
      promise.catch(() => { /* detached loser stays unobserved */ });
      console.warn(`[ai] deadline hit: ${label} — proceeding degraded`);
      traceSend(`deadline-hit:${label}`);
      return fallback;
    }
    throw e;
  });
}
