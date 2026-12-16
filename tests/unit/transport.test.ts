import { afterEach, expect, it, vi } from 'vitest';
import { chromiumAdapter } from '../../src/adapters/chromium';
import { defaultDoc, makeSnapshot, newRule } from '../../src/shared/schema';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function fixture(hangOn: string[] = []) {
  const doc = defaultDoc();
  const r = { ...newRule('https://one.test'), find: '445', replace: '999' };
  doc.rules[r.id] = r;
  doc.profiles[0]!.ruleIds.push(r.id);
  const methods: string[] = [];
  let emit!: (source: object, name: string, params: object) => void;
  let resolveRead!: (result: object) => void;
  const event = { addListener: vi.fn(), removeListener: vi.fn() };
  const attach = (_: object, _v: string, done: () => void) => done();
  vi.stubGlobal('chrome', { runtime: {}, debugger: {
    attach, detach: (_: object, done: () => void) => done(),
    onEvent: { ...event, addListener: (fn: typeof emit) => { emit = fn; } },
    onDetach: event,
    sendCommand: (_: object, method: string, _args: object, cb: (v?: object) => void) => {
      methods.push(method);
      if (hangOn.includes(method)) return; // dispatched but never acked
      if (method === 'Fetch.getResponseBody') resolveRead = cb;
      else cb();
    },
  } });
  const adapter = chromiumAdapter.create(1, {
    gate: () => ({ ok: true }), isTabEligible: () => true,
    limits: () => doc.settings, snapshot: () => makeSnapshot(doc),
    record: vi.fn(), note: vi.fn(), onInterruption: vi.fn(),
  });
  await adapter.start();
  return {
    methods, adapter,
    read: () => resolveRead({ body: '445', base64Encoded: false }),
    pause: (encoding: string) => emit({ tabId: 1 }, 'Fetch.requestPaused', {
      requestId: 'req', request: { url: 'https://one.test/', method: 'GET', headers: {} },
      responseStatusCode: 200, responseHeaders: [
        { name: 'Content-Type', value: 'text/plain' },
        { name: 'Content-Encoding', value: encoding },
        { name: 'Content-Length', value: '3' },
      ],
    }),
  };
}

it('releases the pause after the bounded body-read timeout', async () => {
  vi.useFakeTimers();
  const { methods, adapter, pause, read } = await fixture();
  pause('identity');
  // 12s body-read timeout → the pause is released untouched rather than
  // held hostage by a read that never settles.
  await vi.advanceTimersByTimeAsync(31000);
  expect(methods).toEqual(['Fetch.enable', 'Fetch.getResponseBody', 'Fetch.continueRequest']);
  const stopping = adapter.stop();
  read(); // late resolution resolves into nothing — no competing command
  await stopping;
  expect(methods).toEqual(['Fetch.enable', 'Fetch.getResponseBody', 'Fetch.continueRequest', 'Fetch.disable']);
});

it('watchdog releases the pause when the resolution command never comes back', async () => {
  vi.useFakeTimers();
  // continueRequest is dispatched but never acked — the pause must still be
  // released exactly once and stop() must not hang.
  const { methods, adapter, pause } = await fixture(['Fetch.continueRequest']);
  pause('gzip');
  await vi.advanceTimersByTimeAsync(31000);
  expect(methods).toEqual(['Fetch.enable', 'Fetch.continueRequest']);
  const stopping = adapter.stop();
  await vi.advanceTimersByTimeAsync(9000); // DRAIN_TIMEOUT
  await stopping;
  expect(methods).toEqual(['Fetch.enable', 'Fetch.continueRequest', 'Fetch.disable']);
});

it('continues encoded responses without requesting a decoded copy', async () => {
  const { methods, adapter, pause } = await fixture();
  pause('gzip');
  await adapter.stop();
  expect(methods).toEqual(['Fetch.enable', 'Fetch.continueRequest', 'Fetch.disable']);
});
