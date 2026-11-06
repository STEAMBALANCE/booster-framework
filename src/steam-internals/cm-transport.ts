// Shared access to Steam's CM service transport (g_FriendsUIApp.CMInterface).
// Never throws; undefined when not running inside Steam or the API is absent.

export interface CmResponse {
  GetEResult(): number;
  Body(): { toObject(): any };
}

function getCmInterface(): any | undefined {
  if (typeof window === 'undefined') return undefined;
  try { return (window as any).g_FriendsUIApp?.CMInterface; } catch { return undefined; }
}

export function getCmTransport(): unknown | undefined {
  const cm = getCmInterface();
  try { return typeof cm?.GetServiceTransport === 'function' ? cm.GetServiceTransport() : undefined; } catch { return undefined; }
}

/** CMInterface.BConnectedToServer(); undefined when the method is missing or throws. */
export function isCmConnected(): boolean | undefined {
  const cm = getCmInterface();
  try { return typeof cm?.BConnectedToServer === 'function' ? !!cm.BConnectedToServer() : undefined; } catch { return undefined; }
}
