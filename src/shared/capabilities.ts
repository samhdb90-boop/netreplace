/** Capability matrix — populated from REAL test results (docs/RESULTS.md). */

import type { Capability, RuleTarget } from './types';

export type BrowserId = 'chromium' | 'firefox';

export interface CapabilityMatrix {
  'request-body': Capability;
  'response-body': Capability;
  'request-header': Capability;
  'response-header': Capability;
}

export const CHROMIUM_CAPS: CapabilityMatrix = {
  'request-body': 'supported', // CDP Fetch continueRequest postData
  'response-body': 'supported', // CDP Fetch getResponseBody + fulfillRequest
  'request-header': 'supported', // CDP Fetch continueRequest headers
  'response-header': 'supported', // CDP Fetch fulfillRequest responseHeaders
};

export const FIREFOX_CAPS: CapabilityMatrix = {
  // Firefox exposes no supported request-body rewrite path.
  'request-body': 'unavailable',
  'response-body': 'supported', // webRequest.filterResponseData
  'request-header': 'supported', // blocking webRequest
  'response-header': 'supported', // blocking webRequest
};

export function matrixFor(browser: BrowserId): CapabilityMatrix {
  return browser === 'firefox' ? FIREFOX_CAPS : CHROMIUM_CAPS;
}

export function targetCapability(browser: BrowserId, target: RuleTarget): Capability {
  return matrixFor(browser)[target];
}

export const TARGET_LABELS: Record<RuleTarget, string> = {
  'request-body': 'Request body',
  'response-body': 'Response body',
  'request-header': 'Request headers',
  'response-header': 'Response headers',
};

export const SCOPE_LABELS: Record<string, string> = {
  all: 'All sites',
  sites: 'Selected sites',
  site: 'This site',
  tab: 'This tab',
};
