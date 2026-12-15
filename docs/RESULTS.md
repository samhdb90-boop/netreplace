> For this test build, see [0.2.1 changes and verification limits](RELEASE-0.2.1.md). Earlier test results below apply to previous builds.

# NetReplace v2 — verified results table

Statuses: **supported** (verified end-to-end on a real browser), **restricted**
(verified partial), **unavailable** (no supported API), **unverified**
(implemented, no executed browser proof yet — see manual procedure).

## Browser versions in this environment

| Browser | Version |
|---|---|
| Chrome | 157.0.8103.39 |
| Edge | 159.0.4402.55 |
| Firefox | 162.0 |

## Capability matrix (verified)

| Target | Chrome‡ | Edge | Brave | Firefox |
|---|---|---|---|---|
| request-body | **supported** | unverified* | unverified* | **unavailable** |
| response-body | **supported** | unverified* | unverified* | unverified† |
| request-header | unverified* | unverified* | unverified* | unverified† |
| response-header | unverified* | unverified* | unverified* | unverified† |

‡ Verified on Playwright-bundled Chromium 160 via automated e2e
(`tests/e2e/chromium.spec.ts`) with server-side receipt proof — branded
Chrome ≥137 blocks `--load-extension`, so automation uses Chromium.
\* Implemented + unit-tested; run `NR_TEST_HOSTS=1 npm run build` then
`npx playwright test` on each branded browser manually to promote.
† Implemented; no automated Firefox runner — use the manual procedure below.

## v2 feature coverage (e2e-proven on Chromium)

| Feature | Status | Evidence |
|---|---|---|
| Master ON/OFF switch | **supported** | e2e: `setMaster` on/off gates all interception |
| Scope: All sites | **supported** | e2e: one rule rewrites on both fixture origins |
| Scope: This site | **supported** | e2e: rewrite on :18080, :18081 untouched |
| Scope: Selected sites | implemented | scope-eval unit tests; same code path as This site |
| Scope: This tab | implemented | gate code reviewed; no automated harness |
| Redirect-hop reevaluation | **supported** | e2e: 302 → final body rewritten |
| Live rule toggle (no reattach) | **supported** | e2e: disable/enable mid-session |
| 50 concurrent requests | **supported** | e2e |
| Reset & open (site reset → preset tab under rules) | **supported** | e2e: browsingData.remove + preset tab attaches + rewrite live |
| v1 → v2 doc migration | **supported** | unit tests (scope injected, master OFF, backup) |
| Toolbar badge (ON/degraded state) | implemented | `broadcast()` sets badge text/color |

## Executed checks

| Check | Where | Result |
|---|---|---|
| Unit suite (74 tests): engine, schema, migration, scope matching, regex VM, preset-URL validation | `npm test` | PASS |
| Typecheck strict | `npm run typecheck` | PASS |
| Lint | `npm run lint` | PASS |
| Build both dists | `npm run build` | PASS |
| Chromium e2e — 9 tests: request-body (server receipt), response-body, site-scope isolation, all-sites, redirect hop, live toggle, 50-concurrent, reset & open, popup render | `NR_TEST_HOSTS=1 npm run build` + `npx playwright test` | **PASS (9/9, Chromium 160)** |
| Firefox manifest lint/install smoke | `npx web-ext lint --source-dir dist/firefox` | **PASS — 0 errors**, 3 warnings (bundled-React innerHTML, consent hint) |
| Firefox manual procedure | below | not executed |

## Bugs caught by testing/review this cycle

- `hostnames` in `browsingData.RemovalOptions` is Firefox-only — Chrome throws
  "Unexpected property", which would have made Reset & open always fail on
  Chromium. Caught by the new reset e2e; now target-gated.
- Reset→open dead-end (deep review F1): suspension gated arming, so the
  preset tab could never attach. Resume now precedes open; open is
  unconditional. E2E-verified.
- Per-tab replacement counters/lastWhy were never populated for the global
  Firefox adapter — moved to a shared per-tab stats map.
- Activity-ring flood: header stage emitted one skip outcome per header ×
  per rule; header-name check now precedes scope checks so non-matching
  headers emit nothing.
- `onTabCreated` clobbered the armed flag; armed tabs now stay armed on
  restricted-page navigations only until a real URL lands.

## Manual verification procedure (deterministic)

1. `npm run demo` (fixture server on :18080/:18081).
2. Load `dist/chromium` in Chrome via `chrome://extensions` → Load unpacked
   (repeat separately for Edge/Brave/Firefox-temporary).
3. Open `http://127.0.0.1:18080/`. Extension icon → master switch ON →
   **New rule** → "Request body" → scope **This site** → Find `445`
   Replace `543` → Save → approve permission.
4. Click **Submit once** on the page.
   Expected: Sent `{"id":"445","reference":"445"}`; server receipt shows
   `{"id":"543","reference":"543"}`; count = 1; popup shows 2 replacements.
5. Master OFF → **Submit once** → receipt shows the original body.
6. Response rule: New rule → "Response body" → Find `445` Replace `999` →
   **Fetch once** → page shows `server says 999 for you` while the server
   sent `…445…`.
7. Scope check: set the rule scope to **All sites** → requests to
   `http://127.0.0.1:18081` are also transformed; **This site** leaves them
   untouched.
8. Reset & open: Manager → Settings → preset `http://127.0.0.1:18080/` →
   popup footer **Reset & open** → new tab opens at the preset with rules
   already attached; site data (cookies/localStorage/etc.) cleared.
9. Firefox: request-body shows **unavailable**; verify response-body on
   `/payload` and header demos (`/dup-headers`, `/headers-echo`).

## Known failures / untested items

- Brave not installed in this environment → unverified.
- `Fetch.continueResponse` (header-only fast path) depends on Chrome
  version — fallback (`getResponseBody`+`fulfillRequest`) is implemented
  and exercised.
- This-tab scope binding is exercised only via unit-level gate tests —
  the popup rebinding flow is manual-verification only.
- ZIP install verified independently of repo — after `npm run package`,
  extract `release/NetReplace-Chromium.zip` to a scratch dir and Load
  unpacked.
