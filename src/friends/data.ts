// Relay-side collector of one friend's data: level, account age, library with
// tags and prices. One collection at a time (serial queue); successes are cached
// for 5 minutes; concurrent calls for one friend share one collection; every job
// is capped by its own deadline so a hung Steam call cannot block the queue.
// Optional stages (links, level, store data, tag names) are bounded inside the
// job: one that runs out of time degrades the answer (fields absent) instead of
// losing it, and a degraded answer is not cached.
import type { PlayerLink } from '../steam-internals/player-link';
import type { StoreData, StoreLoadOptions } from '../steam-internals/library-prices';
import { deriveCurrency } from '../steam-internals/currency-map';
import { nativeWarn } from '../native-warn';
import { bounded, settleWithin } from '../bounded';
import type { FriendOwnedGame } from './library';
import type { FriendData, FriendDataOutcome, FriendGame, FriendSummary } from './types';

export const FRIEND_DATA_CACHE_TTL_MS = 300_000;
export const FRIEND_DATA_JOB_DEADLINE_MS = 25_000;
/** Bound on the player-links / level stage. */
export const FRIEND_PROFILE_TIMEOUT_MS = 10_000;
/** Kept back from the job's stop time so a degraded stage still answers before
 *  it; never more than a quarter of the job. */
const STAGE_MARGIN_MS = 1_500;

const STEAM_ID_RE = /^7656119\d{10}$/;
const STEAM_ERROR_PREFIX = 'sb_steam_error';

export interface FriendDataDeps {
  now(): number;
  isCmConnected(): boolean | undefined;
  isFriendsListReady(): boolean;
  findFriend(id: string): FriendSummary | undefined;
  fetchPlayerLinks(ids: string[]): Promise<Map<string, PlayerLink>>;
  fetchLevel(accountId: number): Promise<number | undefined>;
  fetchOwnedGames(id: string): Promise<{ visible: boolean; games: FriendOwnedGame[] }>;
  /** `opts.timeoutMs`: the store stage's share of the job; past it the loader
   *  returns what already loaded (`timedOut: true`). */
  loadStoreData(appids: number[], want: { prices: boolean; tags: boolean }, opts?: StoreLoadOptions): Promise<StoreData>;
  fetchTagNames(): Promise<Map<number, string>>;
  /** Per-job deadline, FRIEND_DATA_JOB_DEADLINE_MS when absent (injectable for tests). */
  jobDeadlineMs?: number;
}

type OkOutcome = Extract<FriendDataOutcome, { ok: true }>;
/** deadlineAt: unix ms after which the caller no longer waits; undefined = no limit.
 *  onExtend: set while the job runs; re-arms its race after a joining caller
 *  extends deadlineAt. */
interface JobState { deadlineAt: number | undefined; onExtend?: () => void }
/** A running job's window; stopAt() moves when a joining caller extends the deadline. */
interface JobClock { startedAt: number; stopAt(): number }
/** cacheable: false when an optional stage ran out of time or the tag names failed. */
interface Collected { outcome: FriendDataOutcome; cacheable: boolean }

const fail = (code: Exclude<FriendDataOutcome, { ok: true }>['code']): FriendDataOutcome => ({ ok: false, code });

/** Both an `sb_steam_error:`-prefixed failure and any unexpected throw map to
 *  sb_steam_error; the message keeps only the detail after the code. */
function steamError(e: unknown): FriendDataOutcome {
  const raw = e instanceof Error ? e.message : String(e);
  const message = raw.startsWith(STEAM_ERROR_PREFIX) ? raw.slice(STEAM_ERROR_PREFIX.length).replace(/^:\s*/, '') : raw;
  nativeWarn('[sb] friend-data: steam error', { message });
  return { ok: false, code: 'sb_steam_error', message };
}

/** The later of two caller deadlines; undefined (no limit) wins. */
function laterDeadline(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined || b === undefined ? undefined : Math.max(a, b);
}

