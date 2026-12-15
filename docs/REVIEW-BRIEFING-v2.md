# NetReplace v0.2.0 — independent review briefing

Written for reviewers (human or AI) who will **not read the source**. It
describes exactly what exists, how each part works, what was tested and how,
the bugs found and fixed along the way — including the full story of why
"Reset & open" appeared not to work — and what remains unverified. Every
claim below maps to a file/test you can spot-check if you do open the code.

Project root: `C:\work\tools\burp_ext` — TypeScript + React, Manifest V3,
two build targets (Chromium, Firefox) sharing one codebase.

---

## 1. What the product is

A match-and-replace browser extension for developers/QA on sites they own
or are authorized to test. It is deliberately **not** a Burp clone — no
proxy, no certificate, no scanner. It applies saved find/replace rules to:

| Rule target | Chromium | Firefox |
|---|---|---|
| Request body | ✓ (CDP Fetch) | **unavailable** (no API — shown as such) |
| Response body | ✓ | ✓ (`filterResponseData`) |
| Request header (custom `X-*` only) | ✓ | ✓ |
| Response header (custom `X-*` only) | ✓ | ✓ |

## 2. Feature inventory (v2)

- **Master ON/OFF switch** — one global gate replaces the old per-tab
  start/stop. OFF = nothing attached, nothing transformed. Optional
  `resume` setting controls whether ON survives a browser restart
  (default: starts OFF every launch).
- **Four rule scopes** ("Where it applies" dropdown):
  - **All sites** — any permitted http(s) destination, Burp-style.
  - **Selected sites** — a comma-separated origin list.
  - **This site** — exactly one recorded origin.
  - **This tab** — bound to a live tabId; matching is tabId-only. The
    binding is session-only (stripped on load/import/export/duplicate).
- **Rule engine**: literal or safe-regex (bounded pike VM — no
  backtracking blowup); selectors: whole body, RFC 6901 JSON pointer,
  form field; method/path/media filters; per-rule atomic commit with
  media-aware post-validation (JSON/XML re-parse, rolled back if the rule
  would corrupt structure).
- **List-first popup**: master switch on top, rule rows with scope chips
  and per-rule hit counts, sticky footer with **Reset & open**.
- **Reset & open**: clears site data (cookies, localStorage, indexedDB,
  service workers, cache storage, file systems, webSQL — **never
  history**) then opens a preset/current-site page in a tab that is
  *already under interception before its first navigation*.
- **Manager page**: profiles, groups, bulk ops, import/export, activity
  log, settings (incl. reset preset URL, default scope, resume).
- **v1 → v2 config migration**: old per-tab-session documents load as
  `scope: this-site`, master OFF; the pre-migration doc is backed up.

## 3. How it's built (module map)

```
src/shared/types.ts      all contracts: Rule, RuleScope, ConfigDoc{master},
                         AttachState, Settings
src/shared/schema.ts     doc validation + v1→v2 migration + normalizeRule +
                         newRule; storage key netreplace.doc.v2; bad docs
                         quarantined to a .bad key, never silently wiped
src/shared/store.ts      DocStore — single queued writer (apply(DocOp)),
                         revision bump per write, persist-failure still notifies
src/shared/engine/       PURE core — no browser APIs:
  filters.ts             scope/method/path/media matching (destination-only,
                         never initiator site)
  transform.ts           stage orchestration + validateRule
  regex.ts               pike-VM regex compiler/exec/replacer
  jsonp.ts / form.ts / xml.ts   selector codecs
src/shared/scope.ts      originOf() + validatePresetUrl (rejects credentialed
                         /non-http(s) URLs)
src/shared/messages.ts   typed message protocol: DocOps, setMaster,
                         resetAndOpen(mode, url?), getState → StateReply v2
src/adapters/contract.ts SessionHooks.gate() (replaces old authorize);
                         adapter spec.global flag; optional reconfigure()
src/adapters/chromium.ts PER-TAB adapter: chrome.debugger.attach →
                         Fetch.enable; patterns rebuilt per doc revision
                         (scope-origin hosts; ports enforced at runtime);
                         redirect hops re-run the gate; response stage:
                         fulfillRequest or continueRequest passthrough
src/adapters/firefox.ts  GLOBAL adapter (spec.global): one blocking
                         webRequest registration on all http(s) URLs,
                         runtime gate/scope check per request
src/background/sessions.ts  GlobalController: tabs map {origin, armed},
                         attached map, per-tab stats {replacements,lastWhy},
                         suspend/resume, reconcile(), openWithRules()
src/background/index.ts  message router, tab/nav/permission listeners,
                         browsingData reset flow, toolbar badge
src/ui/                  popup (list-first), manager, shared RuleEditor
server/fixture.mjs       two-origin demo server (:18080 site, :18081 API)
tests/unit + tests/e2e   Vitest 74 tests; Playwright 9 tests
```

