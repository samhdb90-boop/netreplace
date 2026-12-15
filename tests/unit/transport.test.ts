import { afterEach, expect, it, vi } from 'vitest';
import { chromiumAdapter } from '../../src/adapters/chromium';
import { defaultDoc, makeSnapshot, newRule } from '../../src/shared/schema';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function fixture() {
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

it('does not compete with a pending read when timeout and Stop overlap', async () => {
  vi.useFakeTimers();
  const { methods, adapter, pause, read } = await fixture();
  pause('identity');
  await vi.advanceTimersByTimeAsync(31000);
  const stopping = adapter.stop();
  expect(methods).toEqual(['Fetch.enable', 'Fetch.getResponseBody']);
  read();
  await stopping;
  expect(methods).toEqual(['Fetch.enable', 'Fetch.getResponseBody', 'Fetch.continueRequest', 'Fetch.disable']);
});

it('continues encoded responses without requesting a decoded copy', async () => {
  const { methods, adapter, pause } = await fixture();
  pause('gzip');
  await adapter.stop();
  expect(methods).toEqual(['Fetch.enable', 'Fetch.continueRequest', 'Fetch.disable']);
});
