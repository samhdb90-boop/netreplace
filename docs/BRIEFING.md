# NetReplace — Independent Review Briefing

**Audience:** human + AI reviewers. This document describes what was built,
how it works, what is proven, and what is not — without requiring code access.
Everything claimed here maps to a file or a test you can run.

---

## 1. What it is

NetReplace is a **Manifest V3 browser extension** that applies ordered,
user-written match-and-replace rules to HTTP traffic **inside the browser**
— "Burp-like" request/response rewriting for developers and QA, on sites you
own or are authorized to test. It is explicitly **not** a Burp replacement.

Two builds share one codebase:

| | Chromium build | Firefox build |
|---|---|---|
| Request **body** | ✅ CDP Fetch (`chrome.debugger`) | ❌ impossible — no supported API |
| Response **body** | ✅ CDP Fetch | ✅ `webRequest.filterResponseData` |
| Request/response **headers** | ✅ CDP Fetch | ✅ blocking `webRequest` |

Unavailable targets are shown as such in the UI — never silently changed
or substituted.

## 2. The one-minute user story

1. Load unpacked → open your test site → click the icon → **New rule**.
2. "What to change": **Change what I send** → Find `445`, Replace `543` →
   **Save & start on this tab**.
3. Browser asks for the site permission; Chrome shows a *"NetReplace is
   debugging this browser"* notice while the session runs (that's the
   debugger API doing interception; Stop dismisses it).
4. Submit a form → the **server** receives `543` where the page sent `445`.
   Popup counts replacements. **Stop** → original bytes flow again.

## 3. Architecture (what connects to what)

```
UI (popup + manager page, React)
        │  typed chrome.runtime messages only
Background worker
        │  per-tab SessionManager: scope auth, lifecycle, activity ring
Adapter (per browser)
        │  Chromium: debugger + Fetch.requestPaused (request & response stages)
        │  Firefox: blocking webRequest + filterResponseData
Pure engine (no browser APIs)
        │  filters → selectors → matcher → per-rule atomic commit → validate
        └─ same code path for live traffic AND "Test this rule" preview
```

Key design properties:

- **Explicit sessions.** Nothing happens until the user clicks Start on a
  specific tab. Sessions are per-tab, bound to the tab's top-level origin
  plus explicitly approved API origins; navigating away or closing the tab
  stops them; nothing resumes after a browser restart; **Stop all** blocks
  new transforms first, then drains in-flight work.
- **Runtime permissions.** Host access is *optional* and requested at Start
  time per origin — no `<all_urls>` static grant. Full permission
  justification table is in `docs/ARCHITECTURE.md`.
- **Pure engine.** The rule engine has zero browser dependencies — it is
  unit-tested in isolation and reused verbatim for previews, so "what the
  test shows" equals "what the wire gets".
- **Ordered rules, atomic commits.** Rules run top-down, each sees the
  previous output. A rule either commits a fully validated edit or nothing
  (a failed rule leaves the body untouched — including inside form-field
  selectors, which roll back partial edits).
