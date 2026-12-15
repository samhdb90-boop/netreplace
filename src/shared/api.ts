/**
 * Thin cross-browser API shim. Chromium code paths use chrome.* (MV3 promise
 * support); Firefox-only APIs (filterResponseData, webRequest BlockingResponse
 * objects) go through browser.* which Firefox aliases on chrome.* as well.
 */

export function isFirefox(): boolean {
  return (
    typeof (globalThis as { browser?: unknown }).browser !== 'undefined' &&
    navigator.userAgent.includes('Firefox')
  );
}

export function isChromium(): boolean {
  return !isFirefox();
}

export function browserApi(): typeof chrome {
  const g = globalThis as { browser?: typeof chrome; chrome: typeof chrome };
  return g.browser ?? g.chrome;
}

/** Promisified chrome API call helper for callback-style signatures. */
export function call<T>(
  fn: (cb: (r: T) => void) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    fn((r: T) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(r);
    });
  });
}
