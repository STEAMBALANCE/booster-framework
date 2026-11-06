// Time bounds for Steam calls that may never settle. The loser of each race is
// abandoned, never cancelled (Steam calls are not cancelable); the timer is
// always cleared so a settled race leaves nothing behind.

/** Settles like `p` when it settles within `ms` (a rejection passes through);
 *  otherwise resolves `fallback` and calls `onTimeout`. A budget <= 0 still lets
 *  an already-settled `p` win. */
export function settleWithin<T, F = T>(p: Promise<T>, ms: number, fallback: F, onTimeout?: () => void): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<F>((resolve) => {
    timer = setTimeout(() => { onTimeout?.(); resolve(fallback); }, Math.max(0, ms));
  });
  return Promise.race([p, expired]).finally(() => clearTimeout(timer));
}

/** Never rejects: resolves `fallback` when `p` rejects or outlives `ms`
 *  (`onTimeout` fires only for the latter). */
export function bounded<T, F = T>(p: Promise<T>, ms: number, fallback: F, onTimeout?: () => void): Promise<T | F> {
  return settleWithin(p.catch((): T | F => fallback), ms, fallback, onTimeout);
}
