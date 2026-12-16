import {
  POPUP_ID_RE,
  POPUP_HTML_MAX_BYTES,
  type RelayMessage,
  type AttachPopupRequest,
  type PopupShowRequest,
  type PopupHideRequest,
  type PopupToggleRequest,
  type PopupDestroyRequest,
  type PopupPostMessageRequest,
  type NavigateRequest,
} from './protocol';
import type { ScopeApi } from '../api/scope';
import { nativeWarn } from '../native-warn';
import {
  installUserChangeListener as installPushUserChangeListener,
  handleRequestSnapshot,
  handleGetUserAccountSettings,
  handleGetUserCountry,
  handleGetUserLanguage,
} from './user-data';
import {
  createChromelessPopup,
  POPUP_TEMPLATE_WAIT_MS,
  waitForPopupTemplate,
} from './popup-factory';
import { destroyPopup } from './popup-lifecycle';
import { createMenuItemsManager } from './menu-items';
import type { SteamPopupParams } from './popup-types';
import { makeWindowHandlers, type WindowTracking } from './window-handlers';
import {
  setExternalWindowMwbmStore,
  setupExternalWindowRelay,
  teardownExternalWindowRelay,
} from './external-window';
import { createBridge, createTokenBridge } from '../bridge';
import type { SecContext } from '../sec';
import { createRelayChannel, isTagged, type RelayPoster } from './channel';
import { handleActivateProductKey } from './key-activation';
import { handleGetMachineId } from './machine-id';
import { handleGetOwnedGames } from './owned-games';
import { handleGetFriends, handleGetFriendData } from '../friends/relay';
import { handleGetInventory } from './inventory';
import { handleGetAccountLevel } from './account-level';
import { handleGetAccountCreated } from './account-created';
import { handleGetParentalState } from './parental';
import { handleGetAvatar, handleGetAvatarUrl } from './avatar';
import { installTabMemoryGuard, uninstallTabMemoryGuard } from './tab-memory-guard';

/** Splits a `createPluginUi`-prefixed popupId (`<pluginId>__<userId>`) into
 *  its owner and the user-facing key. Returns null for un-prefixed ids
 *  (legacy / framework-internal) — those are not ownership-gated. */
function splitPopupId(popupId: string): { owner: string; userKey: string } | null {
  const i = popupId.indexOf('__');
  if (i <= 0) return null;
  return { owner: popupId.slice(0, i), userKey: popupId.slice(i + 2) };
}

declare global {
  interface SteamClientShape {
    User?: {
      GetLoginUsers?: () => Promise<Array<{
        accountName: string;
        personaName?: string;
        avatarUrl?: string;
        rememberPassword?: boolean;
        hasPin?: boolean;
      }>>;
      GetIPCountry?: () => Promise<string>;
      RegisterForCurrentUserChanges?: (
        cb: (info: {
          strAccountName?: string;
          strSteamID?: string;
          strFamilyGroupID?: string;
          strAccountBalance?: string;
          strAccountBalancePending?: string;
          strClientInstanceID?: string;
          bIsLimited?: boolean;
          bIsOfflineMode?: boolean;
          bSupportAlertActive?: boolean;
          bSupportPopupMessage?: boolean;
          bSupportAckOnlyMessages?: boolean;
          bPromptToChangePassword?: boolean;
          bHWSurveyPending?: boolean;
          NotificationCounts?: Record<string, number>;
        }) => void,
      ) => { unregister: () => void } | undefined;
      // ↑ may return undefined on early-boot; spec handles via reg?.unregister
    };
    Settings?: {
      GetAccountSettings?: () => Promise<{
        strEmail?: string;
        bEmailValidated?: boolean;
        bHasAnyVACBans?: boolean;
        bHasTwoFactor?: boolean;
        eSteamGuardState?: number;
        rtSteamGuardEnableTime?: number;
        bSaveAccountCredentials?: boolean;
      }>;
      GetCurrentLanguage?: () => Promise<string>;
    };
    SharedConnection?: {
      AllocateSharedConnection?: () => Promise<number>;
      SendMsgAndAwaitBinaryResponse?: (handle: number, msgBase64: string) => Promise<ArrayBuffer | Uint8Array>;
      Close?: (handle: number) => void;
    };
  }
  interface Window {
    SteamClient?: SteamClientShape;
    MainWindowBrowserManager?: { ShowURL?: (url: string) => void; LoadURL: (url: string) => void; m_tabbedBrowserStore?: any };
    g_PopupManager?: SteamPopupManager;
    __sb_relay_started?: boolean;
    __sb_relay_teardown?: () => void;
  }
}

// SteamPopupParams shape — eCreationFlags computed by popup-factory.ts via
// buildAttachPopupFlags (default STEAM_DROPDOWN_FLAGS = 4538634).
// Imported from popup-types.ts — shared across relay modules.

interface PopupSteamWindow {
  Window?: {
    SetHideOnClose?: (on: boolean) => void;
    HideWindow?: () => void;
    ShowWindow?: () => void;
    BringToFront?: () => void;
    MoveTo?: (x: number, y: number, scale?: number) => void;
    ResizeTo?: (w: number, h: number, scale?: number) => void;
    SetKeyFocus?: (on: boolean) => void;
    Close?: () => void;
  };
}

