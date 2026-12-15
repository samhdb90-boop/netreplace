> For this test build, see [0.2.1 changes and verification limits](docs/RELEASE-0.2.1.md). Earlier test results below apply to previous builds.

# NetReplace

Ordered HTTP match-and-replace rules for developers and QA — a Manifest V3
browser extension for sites you **own or are authorized to test**.

It is *not* a Burp Suite replacement and does not claim parity: it applies
saved find/replace rules to request/response bodies and named headers inside
the browser, gated by a master switch and per-rule scopes (all sites /
selected sites / this site / this tab).

## Quick start (60 seconds)

1. Build: `npm ci && npm run build` → `dist/chromium`, `dist/firefox`.
   (Or use `release/NetReplace-Chromium.zip` — see `docs/START-HERE.md`.)
2. Chrome/Edge/Brave: `chrome://extensions` → Developer mode → **Load
   unpacked** → select `dist/chromium`. Firefox: `about:debugging` → This
   Firefox → **Load Temporary Add-on** → `dist/firefox/manifest.json`.
3. `npm run demo` starts the local fixture server (`http://127.0.0.1:18080`).
4. Open `http://127.0.0.1:18080/` → click the extension icon → turn the
   **master switch ON** → **New rule** → "Request body" → scope **This
   site** → Find `445` → Replace `543` → **Save** → approve the site
   permission → click **Submit once** on the page.
5. The server receipt shows `{"id":"543","reference":"543"}` received exactly
   once, and the popup counts 2 replacements. Master **OFF**, submit again →
   the server sees the original payload.

See `docs/START-HERE.md` for install steps, `docs/ARCHITECTURE.md` for design,
`docs/LIMITATIONS.md` for what is *not* transformed, and `docs/RESULTS.md` for
the tested browser/version matrix.

## Commands

| Command | Purpose |
|---|---|
| `npm ci` | install from lockfile |
| `npm run typecheck` | strict `tsc --noEmit` |
| `npm run lint` | eslint (flat config) |
| `npm test` | Vitest unit suite (engine/schema/codecs/selectors) |
| `npm run demo` | local two-origin fixture server (dev only) |
| `npm run build` | `dist/chromium` + `dist/firefox` |
| `npm run package` | `release/*.zip` + START-HERE |
| `NR_TEST_HOSTS=1 npm run build && npm run test:e2e` | Playwright Chrome e2e |

## Layout

```
src/shared/        pure core: types, schema, engine, scope, activity, store
src/shared/engine/ regex (pike VM), transform, jsonp, form, xml, filters
src/adapters/      browser contract + chromium (CDP Fetch) + firefox (webRequest)
src/background/    global controller (master switch + tab reconcile) + worker entry
src/ui/            popup, manager, shared components, theme
server/fixture.mjs two-origin synthetic demo/test server (dev only)
tests/unit         Vitest suite
tests/e2e          Playwright Chromium suite
manifest/          per-target manifests → dist/<target>/manifest.json
scripts/           build, icons, package
```

## Safety notes

- Rule text and exported JSON **can contain sensitive values** — populate them
  from synthetic data only; the extension never inspects live traffic to fill
  the editor.
- Activity logs record origin/method/rule/count only — never paths, queries,
  bodies, header values or credentials.
- Nothing is sent to any remote service; there are no analytics.
