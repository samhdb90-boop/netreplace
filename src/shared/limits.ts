import type { Settings } from './types';

export const LIMITS = {
  maxBodyBytesDefault: 1 * 1024 * 1024,
  maxBodyBytesCap: 5 * 1024 * 1024,
  maxEditsPerStage: 10_000,
  maxPatternChars: 1_024,
  maxBufferedBodies: 8,
  matchBudgetMs: 400,
  activityRing: 200,
  /** Cap on compiled regex program instructions. */
  maxRegexProgram: 8_192,
  /** Pike-VM step cap per single exec call (before budgeting by input size). */
  regexStepCap: 2_000_000,
  /** Cap on rule count in a single document / import. */
  maxRules: 500,
  /** Cap on profiles / groups. */
  maxProfiles: 50,
  maxGroups: 100,
  /** Import payload byte cap. */
  maxImportBytes: 2 * 1024 * 1024,
} as const;

export const DEFAULT_SETTINGS: Settings = {
  maxBodyBytes: LIMITS.maxBodyBytesDefault,
  maxEditsPerStage: LIMITS.maxEditsPerStage,
  maxPatternChars: LIMITS.maxPatternChars,
  maxBufferedBodies: LIMITS.maxBufferedBodies,
  matchBudgetMs: LIMITS.matchBudgetMs,
  theme: 'system',
  lastTargetByOrigin: {},
  defaultScope: 'site',
  allSitesExplained: false,
  resetPresetUrl: '',
};

export function clampSettings(s: Partial<Settings>): Settings {
  const d = DEFAULT_SETTINGS;
  const num = (v: unknown, lo: number, hi: number, dflt: number): number =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.min(hi, Math.max(lo, Math.floor(v)))
      : dflt;
  const theme: Settings['theme'] =
    s.theme === 'light' || s.theme === 'dark' || s.theme === 'system' ? s.theme : d.theme;
  const lastTargetByOrigin: Record<string, never> | Settings['lastTargetByOrigin'] =
    s.lastTargetByOrigin && typeof s.lastTargetByOrigin === 'object' ? s.lastTargetByOrigin : {};
  const defaultScope: Settings['defaultScope'] =
    s.defaultScope === 'all' || s.defaultScope === 'sites' ||
    s.defaultScope === 'site' || s.defaultScope === 'tab'
      ? s.defaultScope
      : d.defaultScope;
  const resetPresetUrl =
    typeof s.resetPresetUrl === 'string' ? s.resetPresetUrl : d.resetPresetUrl;
  return {
    maxBodyBytes: num(s.maxBodyBytes, 1024, LIMITS.maxBodyBytesCap, d.maxBodyBytes),
    maxEditsPerStage: num(s.maxEditsPerStage, 1, LIMITS.maxEditsPerStage, d.maxEditsPerStage),
    maxPatternChars: num(s.maxPatternChars, 8, LIMITS.maxPatternChars, d.maxPatternChars),
    maxBufferedBodies: num(s.maxBufferedBodies, 1, 32, d.maxBufferedBodies),
    matchBudgetMs: num(s.matchBudgetMs, 25, 10_000, d.matchBudgetMs),
    theme,
    lastTargetByOrigin,
    defaultScope,
    allSitesExplained: s.allSitesExplained === true,
    resetPresetUrl,
  };
}
