import { originPattern } from '../shared/scope';
/** Typed client for UI → background messaging. */

import type {
  DocOp,
  PushEvent,
  Reply,
  Request,
  StateReply,
  TestReply,
} from '../shared/messages';
import type { ActivityEvent, ConfigDoc, Rule, WhyInfo } from '../shared/types';

export type { StateReply } from '../shared/messages';

export async function send(req: Request): Promise<Reply> {
  try {
    const r = (await chrome.runtime.sendMessage(req)) as Reply;
    return r ?? { ok: false, error: 'no response' };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab ?? null;
  } catch {
    return null;
  }
}

export async function getState(tabId: number): Promise<StateReply | null> {
  const r = await send({ kind: 'getState', tabId });
  return r.ok && r.state ? r.state : null;
}

export async function getDoc(): Promise<ConfigDoc | null> {
  const r = await send({ kind: 'getDoc' });
  return r.ok && r.doc ? r.doc : null;
}

export async function docOp(op: DocOp): Promise<string | null> {
  const r = await send({ kind: 'docOp', op });
  return r.ok ? null : (r as { error?: string }).error ?? 'failed';
}

export async function getActivity(): Promise<ActivityEvent[]> {
  const r = await send({ kind: 'getActivity' });
  return r.ok && r.activity ? r.activity : [];
}

export async function getWhy(tabId: number): Promise<WhyInfo | null> {
  const r = await send({ kind: 'whyNot', tabId });
  return r.ok && r.why ? r.why : null;
}

export async function testRule(
  rule: Rule,
  sample: string,
  meta: { destinationOrigin: string; method: string; path: string; mediaType: string | null },
): Promise<TestReply | null> {
  const r = await send({ kind: 'test', rule, sample, meta });
  return r.ok && r.test ? r.test : null;
}

export function onPush(fn: (e: PushEvent) => void): () => void {
  const l = (msg: unknown) => fn(msg as PushEvent);
  chrome.runtime.onMessage.addListener(l);
  return () => chrome.runtime.onMessage.removeListener(l);
}

export async function permissionContains(origin: string): Promise<boolean> {
  try {
    return await chrome.permissions.contains({ origins: [originPattern(origin)] });
  } catch {
    return false;
  }
}

/** Must be called inside a user gesture (button click).
 *  Pass '*' to request broad http(s) host access (All sites). */
export async function requestOrigins(origins: string[]): Promise<boolean> {
  try {
    const patterns = origins.includes('*')
      ? ['http://*/*', 'https://*/*']
      : origins.map((o) => originPattern(o));
    return await chrome.permissions.request({ origins: patterns });
  } catch {
    return false;
  }
}