export function createFriendDataCollector(deps: FriendDataDeps): (steamId: string, deadlineAt?: number) => Promise<FriendDataOutcome> {
  const jobDeadlineMs = deps.jobDeadlineMs ?? FRIEND_DATA_JOB_DEADLINE_MS;
  const cache = new Map<string, OkOutcome>();
  const inFlight = new Map<string, { job: JobState; promise: Promise<FriendDataOutcome> }>();

  // Serial queue: one slot, waiters woken in FIFO order.
  let busy = false;
  const waiters: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (!busy) { busy = true; return Promise.resolve(); }
    return new Promise<void>((resolve) => waiters.push(resolve));
  };
  const release = (): void => {
    const next = waiters.shift();
    if (next) next(); else busy = false;
  };

  function cached(steamId: string): OkOutcome | undefined {
    const hit = cache.get(steamId);
    return hit && deps.now() - hit.capturedAt < FRIEND_DATA_CACHE_TTL_MS ? hit : undefined;
  }

  function remember(steamId: string, outcome: OkOutcome): void {
    const now = deps.now();
    for (const [id, o] of cache) if (now - o.capturedAt >= FRIEND_DATA_CACHE_TTL_MS) cache.delete(id);
    cache.set(steamId, outcome);
  }

  /** Time a stage may still take: up to the job's stop time minus the margin. */
  function stageBudget(clock: JobClock): { leftMs: number; marginMs: number } {
    const stop = clock.stopAt();
    const marginMs = Math.min(STAGE_MARGIN_MS, Math.floor((stop - clock.startedAt) / 4));
    return { leftMs: Math.max(0, stop - marginMs - deps.now()), marginMs };
  }

  /** Never rejects. fetchOwnedGames is the only stage left to the job deadline;
   *  the optional ones degrade on their own bounds. */
  async function collect(friend: FriendSummary, clock: JobClock): Promise<Collected> {
    let cacheable = true;
    const degrade = (): void => { cacheable = false; };
    try {
      const steamId = friend.steamId;
      const profileMs = Math.min(FRIEND_PROFILE_TIMEOUT_MS, stageBudget(clock).leftMs);
      const [links, level, owned] = await Promise.all([
        settleWithin(deps.fetchPlayerLinks([steamId]), profileMs, new Map<string, PlayerLink>(), degrade),
        settleWithin(deps.fetchLevel(friend.accountId), profileMs, undefined, degrade),
        deps.fetchOwnedGames(steamId),
      ]);
      const tagNames: Record<string, string> = {};
      let currency: string | undefined;
      let games: FriendGame[] = [];
      if (owned.visible && owned.games.length > 0) {
        // The loader gets the stage budget and degrades itself; the outer guard
        // (half the margin later) covers a loader that ignores it, still before
        // the job deadline. Tag names load alongside; a failure only costs the names.
        const { leftMs, marginMs } = stageBudget(clock);
        const guardMs = leftMs + Math.floor(marginMs / 2);
        const [store, names] = await Promise.all([
          settleWithin(
            deps.loadStoreData(owned.games.map((g) => g.appid), { prices: true, tags: true }, { timeoutMs: leftMs }),
            guardMs, { prices: new Map(), tags: new Map(), timedOut: true } as StoreData, degrade),
          bounded(Promise.resolve().then(() => deps.fetchTagNames()), guardMs, new Map<number, string>(), degrade),
        ]);
        if (store.timedOut) degrade();
        games = owned.games.map((g) => {
          const out: FriendGame = { ...g };
          const tags = store.tags.get(g.appid);
          if (tags) {
            out.tags = tags;
            for (const id of tags) {
              const name = names.get(id);
              if (name !== undefined) tagNames[String(id)] = name;
            }
          }
          const price = store.prices.get(g.appid);
          if (price) {
            out.price = price;
            if (!currency && price.formattedFinal) currency = deriveCurrency(price.formattedFinal);
          }
          return out;
        });
        // Tags without names (GetTagList failed or timed out) are worth a retry.
        if (names.size === 0 && games.some((g) => (g.tags?.length ?? 0) > 0)) degrade();
      }
      const data: FriendData = {
        steamId,
        accountId: friend.accountId,
        personaName: friend.personaName,
        avatarUrl: friend.avatarUrl,
        level,
        createdAt: links.get(steamId)?.createdAt,
        library: { visible: owned.visible, currency, tagNames, games },
      };
      return { outcome: { ok: true, capturedAt: deps.now(), data }, cacheable };
    } catch (e) {
      return { outcome: steamError(e), cacheable: false };
    }
  }

  /** Races the collection against the job's stop time: the earlier of job start +
   *  jobDeadlineMs and the caller deadline, re-armed when a joining caller extends
   *  the deadline. The abandoned collection keeps running but its result is
   *  dropped (collect never rejects). */
  function withJobDeadline(job: JobState, run: (clock: JobClock) => Promise<Collected>): Promise<Collected> {
    const startedAt = deps.now();
    const hardStop = startedAt + jobDeadlineMs;
    const clock: JobClock = {
      startedAt,
      stopAt: () => (job.deadlineAt === undefined ? hardStop : Math.min(hardStop, job.deadlineAt)),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expire!: () => void;
    const expired = new Promise<Collected>((resolve) => {
      expire = () => {
        nativeWarn('[sb] friend-data: job deadline exceeded, collection abandoned');
        resolve({ outcome: fail('sb_collection_timeout'), cacheable: false });
      };
    });
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(expire, Math.max(0, clock.stopAt() - deps.now()));
    };
    arm();
    job.onExtend = arm;
    return Promise.race([run(clock), expired]).finally(() => {
      clearTimeout(timer);
      job.onExtend = undefined;
    });
  }

  /** Never rejects. */
  async function runJob(friend: FriendSummary, job: JobState): Promise<FriendDataOutcome> {
    await acquire();
    try {
      const hit = cached(friend.steamId);
      if (hit) return hit;
      if (job.deadlineAt !== undefined && deps.now() >= job.deadlineAt) return fail('sb_collection_timeout');
      const { outcome, cacheable } = await withJobDeadline(job, (clock) => collect(friend, clock));
      if (outcome.ok) {
        if (cacheable) remember(friend.steamId, outcome);
        else nativeWarn('[sb] friend-data: degraded result, not cached');
      }
      return outcome;
    } catch (e) {
      return steamError(e);
    } finally {
      release();
    }
  }

  return (steamId: string, deadlineAt?: number): Promise<FriendDataOutcome> => {
    try {
      if (typeof steamId !== 'string' || !STEAM_ID_RE.test(steamId)) return Promise.resolve(fail('sb_invalid_steam_id'));
      if (deps.isCmConnected() === false || !deps.isFriendsListReady()) return Promise.resolve(fail('sb_steam_offline'));
      const friend = deps.findFriend(steamId);
      if (!friend) return Promise.resolve(fail('sb_not_a_friend'));
      const hit = cached(steamId);
      if (hit) return Promise.resolve(hit);
      const running = inFlight.get(steamId);
      if (running) {
        // A later caller must not be refused just because the first one gave up.
        running.job.deadlineAt = laterDeadline(running.job.deadlineAt, deadlineAt);
        running.job.onExtend?.();
        return running.promise;
      }
      const job: JobState = { deadlineAt };
      const entry = { job, promise: runJob(friend, job) };
      inFlight.set(steamId, entry);
      void entry.promise.then(() => { if (inFlight.get(steamId) === entry) inFlight.delete(steamId); });
      return entry.promise;
    } catch (e) {
      return Promise.resolve(steamError(e));
    }
  };
}