type SteamPopupWindow = Window & {
  SteamClient?: PopupSteamWindow;
  document: Document;
  closed: boolean;
};

// Shape of one entry in `g_PopupManager.m_mapPopups`. Steam's actual class is
// minified `m extends i.Ad` — we type the slots we touch and leave the rest
// implicit. `m_callbacks` is the recipe for hooking onCreate / etc. without
// React; `Show()` triggers Steam's internal `T.CreatePopup` which allocates
// the native CEF popup and assigns `m_popup`.
interface SteamPopupInstance {
  m_popup?: SteamPopupWindow | null;
  m_bCreated?: boolean;
  m_callbacks?: {
    onCreate?: (popupWin: SteamPopupWindow, element: unknown) => void;
    updateParamsBeforeShow?: (params: SteamPopupParams) => SteamPopupParams;
  };
  Show: (mode?: number | boolean) => void;
  Close?: () => void;
  BIsVisible?: () => boolean;
  BIsClosed?: () => boolean;
}

interface SteamPopupManager {
  m_mapPopups: Map<string, SteamPopupInstance>;
}

interface PopupEntry {
  popup: SteamPopupInstance;
  win: SteamPopupWindow;
  visible: boolean;
  width: number;
  height: number;
  hideOnBlur: boolean;
  // Handle returned by scope.setInterval — kept here so handlePopupDestroy
  // (and the reuse-path failure branch) can stop the poll BEFORE scope
  // abort. On scope abort, the scope's own cleanup also clears it
  // (idempotent — clearInterval on a stale handle is safe).
  blurPollHandle: number | null;
  // Wall-clock-ish (perf.now()) of the last show or hide. Read by
  // handlePopupToggle to enforce SB_POPUP_GATE_MS — relay-side debounce
  // that consumes rapid second toggles without acting on them.
  lastStateChangeAt: number;
}

/** Id reserved synchronously by handleAttachPopup while its async template
 *  wait is in flight. The reservation is what keeps a second attach or an
 *  open-window from claiming the same id during the cold-start wait. */
interface PendingAttach {
  cancelled: boolean;
}

// 150ms matches Steam's own dropdown dismiss responsiveness — fast enough that
// outside-click feels instant, slow enough that the poll itself is invisible
// in CPU usage. Set against the popup's own document.hasFocus() (NOT the
// SharedJSContext document, which would always test true).
const BLUR_POLL_MS = 150;

declare const __SB_PRODUCTION__: boolean;

/** Toggle gate window in ms. Defaults to 250 (Steam-native dropdown
 *  responsiveness). `SB_POPUP_GATE_MS=0` disables the gate (used in
 *  bun tests with deterministic performance.now mocks). */
function getGateMs(): number {
  if (typeof __SB_PRODUCTION__ !== 'undefined' && __SB_PRODUCTION__) return 250;
  if (typeof process === 'undefined') return 250;
  const raw = process.env['SB_POPUP_GATE_MS'];
  if (raw === undefined || raw === '') return 250;
  const env = Number(raw);
  return Number.isFinite(env) && env >= 0 ? env : 250;
}

/** Positive-integer env override for bounded readiness polls. Tests use it to
 *  shorten waits without fake timers. */
