> For this test build, see [0.2.1 changes and verification limits](RELEASE-0.2.1.md). Earlier test results below apply to previous builds.

# NetReplace — architecture

## Layers

```
┌────────────────────────────────────────────────────────────┐
│ UI (React)  popup/  manager/   — never intercepts anything  │
├─────────────────────── messages ───────────────────────────┤
│ background/index.ts  message router + tab/nav lifecycle     │
│ background/sessions.ts  GlobalController: master, reconcile │
├─────────────────────── contract ───────────────────────────┤
│ adapters/chromium.ts  chrome.debugger + CDP Fetch           │
│ adapters/firefox.ts   blocking webRequest + filterResponse  │
├─────────────────────── pure core ──────────────────────────┤
│ shared/engine/*  filters→selectors→matchers→validated edits │
│ shared/schema.ts shared/store.ts shared/scope.ts            │
└────────────────────────────────────────────────────────────┘
```

The **rule engine is pure**: no browser APIs, no storage, no networking.
Popup preview, "Test this rule", and live interception all run the same
`runBodyStage`/`runHeaderStage` functions.

## Manifests and permissions

Two MV3 builds share one codebase; `__TARGET__` selects the adapter at build
time. Permissions, and why each exists:

| Permission | Chromium | Firefox | Why |
|---|---|---|---|
| `debugger` | ✓ | — | CDP Fetch interception (the only supported body-rewrite path) |
| `webRequest` | — | ✓ | header + body observation points |
| `webRequestBlocking` | — | ✓ | modify headers before send/receive |
| `webRequestFilterResponse` | — | ✓ | response body stream editing |
| `storage` | ✓ | ✓ | local config document |
| `tabs` | ✓ | ✓ | tab identity/state for per-tab sessions |
| `webNavigation` | ✓ | ✓ | tab lifecycle for attach coverage |
| `optional_host_permissions http(s)` | ✓ | ✓ | runtime per-origin grants for rule scopes |
| `browsingData` (optional) | ✓ | ✓ | Reset & open site-data clearing |

No remote code, no analytics, no `content_scripts`, no `<all_urls>` static
grant. The debugger permission triggers Chromium's visible "debugging this
browser" infobar during a session — intentional and documented to the user.

## Interception model (Chromium)

Per attached tab: `chrome.debugger.attach(tab, '1.3')` → `Fetch.enable` with
patterns rebuilt on every doc revision to cover the current scope origins
(host patterns; ports enforced at runtime), stages narrowed to what active
rules need.

- **Request stage**: header edits via `continueRequest {headers}`; body edits
  via `continueRequest {postData: base64(newBody)}` — only when the paused
  request actually carried `postData`; `hasPostData` without bytes → pass
  through + logged `missing-postdata` (never guessed/rebuilt).
- **Response stage**: header-only edits → `continueResponse` (fallback:
  `getResponseBody` + `fulfillRequest` with the original bytes). Body edits →
  `getResponseBody` (bounded by `maxBufferedBodies`, size preflight from
  Content-Length AND post-read byte check) → `fulfillRequest` with reconciled
  headers (fresh Content-Length, stale `ETag`/`Content-MD5`/`Content-Encoding`
  dropped).
- Every paused requestId has exactly one owner/resolution, a 30 s watchdog
  passthrough, and `stop()` drains all outstanding pauses before detach.

## Interception model (Firefox)

A **global** adapter: one `onBeforeSendHeaders`/`onHeadersReceived` blocking
registration on all `http(s)` URLs, plus `filterResponseData` inside
`onHeadersReceived` (early enough for Firefox's cache). Scope checks happen
at runtime per request — the registration is broad, the gate is not.
Bodies are buffered whole up to `maxBodyBytes`; overflow flushes original
chunks in order and passes the rest through exactly once; filters always
close/disconnect. Request-body rewriting is **not offered** (no supported
path).

## Master switch, scopes & lifecycle

- **Master ON/OFF** (`doc.master.on`) is the single gate: OFF = no attach,
  no transform, everywhere. `master.resume` decides whether ON persists
  across browser restarts — with `resume=false` the doc loads as OFF.
- **Scopes** per rule: `all` (every authorized destination), `sites` (a
  checked list of origins), `site` (the destination equals the rule's
  `destinationOrigin`), `tab` (this site **and** `tabId` match — rebound per
  session, stripped on load/import/export/duplicate).
- **Reconcile** (`sessions.ts`): `need = masterOn && !suspended &&
  hasEffectiveRules`. Per-tab adapters attach on eligible tabs (any
  applicable rule — any scope can match the tab's top origin, or an armed
  tab); the global adapter starts/stops once.
- **Armed tabs**: `openWithRules` creates an `about:blank` tab flagged
  armed so it attaches *before* its first navigation — used by Reset &
  open and "open preset with rules".
- Every paused request's destination origin is re-checked at runtime — the
  browser's host grant may be broader, NetReplace's is not.
- Tab close → detach. Debugger detach → `degraded` state, no auto-reattach.
  Interception state is memory-only.
- **Reset & open** (`browsingData`): suspend → clear site data (all
  categories except history; per-origin when `mode:'site'`) → resume →
  open the preset URL in an armed tab. Suspension gates transforms, never
  arming; the preset tab always opens even if the reset is partial.
- `setMaster off` first flips state so no new transformation is admitted,
  then drains pending work; it cannot un-send already-committed changes.

## Data model

`chrome.storage.local` key `netreplace.doc.v2`: `{version:2, revision,
profiles, groups, rules, activeProfileId, master:{on,resume}, settings}`.
All writes go through `DocStore.apply(DocOp)` — a single queued writer with
a bump-on-write revision; every persist failure still notifies listeners.
v1 documents migrate on load (rules gain `scope:{kind:'site'}`, master
defaults OFF) with a `.bad`/backup key retained. Rules are ordered inside
each profile (`ruleIds` = priority).

## Rule execution (per stage)

1. Filters vs **original** metadata: rule scope vs destination origin and
   tabId, methods, path (exact/prefix with segment boundary), media list.
2. Eligible rules top-down, each sees the previous output (no
   fixpoint loop).
3. Selectors: `whole` | RFC 6901 `json-pointer` (lossless tokenizer; scalars
   need whole-value + same-type) | `form-field` (decoded name/value, order +
   repeats + untouched encoding preserved).
4. Matchers: literal (`$`/`\` verbatim) or SafeRegex — a bounded pike VM
   (no catastrophic backtracking, step + wall-clock budgets, `$1`–`$9`/`$$`
   expansion, empty-match patterns rejected).
5. Per-rule atomic commit: all edits planned and validated (media-aware:
   JSON/XML re-parse) before applying; failure rolls back that rule only.
   Only committed edits count.
6. Budgets: ≤1 MiB body (to 5 MiB), ≤10 000 edits/stage, ≤1024-char
   patterns, ≤8 concurrent buffered bodies, measured ms budgets.

## Skipped by design

Compressed bodies, non-UTF-8/un-decodable text, multipart, binary, streams,
event streams, WebSocket frames, ranges, redirect bodies, HEAD, bodyless
statuses, `Set-Cookie`/credential/framing/security headers, pseudo-headers,
merged duplicate fields, unknown frames/workers, restricted pages, private
windows.