- **Bounded regex.** A hand-written NFA (pike VM) — no catastrophic
  backtracking, step cap + time budget, compile-time rejection of
  patterns that can match empty, `$1`–`$9`/`$$` replacement syntax,
  literal mode treats `$`/`\` as verbatim.
- **Precise selectors.** Whole body; RFC 6901 JSON pointers via a *lossless*
  JSON tokenizer (edit re-inserts without reserializing, duplicate keys are
  refused as ambiguous, scalars need whole-value + same-type replacement);
  form-field selectors decode name/value, edit, and re-encode preserving
  order, repeats and untouched encoding.
- **Honest byte handling.** UTF-8 text only, declared+actual size caps
  (default 1 MiB, max 5 MiB), ≤8 concurrently buffered bodies, ≤10 000
  edits per stage, ≤1024-char patterns, 30 s pause watchdog passthrough,
  drain-on-stop, single owner per paused request.
- **Privacy.** Activity log stores origin/method/rule/count only — never
  paths, queries, bodies, or header values. No analytics, no remote calls,
  no remote code.
- **Headers policy.** Only custom `X-*` headers are editable, minus a
  denylist of routing/security-sensitive names; cookie/credential/framing/
  security headers and pseudo-headers are never touchable.

## 4. What is deliberately NOT transformed

Compressed bodies (gzip/br/deflate), non-UTF-8/undecodable text, multipart,
binary, streams, SSE, WebSocket frames, ranges, redirect bodies, HEAD,
bodyless statuses, unknown frames/workers, restricted pages, private
windows — all pass through untouched and are *counted as skipped with a
reason*, visible in the "Why didn't it work?" UI. Full list:
`docs/LIMITATIONS.md`.

## 5. Verification evidence (run these yourself)

| Check | Command | Result |
|---|---|---|
| Strict typecheck | `npm run typecheck` | clean |
| Lint | `npm run lint` | clean |
| Unit tests (engine/schema/codecs/selectors/regex, 65 tests) | `npm test` | all pass |
| **Chromium e2e — server-side receipt proof** | `NR_TEST_HOSTS=1 npm run build && npx playwright test` | **3/3 pass** on Chromium 160 |
| Firefox manifest | `npx web-ext lint --source-dir dist/firefox` | 0 errors |
| Manual procedure (any browser) | `docs/RESULTS.md` §procedure | scripted steps + expected outputs |

The e2e proves the real thing, not a mock: a Playwright-launched browser
loads the actual built extension, a rule is created through real extension
messaging, and the **fixture server's receipt** confirms `{"id":"543",
"reference":"543"}` arrived exactly once — then, after Stop, that the
original `445` arrives. The response test proves the page receives edited
bytes while the server sent originals.

**Not yet proven (stated plainly):**
- Branded Chrome ≥137, Edge, Brave — automated extension loading is blocked
  by those browsers; e2e runs on bundled Chromium. Same code, unverified
  on branded builds (manual procedure provided).
- Firefox runtime behavior — manifest is linted clean; live interception
  is manual-verification only (request-body is unavailable there anyway).
- CDP edge semantics (binary `postData` fidelity, `Fetch.continueResponse`
  version availability) — defensive handling is in place, live coverage thin.

## 6. Review history already applied

Two independent code-review passes (≈40 findings) plus a fix-verification
pass. Worth knowing because they show what the code *isn't*:

- A request-body rule could originally rewrite **responses** (direction was
  not enforced in the body stage) — fixed, regression-tested.
- Case-insensitive literal matching could corrupt splice offsets on
  variable-length folds (`İ`, `ŉ`) — fixed with length-preserving folding.
- `upsertRule` stored unvalidated rules — a malformed persisted rule could
  have wiped the whole config on next load; now validated at write +
  quarantined instead of destroyed at load.
- Adapter cleanup leaks, form-field non-atomic commits, merged `\n` headers,
  header denylist gaps, import caps/conflicts, settings/undo UI defects —
  all fixed and covered by tests.

## 7. Repository map (what a reviewer should ask for)

```
src/shared/          pure core: types, schema, store, scope, activity
src/shared/engine/   regex (pike VM), transform, jsonp, form, xml, filters
src/adapters/        contract + chromium (CDP) + firefox (webRequest)
src/background/      session manager + message router
src/ui/              popup, manager, shared editor, theme
server/fixture.mjs   two-origin local demo/test server (dev only)
tests/unit|e2e       Vitest + Playwright
manifest/            per-target manifests → dist/<target>/manifest.json
scripts/             build, icons, package
docs/                START-HERE, ARCHITECTURE, LIMITATIONS, RESULTS
release/             NetReplace-Chromium.zip, NetReplace-Firefox.zip
```

## 8. Questions a reviewer should be able to answer from this + the repo

1. Can a rule silently rewrite traffic on a site the user never approved?
   *(No — per-tab session + per-origin runtime grant + per-request recheck.)*
2. Can a rule corrupt a response and serve wrong bytes?
   *(Per-rule atomicity + media-aware post-validation; failure = passthrough.)*
3. Does the regex engine DoS on pathological patterns?
   *(NFA, step cap, time budget, empty-match rejection, size limits.)*
4. Does anything leak sensitive data in logs/exports?
   *(Activity stores origin/method/count only; exports are explicit and
   documented to contain rule text verbatim.)*
5. What breaks and how does the user find out?
   *(Skip reasons are counted and surfaced in "Why didn't it work?".)*