function envPositiveInt(name: string, fallback: number): number {
  if (typeof process === 'undefined') return fallback;
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Returns a teardown function that aborts the scope, destroys outstanding
 *  popups, closes the relay channel and clears the per-Window guard.
 *  Idempotent — calling twice is a no-op.
 *
 *  `scope` is owned by the caller (bootstrap creates it). On teardown the
 *  scope is `_abort()`-ed; this is what removes the BC listener, clears
 *  blur-poll setInterval'ы, and cancels any other scope-tracked async.
 *
 *  `sec` is the parsed _sec context from `readAndConsumeSec()` (A4). When
 *  `sec.frameworkToken` is set, the relay's native bridge is token-bound
 *  to the framework identity so external-window native ops (setNativeWindowTitle,
 *  injectTabTitleOverride, etc.) are attributed correctly by the router (A6). */
export function startRelay(scope: ScopeApi, sec?: SecContext): () => void {
  if (window.__sb_relay_started) return () => {};
  window.__sb_relay_started = true;

  // Initial teardown placeholder — installed BEFORE any code below that
  // could throw (MWBM access, etc). Without this, a
  // throw between `__sb_relay_started = true` and the final teardown
  // assignment would leave `__sb_relay_started=true` with no teardown
  // function on `window`, so the next bootstrap couldn't tear down
  // orphan resources. The closure variables (`bc`, `popups`, `scope`)
  // are captured by reference — the placeholder reads whatever's been
  // set up so far and performs best-effort cleanup. Replaced at the
  // bottom of this function with the full teardown once construction
  // succeeds.
  const initialTeardown = (): void => {
    try { scope._abort(); } catch { /* swallow */ }
    window.__sb_relay_started = false;
    if (window.__sb_relay_teardown === initialTeardown) {
      window.__sb_relay_teardown = undefined;
    }
  };
  window.__sb_relay_teardown = initialTeardown;

  // Authenticated relay channel. Outbound SharedToMain replies/events are
  // tagged with the per-launch secret (via `post`); inbound MainToShared is
  // dropped unless tagged (auth check in the listener below). `relaySecret`
  // undefined ⇒ untagged passthrough (tests / pre-secret injector).
  const relaySecret = sec?.relaySecret;
  const ch = createRelayChannel(relaySecret);
  const bc = ch.raw;
  // Tagging poster: passed to every SharedToMain sub-handler so its replies
  // carry the secret. The closure's own posts go through `post` too.
  const post = (m: object): void => ch.post(m);
  const poster: RelayPoster = { postMessage: (m) => ch.post(m as object) };
  // popupId ownership: full popupId → owning pluginId (the `<pluginId>__`
  // prefix). Keyed by the FULL popupId — suffix-keying (`userKey` alone)
  // let pluginA squat common suffixes (e.g. `__main`, `__menu`) and deny
  // pluginB's legitimate `pluginB__main` attach (cross-plugin DoS). With
  // full-id keying, `pluginA__main` and `pluginB__main` are independent
  // entries; only a forged second claim on the SAME full id is rejected.
  // Un-prefixed ids are not gated (see splitPopupId).
  const popupOwners = new Map<string, string>();
  function ownershipConflict(popupId: string): boolean {
    const s = splitPopupId(popupId);
    if (!s) return false;
    const cur = popupOwners.get(popupId);
    return cur !== undefined && cur !== s.owner;
  }
  function claimOwnership(popupId: string): void {
    const s = splitPopupId(popupId);
    if (s && !popupOwners.has(popupId)) popupOwners.set(popupId, s.owner);
  }
  function releaseOwnership(popupId: string): void {
    const s = splitPopupId(popupId);
    if (s && popupOwners.get(popupId) === s.owner) popupOwners.delete(popupId);
  }
  // Singleton map keyed by popupId. Re-attach with the same id reuses the
  // existing native window — refusing to allocate a second native popup is
  // the *whole point* of the attach-once / toggle-many model. Spawning a
  // new popup per attach quickly accumulates orphan native windows on rapid
  // steambooster restarts (we shipped 11 of them before this fix landed).
  const popups = new Map<string, PopupEntry>();
  // Per-window tracking — shared with makeWindowHandlers so attach-popup's
  // idTaken can also see open windows (single-namespace: one id at a time).
  const windows = new Map<string, WindowTracking>();
  // Ids reserved by attach-popup requests that are waiting for the cold-start
  // contextmenu pool. Without this, a second attach (or an open-window) that
  // arrives during the wait sees no entry in popups/windows and claims the id
  // too, producing duplicate native popups.
  const pendingAttaches = new Map<string, PendingAttach>();
  const winHandlers = makeWindowHandlers({
    bc: poster, scope, popups, windows, pendingAttaches, relaySecret,
  });
  // Custom top-nav supernav menu items (store / library / community / …).
  // Injected + kept alive here because the supernav popup DOM is reachable only
  // from the SharedJSContext (via g_PopupManager). Click navigates the main window.
  const menuItems = createMenuItemsManager({ post, scope });
  // Set when teardown begins so a microtask-deferred attach (see
  // handleAttachPopup) skips its setup if the relay is being torn down.
  // Without this, an attach in flight at teardown time would create an
  // orphan Steam popup that's never closed (no entry in `popups`).
  let tornDown = false;

  scope.listen<MessageEvent>(bc, 'message', (ev) => {
    const msg = ev.data as RelayMessage;
    if (!msg || typeof msg !== 'object') return;
    // Inbound auth: drop untagged/mistagged MainToShared. The two untrusted
    // tabbed-shell carve-out kinds (external-window-native-title-request /
    // -state-request) are NOT handled here — they go to the external-window
    // listener which accepts them untagged — so this blanket drop is safe.
    if (!isTagged(msg, relaySecret)) return;
    switch (msg.kind) {
      case 'attach-popup':
        handleAttachPopup(msg);
        break;
      case 'popup-show':
        handlePopupShow(msg);
        break;
      case 'popup-hide':
        handlePopupHide(msg);
        break;
      case 'popup-toggle':
        handlePopupToggle(msg);
        break;
      case 'popup-destroy':
        handlePopupDestroy(msg);
        break;
      case 'popup-postMessage':
        handlePopupPost(msg);
        break;
      case 'navigate':
        handleNavigate(msg);
        break;
      case 'add-menu-item':
        menuItems.handleAdd(msg);
        break;
      case 'remove-menu-item':
        menuItems.handleRemove(msg);
        break;
      case 'request-snapshot':
        handleRequestSnapshot(poster);
        break;
      case 'get-user-account-settings':
        void handleGetUserAccountSettings(msg, poster);
        break;
      case 'get-user-country':
        void handleGetUserCountry(msg, poster);
        break;
      case 'get-user-language':
        void handleGetUserLanguage(msg, poster);
        break;
      case 'activate-product-key':
        void handleActivateProductKey(msg, poster);
        break;
      case 'get-machine-id':
        void handleGetMachineId(msg, poster);
        break;
      case 'get-owned-games':
        void handleGetOwnedGames(msg, poster);
        break;
      case 'get-friends':
        handleGetFriends(msg, poster);
        break;
      case 'get-friend-data':
        void handleGetFriendData(msg, poster);
        break;
      case 'get-inventory':
        void handleGetInventory(msg, poster);
        break;
      case 'get-account-created':
        void handleGetAccountCreated(msg, poster);
        break;
      case 'get-account-level':
        void handleGetAccountLevel(msg, poster);
        break;
      case 'get-parental-state':
        void handleGetParentalState(msg, poster);
        break;
      case 'get-avatar':
        void handleGetAvatar(msg, poster);
        break;
      case 'get-avatar-url':
        handleGetAvatarUrl(msg, poster);
        break;
      case 'open-window':         winHandlers.handleOpenWindow(msg); break;
      case 'window-show':         winHandlers.handleShow(msg); break;
      case 'window-hide':         winHandlers.handleHide(msg); break;
      case 'window-close':        winHandlers.handleClose(msg); break;
      case 'window-bring':        winHandlers.handleBring(msg); break;
      case 'window-postMessage':  winHandlers.handlePostMessage(msg); break;
      // window-user-close is SharedToMain (wrapper iframe → relay), not
      // MainToShared — cast keeps narrowing local to this case.
      case 'window-user-close':
        winHandlers.handleUserClose(msg as unknown as Parameters<typeof winHandlers.handleUserClose>[0]);
        break;
      default:
        break; // shared->main responses + window-set-title (wrapper-direct); relay ignores
    }
  });

  // Install the push-based user-data listener after the BC subscription is up.
  // It broadcasts `user-snapshot` on every relevant change. Wiring the BC
  // handler first means main shell listeners (and re-injected relays) see
  // broadcasts from the very first callback.
  installPushUserChangeListener(scope, poster);

  // Single relay-side bridge instance for external-window relay.
  // `createBridge()` registers its promise resolver under the per-launch
  // secret name from `sec.resolverName` (falling back to `window.__sb_resolve`
  // only when no name is set); either way the underlying `pending` map and
  // `nextId` counter are module-level — multiple createBridge() calls are
  // functionally idempotent.
  //
  // Bind to the framework token (A4 step 3b) so native-attributed ops
  // (setNativeWindowTitle, injectTabTitleOverride, etc.) carry the framework
  // identity in their IPC envelope, enabling router enforcement in A6.
  const baseRelayBridge = createBridge(undefined, { resolverName: sec?.resolverName });
  const relayBridge = sec?.frameworkToken
    ? createTokenBridge(baseRelayBridge, sec.frameworkToken, 'booster-framework')
    : baseRelayBridge;

  // Wire external-window relay: subscribes to MWBM store changes and
  // handles open/setUrl/close/native-title BC messages from main shell.
  // MWBM is available only in SharedJSContext — this is the right place.
  // On a cold start the store can lag the relay bootstrap, so install the
  // listener immediately and attach the store when MWBM becomes ready.
  const initialMwbmStore = (window as any).MainWindowBrowserManager?.m_tabbedBrowserStore;
  setupExternalWindowRelay({
    bcChannel: bc,
    mwbmStore: initialMwbmStore,
    bridge: relayBridge,
    relaySecret,
  });
  if (!initialMwbmStore) {
    (function installExternalWindowStoreWhenReady(): void {
      const POLL_MS = envPositiveInt('SB_EXTERNAL_WINDOW_POLL_MS', 500);
      const MAX_MS = envPositiveInt('SB_EXTERNAL_WINDOW_POLL_MAX_MS', 15000);
      let waited = 0;
      const tryOnce = (): boolean => {
        const store = (window as any).MainWindowBrowserManager?.m_tabbedBrowserStore;
        if (!store) return false;
        setExternalWindowMwbmStore(store);
        return true;
      };
      if (tryOnce()) return;
      const tick = (): void => {
        if (tryOnce()) return;
        waited += POLL_MS;
        if (waited >= MAX_MS) {
          console.warn('[booster-relay] MWBM store never appeared; external-window open/setUrl disabled');
          return;
        }
        scope.setTimeout(tick, POLL_MS);
      };
      scope.setTimeout(tick, POLL_MS);
    })();
  }

  // Install the tab-memory guard as soon as MWBM is ready. handleNavigate also
  // installs it (supernav path), but the store-nav catalog button navigates via
  // location.assign in the store context — that never reaches the relay, so its
  // tab clobber is only prevented if the guard is already in place. Poll until
  // MWBM.GetTabForURL exists (it may lag bootstrap). Bounded; scope-cancelled.
  (function installTabGuardWhenReady(): void {
    const POLL_MS = envPositiveInt('SB_TAB_GUARD_POLL_MS', 500);
    const MAX_MS = envPositiveInt('SB_TAB_GUARD_POLL_MAX_MS', 15000);
    let waited = 0;
    const tryOnce = (): boolean => {
      const mwbm = (window as unknown as { MainWindowBrowserManager?: { GetTabForURL?: unknown } }).MainWindowBrowserManager;
      if (mwbm && typeof mwbm.GetTabForURL === 'function') { installTabMemoryGuard(mwbm as never); return true; }
      return false;
    };
    if (tryOnce()) return;
    const tick = (): void => {
      if (tryOnce()) return;
      waited += POLL_MS;
      if (waited >= MAX_MS) return;
      scope.setTimeout(tick, POLL_MS);
    };
    scope.setTimeout(tick, POLL_MS);
  })();

  function showPopupNative(entry: PopupEntry, popupId: string, x: number, y: number): void {
    if (entry.visible) return;
    const sc = entry.win.SteamClient?.Window;
    // Display-scale compensation: Steam's MoveTo/ResizeTo take a 3rd
    // `scale` arg that maps logical (CSS) coords to device coords. Steam's
    // own contextmenu code passes `parentWin.devicePixelRatio` (search for
    // `flScaleToTargetMonitor??this.parentWin?.devicePixelRatio` in
    // library.js) — we mirror that. On a 125% Windows display
    // devicePixelRatio is 1.25; passing scale=1 would shrink our popup to
    // 80% (e.g. 320 -> 256) as caller-visible CSS pixels because Steam
    // would interpret the input as device pixels and downscale to logical.
    const dpr = window.devicePixelRatio || 1;
    try { sc?.MoveTo?.(Math.round(x), Math.round(y), dpr); } catch { /* */ }
    try { sc?.ResizeTo?.(entry.width, entry.height, dpr); } catch { /* */ }
    try { sc?.ShowWindow?.(); } catch { /* */ }
    try { sc?.BringToFront?.(); } catch { /* */ }
    // SetKeyFocus pre-empts the blur-poll: without focus, the next 150ms
    // poll sees document.hasFocus()=false (because the user's click landed
    // on the trigger button in the parent window, not the popup) and
    // hidePopupNative fires immediately. Giving the popup keyboard focus
    // on show means the first poll passes; only a real "click outside"
    // moves focus back to the parent window, which is exactly the
    // dismiss signal we want.
    try { sc?.SetKeyFocus?.(true); } catch { /* */ }
    entry.lastStateChangeAt = performance.now();
    entry.visible = true;
    post({ kind: 'popup-show-event', popupId });
  }

  function hidePopupNative(entry: PopupEntry, popupId: string, emitEvent: boolean): void {
    if (!entry.visible) return;
    const sc = entry.win.SteamClient?.Window;
    try { sc?.HideWindow?.(); } catch { /* */ }
    entry.visible = false;
    entry.lastStateChangeAt = performance.now();
    if (emitEvent) {
      post({ kind: 'popup-hide-event', popupId });
    }
  }

  /** Idempotent reuse fast-path: if a popup with this id already exists (a
   *  re-inject in the same Steam JS context), update its content and reply OK
   *  without spawning a new native window. Called both before deferring the
   *  attach and again after the async template wait — a popup may appear while
   *  the attach was waiting.
   *
   *  Returns true when the request was fully handled (success or reuse-failure
   *  error); false when there is no live popup for this id. */
  function reuseLivePopup(msg: AttachPopupRequest): boolean {
    // Two liveness checks — Steam's Popup-instance flag (`BIsClosed`) and the
    // underlying Window's own `closed` property. They can disagree: an
    // externally-destroyed CEF window (GPU process restart, OOM-recovery)
    // flips Window.closed to true without going through Steam's Popup.Close
    // path, so BIsClosed stays false. If we trusted only BIsClosed, we'd
    // `document.write` into a dead window and silently no-op all subsequent
    // shows.
    const existing = popups.get(msg.popupId);
    if (!existing || existing.popup.BIsClosed?.() || existing.win.closed) return false;

    // Reuse fast-path: update content inline without re-running CEF warmup.
    let rewriteOk = false;
    try {
      existing.win.document.open();
      existing.win.document.write(msg.html);
      existing.win.document.close();
      rewriteOk = true;
    } catch (e) {
      nativeWarn('reuse path: document.write threw', { popupId: msg.popupId, error: String(e) });
    }
    if (!rewriteOk) {
      // Reused window's document is unrecoverable — drop the entry so the
      // next attach builds a fresh popup, and surface the error now instead
      // of letting the caller's `await` resolve happily and then break on the
      // next show.
      if (existing.blurPollHandle !== null) clearInterval(existing.blurPollHandle);
      destroyPopup(existing.popup, existing.win);
      popups.delete(msg.popupId);
      post({
        kind: 'popup-attach-error',
        requestId: msg.requestId,
        popupId: msg.popupId,
        error: 'reused popup document.write failed',
      });
      return true;
    }
    existing.width = msg.width;
    existing.height = msg.height;
    existing.hideOnBlur = msg.hideOnBlur;
    existing.lastStateChangeAt = 0; // reset gate stamp — fresh content / re-attach is semantically a new popup
    post({
      kind: 'popup-attached',
      requestId: msg.requestId,
      popupId: msg.popupId,
    });
    return true;
  }

  function handleAttachPopup(msg: AttachPopupRequest): void {
    try {
      // Defense-in-depth validation — relay re-checks the popupId regex
      // and html-size cap even though ui.ts validates on the way in.
      // The framework + relay live in different JS realms (main shell vs
      // SharedJSContext); a malicious or buggy framework instance could
      // bypass ui.ts validation by posting straight to the BC channel.
      if (!POPUP_ID_RE.test(msg.popupId)) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: 'invalid popupId (regex)',
        });
        return;
      }
      // Ownership: a plugin may only attach a user-id its own prefix owns.
      if (ownershipConflict(msg.popupId)) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: 'popup id owned by another plugin',
        });
        return;
      }
      claimOwnership(msg.popupId);
      if (typeof msg.html !== 'string' || msg.html.length > POPUP_HTML_MAX_BYTES) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: `html too large (>${POPUP_HTML_MAX_BYTES} bytes)`,
        });
        return;
      }

      // Defense-in-depth: single-namespace — an open-window already using
      // this id would be corrupted by attachPopup's `removeTrackedZombies`
      // prefix scan (wrapper popup has name `${id}_uid0` matching the scan).
      // Spec § 5: attachPopup and openWindow cannot share an id.
      if (windows.has(msg.popupId)) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: 'id collides with another popup or window',
        });
        return;
      }

      // A second attach for the same id must not start a parallel wait: both
      // would create a native popup once Steam's pool appears. The first
      // request owns the id until it succeeds, fails, or is cancelled.
      if (pendingAttaches.has(msg.popupId)) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: 'attach already in progress for this popup id',
        });
        return;
      }

      // Idempotent reuse: an existing live popup is updated in place.
      if (reuseLivePopup(msg)) return;

      // Reserve the id before yielding to the async template wait. Both a
      // second attach (above) and open-window (idTaken) see this reservation.
      const pending: PendingAttach = { cancelled: false };
      pendingAttaches.set(msg.popupId, pending);

      // Defer to microtask. Two reasons it's still here even though the
      // BrowserView+window.open path is gone:
      //   1) `new PopupClass(...) + .Show()` ultimately calls Steam's
      //      `T.CreatePopup` which is the same CEF popup-creation primitive
      //      that deadlocks inside a BC handler context. Letting the BC
      //      handler return first sidesteps that whole class of races.
      //   2) Lets the entire body live behind a single try/catch that
      //      always posts a popup-attach-error on any failure path, so
      //      callers' `await attachPopup` never hangs to the 5s timeout.
      Promise.resolve()
        .then(() => attachPopupMicrotask(msg, pending))
        .catch((e) => nativeWarn('attach-popup microtask rejected', {
          popupId: msg.popupId,
          error: String(e),
        }));
    } catch (e) {
      post({
        kind: 'popup-attach-error',
        requestId: msg.requestId,
        popupId: msg.popupId,
        error: String(e),
      });
    }
  }

  async function attachPopupMicrotask(
    msg: AttachPopupRequest,
    pending: PendingAttach,
  ): Promise<void> {
    try {
      if (tornDown) {
        nativeWarn('attach-popup raced relay teardown', {
          popupId: msg.popupId,
          popupCount: popups.size,
        });
        return;
      }

      // Cold-start race: Steam creates the contextmenu popup pool (our
      // chromeless template source) a few seconds after the main shell.
      // Plugins are injected as soon as the shell is ready, so an early
      // attachPopup would otherwise fail permanently. Poll until the pool
      // appears; api/ui.ts's attachRequest timeout bounds this at 5 s.
      // A popup-destroy for this id flips `cancelled`, which stops the wait.
      const template = await waitForPopupTemplate({
        timeoutMs: envPositiveInt('SB_POPUP_TEMPLATE_WAIT_MS', POPUP_TEMPLATE_WAIT_MS),
        isCancelled: () => tornDown || pending.cancelled,
      });
      if (tornDown) {
        nativeWarn('attach-popup raced relay teardown during template wait', {
          popupId: msg.popupId,
          popupCount: popups.size,
        });
        return;
      }
      if (pending.cancelled) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: 'attach cancelled by popup-destroy',
        });
        return;
      }

      // The wait yields; revalidate the state that was checked synchronously
      // before deferral. open-window is blocked by the pending reservation,
      // but these checks keep the attach-once contract if that changes.
      if (windows.has(msg.popupId)) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: 'id collides with another popup or window',
        });
        return;
      }
      if (reuseLivePopup(msg)) return;

      // flagOpts from the request — individual flag overrides from the
      // requesting plugin. Absent fields default inside buildAttachPopupFlags
      // to the Steam-native dropdown flag set STEAM_DROPDOWN_FLAGS = 4538634.
      const result = createChromelessPopup({
        popupId: msg.popupId,
        html: msg.html,
        width: msg.width,
        height: msg.height,
        flagOpts: {
          alwaysOnTop:       msg.alwaysOnTop,
          nativeBorder:      msg.nativeBorder,
          noTaskbarIcon:     msg.noTaskbarIcon,
          noWindowShadow:    msg.noWindowShadow,
          noRoundedCorners:  msg.noRoundedCorners,
          composited:        msg.composited,
          transparentParent: msg.transparentParent,
          overrideRedirect:  msg.overrideRedirect,
        },
        template: template ?? undefined,
      });

      if (!result) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: 'createChromelessPopup returned null (g_PopupManager template unavailable, ctor threw, m_popup unset, or rewriteContent failed)',
        });
        return;
      }

      const { popup, popupWin } = result;

      // Blur-poll setup (kept here — depends on closure-local popups Map).
      let blurPollHandle: number | null = null;
      if (msg.hideOnBlur) {
        blurPollHandle = scope.setInterval(() => {
          const entry = popups.get(msg.popupId);
          if (!entry || !entry.visible || entry.popup.BIsClosed?.()) return;
          try {
            if (!entry.win.document.hasFocus()) {
              hidePopupNative(entry, msg.popupId, true);
            }
          } catch {
            // popup window may have transient state during nav
          }
        }, BLUR_POLL_MS);
      }

      popups.set(msg.popupId, {
        popup: popup as SteamPopupInstance,
        win: popupWin as SteamPopupWindow,
        visible: false,
        width: msg.width,
        height: msg.height,
        hideOnBlur: msg.hideOnBlur,
        blurPollHandle,
        lastStateChangeAt: 0,
      });

      post({
        kind: 'popup-attached',
        requestId: msg.requestId,
        popupId: msg.popupId,
      });
    } catch (e) {
      nativeWarn('attach-popup microtask threw', {
        popupId: msg.popupId, popupCount: popups.size, error: String(e),
      });
      // Teardown owns the no-reply guarantee; do not post into a closed relay.
      if (!tornDown) {
        post({
          kind: 'popup-attach-error',
          requestId: msg.requestId,
          popupId: msg.popupId,
          error: 'microtask threw: ' + String(e),
        });
      }
    } finally {
      // Only clear our own reservation: a destroy may have replaced it and a
      // new attach may already own the id by the time this microtask unwinds.
      if (pendingAttaches.get(msg.popupId) === pending) {
        pendingAttaches.delete(msg.popupId);
      }
    }
  }

  function handlePopupShow(msg: PopupShowRequest): void {
    if (ownershipConflict(msg.popupId)) { nativeWarn('popup-show denied: not owner', { popupId: msg.popupId }); return; }
    const entry = popups.get(msg.popupId);
    if (!entry || entry.popup.BIsClosed?.()) {
      // Either the caller raced ahead of the attach microtask (see the
      // microtask defer comment in handleAttachPopup) or used an unknown
      // popupId. Both are programmer errors worth a breadcrumb.
      nativeWarn('popup-show for unknown popupId', { popupId: msg.popupId });
      return;
    }
    showPopupNative(entry, msg.popupId, msg.x, msg.y);
  }

  function handlePopupHide(msg: PopupHideRequest): void {
    if (ownershipConflict(msg.popupId)) { nativeWarn('popup-hide denied: not owner', { popupId: msg.popupId }); return; }
    const entry = popups.get(msg.popupId);
    if (!entry || entry.popup.BIsClosed?.()) {
      nativeWarn('popup-hide for unknown popupId', { popupId: msg.popupId });
      return;
    }
    hidePopupNative(entry, msg.popupId, true);
  }

  function handlePopupToggle(msg: PopupToggleRequest): void {
    if (ownershipConflict(msg.popupId)) { nativeWarn('popup-toggle denied: not owner', { popupId: msg.popupId }); return; }
    const entry = popups.get(msg.popupId);
    if (!entry || entry.popup.BIsClosed?.()) {
      nativeWarn('popup-toggle for unknown popupId', { popupId: msg.popupId });
      return;
    }
    const now = performance.now();
    if (now - entry.lastStateChangeAt < getGateMs()) {
      return;   // gate hit — consume call
    }
    if (entry.visible) {
      hidePopupNative(entry, msg.popupId, true);
    } else {
      showPopupNative(entry, msg.popupId, msg.x, msg.y);
    }
  }

  function handlePopupDestroy(msg: PopupDestroyRequest): void {
    if (ownershipConflict(msg.popupId)) { nativeWarn('popup-destroy denied: not owner', { popupId: msg.popupId }); return; }
    // A destroy that races the async template wait must cancel the pending
    // attach; otherwise the attach would create a popup after the caller
    // already asked for it to be gone.
    const pending = pendingAttaches.get(msg.popupId);
    if (pending) {
      pending.cancelled = true;
      pendingAttaches.delete(msg.popupId);
    }
    const entry = popups.get(msg.popupId);
    if (!entry) { releaseOwnership(msg.popupId); return; }  // destroy is idempotent — silent no-op is fine
    if (entry.blurPollHandle !== null) clearInterval(entry.blurPollHandle);
    try { entry.popup.Close?.(); } catch { /* */ }
    popups.delete(msg.popupId);
    releaseOwnership(msg.popupId);
  }

  function handlePopupPost(msg: PopupPostMessageRequest): void {
    // Best-effort fallback delivery for popups that prefer DOM message
    // events over BroadcastChannel. The PRIMARY delivery path for
    // `popup-postMessage` is BC: ui.ts broadcasts it on `sb_cmd`, popups
    // that subscribe (booster-checkout's popup.html does) receive it directly.
    // This relay handler additionally calls entry.win.postMessage — a
    // DOM-message backup that helps a popup wired via legacy
    // window.addEventListener('message', ...). Both paths are wasted on
    // a BC-only popup but harmless.
    //
    // Intentionally NO `nativeWarn` on missing entry: BC delivery is the
    // primary path and races with relay teardown / re-injection routinely
    // produce a popup-postMessage that arrives while our `popups` map is
    // empty. Logging on every such miss creates noise that doesn't
    // correlate with a user-visible failure.
    if (ownershipConflict(msg.popupId)) return;
    const entry = popups.get(msg.popupId);
    if (!entry || entry.popup.BIsClosed?.()) return;
    try {
      entry.win.postMessage(msg.data, '*');
    } catch {
      // popup may have transient state
    }
  }

  function handleNavigate(msg: NavigateRequest): void {
    try {
      const mwbm = window.MainWindowBrowserManager;
      if (!mwbm || (!mwbm.ShowURL && !mwbm.LoadURL)) {
        post({
          kind: 'navigate-error',
          requestId: msg.requestId,
          error: 'MWBM unavailable',
        });
        return;
      }
      // ShowURL switches the main window's router to the /browser/ route AND
      // loads the URL — this is what Steam's own store-nav items call, so it
      // works from any view (e.g. navigating from inside the Library). LoadURL
      // only rewrites the (possibly hidden) browser's content without switching
      // the active view, so it does nothing when the main window is showing the
      // Library. Fall back to LoadURL on older clients. Mirrors the same fix in
      // relay/menu-items.ts.
      // Stop our external page from hijacking Steam's per-tab nav memory (see
      // tab-memory-guard). Covers the supernav path; the store-nav path
      // (location.assign) is covered by the poll-install in startRelay.
      installTabMemoryGuard(mwbm as never);
      if (mwbm.ShowURL) mwbm.ShowURL(msg.url);
      else mwbm.LoadURL(msg.url);
      post({ kind: 'navigate-done', requestId: msg.requestId });
    } catch (e) {
      post({
        kind: 'navigate-error',
        requestId: msg.requestId,
        error: String(e),
      });
    }
  }

  const teardown = (): void => {
    // Set tornDown FIRST so any in-flight attach microtask sees the flag
    // before construction fires — see handleAttachPopup's microtask check.
    tornDown = true;
    // Destroy all popup native windows so Steam doesn't accumulate orphans
    // across steambooster restarts (the chief cause of the 11-popup mess
    // observed on first DOM-pivot test cycle, AND the cause of the "no
    // button after re-inject" symptom: when a popup hangs around in
    // g_PopupManager registered to its name, the next attachPopup with the
    // same id fails with `popup.m_popup unset after Show` because Steam
    // refuses to register a duplicate). The popup creation path explicitly
    // calls SetHideOnClose(true) in popup-factory.ts → commonPopupSetup
    // (in popup-lifecycle.ts) so a plain Close() hides the
    // popup instead of destroying it — we have to undo that flag first,
    // then call Close, then call the DOM Window.close as belt-and-braces
    // for the case where Steam's Close honours SetHideOnClose unconditionally.
    //
    // Blur-poll setInterval handles are NOT cleared manually — `scope._abort()`
    // below clears them natively through the AbortSignal. If teardown is
    // called before lifecycle.rollbackAll (e.g. from a C++ Rollback path),
    // the abort still happens here; if the scope is already aborted
    // (lifecycle.rollbackAll fired first), the repeat abort() is a no-op.
    // Per-popup destruction — `destroyPopup` from popup-lifecycle.ts
    // carries the load-bearing four-step order and is shared by the
    // reuse-path failure branch in handleAttachPopup.
    for (const [id, entry] of popups) {
      destroyPopup(entry.popup, entry.win);
      popups.delete(id);
    }
    // Remove injected supernav menu items (+ their observers/styles) while the
    // scope is still alive, before scope._abort() disconnects observers.
    try { menuItems.teardown(); } catch { /* swallow */ }
    // Abort scope after popup destroy: Steam-popup loop above is
    // synchronous, but if anything in it did want to read from a
    // scope-tracked resource (it doesn't today, but defense), the
    // resources are still alive. Abort fires AFTER the loop. The bc
    // listener detaches via signal at this point; bc.close() finalizes.
    try { scope._abort(); } catch { /* swallow */ }
    // Tear down external-window relay: unsubscribes from MWBM store,
    // clears entries and bridge ref. Must run before bc.close() so any
    // final broadcasts (none expected on teardown) can still post.
    try { teardownExternalWindowRelay(); } catch { /* swallow */ }
    // Unwrap our GetTabForURL so a hot-update reinstalls a fresh guard (the
    // __sb_tab_guard flag lives on MWBM, which survives reinjection).
    try {
      uninstallTabMemoryGuard(
        (window as unknown as { MainWindowBrowserManager?: never }).MainWindowBrowserManager,
      );
    } catch { /* swallow */ }
    bc.close();
    window.__sb_relay_started = false;
    if (window.__sb_relay_teardown === teardown) {
      window.__sb_relay_teardown = undefined;
    }
  };
  window.__sb_relay_teardown = teardown;
  return teardown;
}
