import type { ActivityEvent } from './types';
import { isJsonMedia } from './engine/filters';

export type Observation = {
  format: 'json' | 'form' | 'text' | 'other';
  validation: 'valid' | 'invalid-input' | 'invalid-output' | 'unchecked';
  result: 'unchanged' | 'changed' | 'pending' | 'unavailable' | 'network-failure' | 'cancelled' | 'response';
  networkCode?: string;
  status?: number;
  elapsedMs?: number;
};

const networkCodes = new Set([
  'ERR_ABORTED', 'ERR_FAILED', 'ERR_BLOCKED_BY_CLIENT', 'ERR_BLOCKED_BY_RESPONSE',
  'ERR_INTERNET_DISCONNECTED', 'ERR_NAME_NOT_RESOLVED', 'ERR_TIMED_OUT',
  'ERR_CONNECTION_RESET', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_TIMED_OUT', 'ERR_HTTP2_PROTOCOL_ERROR', 'ERR_CONTENT_LENGTH_MISMATCH',
  'ERR_CONTENT_DECODING_FAILED', 'ERR_CERT_AUTHORITY_INVALID', 'ERR_SSL_PROTOCOL_ERROR',
  'ERR_NETWORK_CHANGED', 'CORS',
]);

export function networkCode(raw?: string): string | undefined {
  const code = raw?.replace(/^net::/, '');
  return code && networkCodes.has(code) ? code : undefined;
}

export function inspectBody(media: string | null, before: string, after: string): Observation {
  const format = isJsonMedia(media) ? 'json' : media === 'application/x-www-form-urlencoded'
    ? 'form' : media === 'text/plain' ? 'text' : 'other';
  const valid = (value: string) => {
    try {
      if (format === 'json') JSON.parse(value);
      else if (format === 'form') decodeURIComponent(value);
      return true;
    } catch { return false; }
  };
  return {
    format, validation: format !== 'json' && format !== 'form' ? 'unchecked'
      : !valid(before) ? 'invalid-input' : !valid(after) ? 'invalid-output' : 'valid',
    result: before === after ? 'unchanged' : 'changed',
  };
}

const reasons: Record<string, string> = {
  'unsupported-charset': 'The declared character set is not UTF-8.',
  'postdata-lossy': 'Chrome provided text with a replacement character. Edit skipped.',
  'missing-postdata': 'Chrome reported a body but did not supply its text.',
  'no-body': 'No request body was available.',
  'no-match': 'The rule found no matching text.',
  'invalid-json-result': 'The edit would break JSON. NetReplace rejected it.',
  'invalid-xml-result': 'The edit would break XML. NetReplace rejected it.',
  'invalid-json': 'The original JSON could not be parsed.',
  'compressed-body': 'Compressed body. No edit attempted.',
  'unsupported-media': 'Unsupported or missing content type.',
  'unsupported-media-or-encoding': 'Unsupported media type or encoding.',
  'over-size-limit': 'The body exceeds the configured limit.',
  'output-over-limit': 'The result exceeds the output limit.',
  'slow-browser-command': 'A browser command took longer than 30 seconds.',
  'decode-failed': 'The body could not be decoded as UTF-8.',
  'continue-rejected': 'Chrome rejected the request continuation. Delivery is unknown.',
  'adapter-error': 'An extension operation failed.',
  'trace-unavailable': 'Chrome could not start HTTP status observation.',
  'network-error': 'Chrome reported a network error.',
  'method': 'Method filter did not match.',
  'path': 'Path filter did not match.',
  'media-type': 'Content type filter did not match.',
  'wrong-origin': 'Origin did not match.',
  'wrong-tab': 'Tab did not match.',
  'destination-not-selected': 'Destination outside selected scope.',
  'field-missing': 'The selected field was absent.',
  'edit-limit': 'Edit budget reached.',
  'form-parse': 'Malformed form encoding.',
  'no-net-change': 'The final bytes did not change.',
  'trace-stop-failed': 'Status capture stopped but Chrome did not confirm the command.',
};

export function reasonCode(raw?: string): string {
  if (!raw) return '';
  const code = raw.split(':', 1)[0]!;
  return Object.hasOwn(reasons, code) ? code : 'other';
}

export function explain(e: ActivityEvent): string {
  const info = e.observation;
  const parts: string[] = [];
  if (e.reason) parts.push(reasons[reasonCode(e.reason)] ?? 'Unclassified extension event.');
  if (info) {
    parts.push(info.format.toUpperCase());
    if (info.validation === 'invalid-input') parts.push('Malformed original body');
    if (info.validation === 'invalid-output') parts.push('Malformed edited body');
    if (info.validation === 'valid') parts.push('syntax valid');
    if (info.networkCode) parts.push(info.networkCode);
    if (info.status) parts.push('HTTP ' + info.status);
    if (info.result !== 'response') parts.push(info.result);
    if (info.elapsedMs !== undefined) parts.push(info.elapsedMs + ' ms');
  }
  return parts.join(' · ');
}

// Build the report from an allowlist. Never serialize ActivityEvent wholesale.
export function report(events: ActivityEvent[]): string {
  const aliases = new Map<string, number>();
  return JSON.stringify({ version: '0.2.2', events: events.map(e => {
    if (e.ruleId && !aliases.has(e.ruleId)) aliases.set(e.ruleId, aliases.size + 1);
    const o = e.observation;
    return { seq: e.seq, time: new Date(e.time).toISOString(),
      rule: aliases.get(e.ruleId), direction: e.direction, target: e.target,
      method: /^(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/.test(e.method) ? e.method : 'other',
      outcome: e.outcome, replacements: e.replacements, reason: reasonCode(e.reason),
      format: o?.format, validation: o?.validation, result: o?.result,
      httpStatus: o?.status, networkCode: networkCode(o?.networkCode), elapsedMs: o?.elapsedMs };
  }) }, null, 2);
}
