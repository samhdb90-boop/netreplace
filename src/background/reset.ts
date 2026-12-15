import { validatePresetUrl } from '../shared/scope';

type Browser = 'chromium' | 'firefox';
type Remove = (options: chrome.browsingData.RemovalOptions,
  data: chrome.browsingData.DataTypeSet) => Promise<void>;

export function resetPlan(target: Browser, raw: string) {
  const url = validatePresetUrl(raw);
  if (!url) throw new Error('Choose a valid HTTP(S) site.');
  const shared = ['cookies', 'localStorage', 'indexedDB', 'serviceWorkers'];
  // Firefox hostnames is not a general-purpose filter. Never pass other
  // categories with it or retry a failed operation without a filter.
  return target === 'firefox'
    ? { options: { since: 0, hostnames: [url.hostname] }, keys: shared }
    : { options: { since: 0, origins: [url.origin] as [string] },
        keys: [...shared, 'cacheStorage', 'cache', 'fileSystems'] };
}

export async function clearSite(target: Browser, raw: string, remove: Remove) {
  const { options, keys } = resetPlan(target, raw);
  const failures: string[] = [];
  for (const key of keys) {
    try {
      await remove(options, { [key]: true });
    } catch {
      failures.push(key);
    }
  }
  return { ok: failures.length === 0, partial: failures.length > 0 && failures.length < keys.length, failures };
}