### The interception decision flow (every request)

```
request arrives at adapter
  → hooks.gate(tabId)         // master on? not suspended? adapter mode OK?
  → rules in profile order
  → ruleScopeMatches          // all | sites∋dest | site==dest | tabId match
  → method/path/media filters
  → selector extracts scope   // whole | json-pointer | form-field
  → matcher produces edits
  → atomic validate + commit  // else rule skipped, others still run
  → outcome recorded          // applied / skipped+reason / failed+reason
```

### Master/suspend semantics

`reconcile()` computes `need = masterOn && !suspended && hasEffectiveRules`.
`suspended` is only used by Reset & open: it gates **transforms** (the gate
returns a reason) but must never gate **arming/attach** — confusing those
two was the headline bug (§6).

**Armed tabs**: `openWithRules` creates an `about:blank` tab flagged
`armed`, runs reconcile immediately (attaches the debugger while the tab
is still blank), *then* navigates — so the very first request of the preset
page is already interceptable.

## 4. Permissions & safety model

- Required: `debugger` (Chromium only), `storage`, `tabs`, `webNavigation`,
  Firefox adds `webRequest[Blocking/FilterResponse]`.
- Optional, requested at the moment of use from a user gesture:
  host permissions per scope origin (or broad http(s) for All-sites rules),
  `browsingData` (first Reset & open click).
- Activity ring: 200 entries, memory-only, origin+method+rule+count —
  never paths/queries/bodies/header values. No analytics, no remote calls.
- Interception state is memory-only; config persists via a single-writer
  document with revision counter.

## 5. Test evidence — what actually ran

| Suite | Result | What it proves |
|---|---|---|
| `npm test` (Vitest) | **74/74 PASS** | regex VM (23), engine incl. scope-matching + direction isolation + post-validation (38), schema incl. v1→v2 migration + preset-URL validation (13) |
| `tsc --noEmit` | clean | strict typing both targets |
| `eslint .` | clean | flat-config lint |
| `npx playwright test` | **9/9 PASS** on bundled Chromium 160 | see below |
| `web-ext lint` on dist/firefox | **0 errors**, 3 warnings (bundled React innerHTML) | install smoke |

### e2e tests (real browser, real network, server-side proof)

1. **request-body (This site)** — POST to `/echo` arrives at the *server*
   rewritten exactly once (`{"id":"543"…}` receipt). The strongest test:
   proof by server receipt, not extension logs.
2. **response-body** — page sees `999` where server sent `445`.
3. **site-scope isolation** — same rule leaves `:18081` traffic untouched.
4. **all-sites** — one rule rewrites on both origins.
5. **redirect hop** — 302 → final destination body still rewritten (gate
   re-evaluates per hop).
6. **mid-traffic toggle** — disable/enable a rule live, no reattach.
7. **50 concurrent requests** — all pass through correctly.
8. **reset & open** — `browsingData.remove` runs, preset tab opens,
   attaches, and a rewrite fires inside it.
9. **popup render** — header/master/list present.

Test-only builds (`NR_TEST_HOSTS=1 npm run build`) bake loopback host
permissions + `browsingData` into the manifest; production zips keep them
optional — this is verified by the build script, not assumed.

## 6. Why "Reset & open" didn't work — the full story

Four distinct defects were found and fixed; the user's dead-button symptom
was the last one (a UX gap), and the deepest one (F1) was found by review:

1. **Suspend gated arming (F1, flow-breaking, found by deep review).**
   The old order was: `suspend()` → clear data → `openWithRules()`. But
   reconcile computed `need=false` while suspended, so the armed tab never
   attached and the preset never opened — leaving an orphaned `about:blank`.
   **Fix**: resume happens before open; the open is unconditional (an
   attach failure now degrades to a normal page open with the error
   reported, instead of silently dropping the tab).
2. **Chrome rejects `hostnames` in `browsingData.RemovalOptions`** — found
   by the new e2e, which failed with "Unexpected property: 'hostnames'".
   That field exists only in Firefox; it's now target-gated. Without this,
   reset would *always* have thrown on Chromium.
3. **Partial reset skipped the open.** Any unsupported data category made
   the result `ok:false` and the preset never opened. Now the open always
   runs; per-category failures are reported as "partial".
4. **Dead button without a preset (the user-facing one).** The button used
   `settings.resetPresetUrl`, which defaults to empty — so on first use it
   just showed "set a preset in the manager". Now: **configured preset wins;
   otherwise it resets and reopens the site the popup is currently on**
   (`url` override in the `resetAndOpen` message).

Expected behavior now: on any site tab, click **Reset & open** → browser
asks once for "clear browsing data" → site data for that origin is wiped →
a fresh tab opens on that origin already under interception.

## 7. Other review-found defects (all fixed, all verified)

Two independent Sentinel review iterations over the v2 changeset:

- Global (Firefox) adapter never populated per-tab counters → replacements
  and "why" diagnostics were lost; moved to a shared per-tab stats map.
- `onTabCreated` clobbered the `armed` flag → preset attach race.
- Activity ring flooded with headers×rules skip outcomes → header-name
  check now precedes scope checks (non-matching headers emit nothing).
- `onTabReplaced` leaked stats counters → now deleted.
- Armed tabs stayed armed after navigating to restricted pages → armed now
  clears on any real navigation.
- `applyInner` didn't notify on persist failure → memory/storage could
  silently diverge; now console.error + notify.
- 'tab'-scope rules wrongly required a destination origin (matching is
  tabId-only) → no longer required; filled origins still validated.
- Rules created on non-http tabs were un-creatable (site default + empty
  origin) → now default to All-sites scope.

Disputed items resolved by evidence: port-bearing Fetch URL patterns and
response-stage `continueRequest` both proven by e2e on `:18080`/`:18081`.

## 8. Honest gaps — do not assume verified

- **Branded Chrome ≥137 / Edge / Brave**: `--load-extension` is browser-
  blocked; e2e used bundled Chromium. Behavior is *expected* identical
  (same engine/APIs) but only manual-verified per `docs/RESULTS.md`.
- **Firefox runtime**: manifest lint clean; behavior is manual-only.
  Its global-adapter path is logically verified (shared gate) but has no
  automated runner.
- **This-tab scope** is unit-tested at the gate; the popup rebinding flow
  is manual-only.
- Selected-sites scope shares the site-scope code path (unit + e2e for
  site); multi-origin checkbox UX is untested in a browser.

## 9. Suggested review questions

- Can any scope escape its boundary? (`ruleScopeMatches` in filters.ts —
  destination-only, initiator never consulted; tabId stripped on
  load/import/export/duplicate.)
- Is master-OFF airtight? (reconcile's `need` formula; adapter gate is the
  second wall — suspended/master-off still blocks at the gate even if an
  adapter remains attached.)
- Can a paused request deadlock the network? (single owner per requestId,
  30s watchdog passthrough, stop() drains.)
- Does v1→v2 migration preserve order/ids/names? (schema tests; backup key
  retained before rewrite.)
- What does Reset & open *not* clear? (history excluded by design —
  `RESET_DATA` list is explicit.)

## 10. How to reproduce the proof

```powershell
cd C:\work\tools\burp_ext
npm test                              # 74 unit
npx tsc --noEmit; npx eslint .        # static
$env:NR_TEST_HOSTS='1'; npm run build # test manifest
npx playwright test                   # 9 e2e
Remove-Item Env:\NR_TEST_HOSTS
npm run build; npm run package        # clean release zips
```

Manual smoke: `npm run demo`, load `dist/chromium` unpacked, master ON,
All-sites rule `445→999`, submit the demo form, read the server receipt.
