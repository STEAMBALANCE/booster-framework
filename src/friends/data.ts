// Relay-side collector of one friend's data: level, account age, library with
// tags and prices. One collection at a time (serial queue); successes are cached
// for 5 minutes; concurrent calls for one friend share one collection; every job
// is capped by its own deadline so a hung Steam call cannot block the queue.
import type { PlayerLink } from '../steam-internals/player-link';
import type { StoreData } from '../steam-internals/library-prices';
import { deriveCurrency } from '../steam-internals/currency-map';
import { nativeWarn } from '../native-warn';
import type { FriendOwnedGame } from './library';
import type { FriendData, FriendDataOutcome, FriendGame, FriendSummary } from './types';

export const FRIEND_DATA_CACHE_TTL_MS = 300_000;
export const FRIEND_DATA_JOB_DEADLINE_MS = 25_000;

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
  loadStoreData(appids: number[], want: { prices: boolean; tags: boolean }): Promise<StoreData>;
  fetchTagNames(): Promise<Map<number, string>>;
  /** Per-job deadline, FRIEND_DATA_JOB_DEADLINE_MS when absent (injectable for tests). */
  jobDeadlineMs?: number;
}

type OkOutcome = Extract<FriendDataOutcome, { ok: true }>;
/** deadlineAt: unix ms after which the caller no longer waits; undefined = no limit. */
interface JobState { deadlineAt: number | undefined }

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

  /** Never rejects. */
  async function collect(friend: FriendSummary): Promise<FriendDataOutcome> {
    try {
      const steamId = friend.steamId;
      const [links, level, owned] = await Promise.all([
        deps.fetchPlayerLinks([steamId]),
        deps.fetchLevel(friend.accountId),
        deps.fetchOwnedGames(steamId),
      ]);
      const tagNames: Record<string, string> = {};
      let currency: string | undefined;
      let games: FriendGame[] = [];
      if (owned.visible && owned.games.length > 0) {
        // Tag names load alongside the store data; a failure only costs the names.
        const namesP = Promise.resolve().then(() => deps.fetchTagNames()).catch(() => new Map<number, string>());
        const [store, names] = await Promise.all([
          deps.loadStoreData(owned.games.map((g) => g.appid), { prices: true, tags: true }),
          namesP,
        ]);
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
      return { ok: true, capturedAt: deps.now(), data };
    } catch (e) {
      return steamError(e);
    }
  }

  /** Races the collection against the job deadline. The abandoned collection
   *  keeps running but its result is dropped (collect never rejects). */
  function withJobDeadline(work: Promise<FriendDataOutcome>): Promise<FriendDataOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<FriendDataOutcome>((resolve) => {
      timer = setTimeout(() => {
        nativeWarn('[sb] friend-data: job deadline exceeded, collection abandoned');
        resolve(fail('sb_collection_timeout'));
      }, jobDeadlineMs);
    });
    return Promise.race([work, expired]).finally(() => clearTimeout(timer));
  }

  /** Never rejects. */
  async function runJob(friend: FriendSummary, job: JobState): Promise<FriendDataOutcome> {
    await acquire();
    try {
      const hit = cached(friend.steamId);
      if (hit) return hit;
      if (job.deadlineAt !== undefined && deps.now() >= job.deadlineAt) return fail('sb_collection_timeout');
      const outcome = await withJobDeadline(collect(friend));
      if (outcome.ok) remember(friend.steamId, outcome);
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
