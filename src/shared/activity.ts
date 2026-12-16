/**
 * Bounded session-only activity ring (200 entries).
 * Privacy: events carry time/tab/origin/method/direction/rule/count/outcome
 * and a short reason — never paths, queries, bodies, header values or tokens.
 */

import { LIMITS } from './limits';
import type { ActivityEvent, RuleOutcome } from './types';

export class ActivityRing {
  private buf: ActivityEvent[] = [];
  private seq = 0;
  replacements = 0;

  push(e: Omit<ActivityEvent, 'seq'>): void {
    this.buf.push({ ...e, seq: ++this.seq });
    if (this.buf.length > LIMITS.activityRing) this.buf.shift();
  }

  pushOutcome(
    base: Omit<ActivityEvent, 'seq' | 'ruleId' | 'ruleName' | 'replacements' | 'outcome' | 'reason'>,
    o: RuleOutcome,
  ): void {
    this.push({ ...base, target: o.target, ruleId: o.ruleId, ruleName: o.ruleName, replacements: o.replacements, outcome: o.outcome, reason: o.reason });
    if (o.outcome === 'applied') this.replacements += o.replacements;
  }

  entries(): ActivityEvent[] {
    return this.buf.slice();
  }

  clear(): void {
    this.buf = [];
    this.replacements = 0;
  }
}
