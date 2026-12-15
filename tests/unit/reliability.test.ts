import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearSite, resetPlan } from '../../src/background/reset';
import { GlobalController } from '../../src/background/sessions';
import { DocStore } from '../../src/shared/store';
import { grantsOrigin, originPattern } from '../../src/shared/scope';
import { newRule, STORAGE_KEY } from '../../src/shared/schema';
import type { SessionHooks } from '../../src/adapters/contract';

const site = 'https://one.test:8080';
const rule = () => ({ ...newRule(site), find: 'a', replace: 'b' });
afterEach(() => vi.unstubAllGlobals());

describe('deletion bounds', () => {
  it('uses only an explicit origin for every Chromium removal', async () => {
    const calls: string[] = [];
    const result = await clearSite('chromium', site + '/orders?q=x', async (options, data) => {
      expect(options).toEqual({ since: 0, origins: [site] });
      calls.push(...Object.keys(data));
      if (data.cookies) throw Error('denied');
    });
    expect(result).toEqual({ ok: false, partial: true, failures: ['cookies'] });
    expect(calls).toContain('cache');
    expect(calls).toContain('cacheStorage');
    expect(calls).not.toContain('history');
    expect(calls.filter(x => x === 'cookies')).toHaveLength(1);
  });
  it('limits Firefox to hostname-scoped categories', () => {
    expect(resetPlan('firefox', site)).toEqual({
      options: { since: 0, hostnames: ['one.test'] },
      keys: ['cookies', 'localStorage', 'indexedDB', 'serviceWorkers'],
    });
  });
  it.each(['', 'file:///tmp', 'https://user:secret@one.test'])('rejects invalid reset %s', async raw => {
    const remove = vi.fn();
    await expect(clearSite('chromium', raw, remove)).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('configuration transactions', () => {
  it('rolls back failed writes but stops even when storage fails', async () => {
    const store = new DocStore();
    const set = vi.fn().mockRejectedValue(Error('quota'));
    vi.stubGlobal('chrome', { storage: { local: { set } } });
    const old = store.doc;
    expect((await store.apply({ op: 'upsertRule', rule: rule() })).ok).toBe(false);
    expect(store.doc).toBe(old);
    expect(store.doc.rules).toEqual({});
    store.doc.master.on = true;
    expect((await store.apply({ op: 'setMaster', on: false })).ok).toBe(false);
    expect(store.doc.master.on).toBe(false);
  });
  it('stores no live tab id and preserves it across ordinary edits', async () => {
    const store = new DocStore();
    const set = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', { storage: { local: { set } } });
    const r = rule();
    r.scope = { kind: 'tab', tabId: 8, origins: [] };
    expect((await store.apply({ op: 'upsertRule', rule: r })).ok).toBe(true);
    await store.apply({ op: 'setRuleEnabled', id: r.id, enabled: false });
    expect(store.doc.rules[r.id]?.scope.tabId).toBe(8);
    expect(set.mock.calls[1]![0][STORAGE_KEY].rules[r.id].scope.tabId).toBeUndefined();
  });
});

describe('controller', () => {
  function setup(fail = false) {
    const store = new DocStore();
    const r = rule();
    store.doc.rules[r.id] = r;
    store.doc.profiles[0]!.ruleIds.push(r.id);
    store.doc.master.on = true;
    const tabs = {
      query: async () => [], create: vi.fn(async () => ({ id: 7 })),
      get: async () => ({ id: 7, url: 'about:blank' }),
      update: vi.fn(async () => ({})), remove: vi.fn(async () => undefined),
    };
    const getAll = vi.fn(async () => ({ origins: ['https://one.test/*'] }));
    vi.stubGlobal('chrome', { tabs, permissions: { getAll } });
    let hooks!: SessionHooks;
    const order: string[] = [];
    const controller = new GlobalController({
      id: 'chromium',
      create: (_, h) => {
        hooks = h;
        return { start: async () => {
          controller.onTabUpdated(7, { url: 'about:blank' });
          if (fail) throw Error('attach failed');
          order.push('ready');
        }, stop: async () => undefined };
      },
    }, store, () => undefined);
    return { controller, tabs, getAll, order, hooks: () => hooks };
  }

  it('waits for readiness, rechecks grants and gates suspended destinations', async () => {
    const { controller, tabs, getAll, order, hooks } = setup();
    tabs.update.mockImplementation(async () => { order.push('navigate'); return {}; });
    await controller.init();
    expect((await controller.openWithRules(site)).ok).toBe(true);
    expect(order).toEqual(['ready', 'navigate']);
    expect(hooks().gate(7, site).ok).toBe(true);
    expect(hooks().gate(7, 'https://other.test').ok).toBe(false);
    controller.suspend(site);
    expect(hooks().gate(7, site).ok).toBe(false);
    await controller.resume();
    expect(hooks().gate(7, site).ok).toBe(true);
    getAll.mockResolvedValue({ origins: [] });
    await controller.refreshGrants();
    expect(hooks().gate(7, site).ok).toBe(false);
  });
  it('cleans up the blank tab and never navigates after failed attachment', async () => {
    const { controller, tabs } = setup(true);
    await controller.init();
    expect((await controller.openWithRules(site)).ok).toBe(false);
    expect(tabs.update).not.toHaveBeenCalled();
    expect(tabs.remove).toHaveBeenCalledWith(7);
  });
  it('does not deadlock the queue on replacement', async () => {
    const { controller } = setup();
    await controller.init();
    controller.onTabReplaced(9, 8);
    await controller.resume();
  });
  it('checks permissions at host boundaries independently from exact rule ports', () => {
    expect(originPattern(site)).toBe('https://one.test/*');
    expect(grantsOrigin(['https://*.one.test/*'], 'https://one.test.evil.test')).toBe(false);
    expect(grantsOrigin(['https://*.one.test/*'], site)).toBe(true);
    expect(grantsOrigin(['<all_urls>'], 'file:///tmp')).toBe(false);
  });
});
