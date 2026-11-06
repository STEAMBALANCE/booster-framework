import type { RelayChannel } from './channel';

/** Generic relay round-trip factory: post {kind:reqKind, requestId, ...payload},
 *  await a {kind:okKind, requestId} reply, resolve pick(reply) or `fallback` on
 *  timeout. Request ids count up from `firstRequestId` (each caller owns a
 *  separate id-space); a fresh self-removing listener per call. Never rejects. */
export function makeRelayCall(ch: RelayChannel, firstRequestId: number) {
  let nextRequestId = firstRequestId;
  return function callRelay<T>(reqKind: string, payload: object, okKind: string, pick: (m: any) => T, fallback: T, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve) => {
      const requestId = nextRequestId++;
      const timer = setTimeout(() => { off(); resolve(fallback); }, timeoutMs);
      const off = ch.onMessage((data) => {
        const m = data as { kind?: string; requestId?: number } | undefined;
        if (m?.kind !== okKind || m?.requestId !== requestId) return;
        clearTimeout(timer);
        off();
        resolve(pick(m));
      });
      ch.post({ kind: reqKind, requestId, ...payload });
    });
  };
}
