> For this test build, see [0.2.1 changes and verification limits](RELEASE-0.2.1.md). Earlier test results below apply to previous builds.

# NetReplace — limitations

Honest list of what is not transformed, and why. Never represented as
supported elsewhere.

## Browser targets

| Target | Chrome/Edge/Brave | Firefox |
|---|---|---|
| Request body | supported (CDP Fetch) | **unavailable** — Firefox has no supported request-body rewrite path |
| Response body | supported (CDP Fetch) | supported (`filterResponseData`) |
| Request header | supported (CDP) | supported (blocking webRequest) |
| Response header | supported (CDP) | supported (blocking webRequest) |

Imported rules whose target is unavailable are preserved but **inactive** on
that browser, with a reason — their direction is never changed.

## Payloads

- **Compressed bodies skipped** (gzip/br/deflate in v1). Re-encoding changes
  bytes the user can't preview; decompressed-length caps can't be guaranteed.
- **Only UTF-8 text** in these media types: `text/plain`, `text/html`,
  `text/css`, `text/javascript`, `application/javascript`, `application/json`,
  `application/*+json`, `application/xml`, `text/xml`, `application/*+xml`,
  `application/x-www-form-urlencoded`.
- Multipart, binary, downloads, streaming, SSE, WebSocket frames, ranges,
  redirect bodies, HEAD, 1xx/204/304: skipped.
- Bodies declared or measured over the configured limit (default 1 MiB, cap
  5 MiB): skipped. Declared lengths are only a pre-check — actual bytes are
  checked after read, but very large declared responses are refused *before*
  reading.
- Bodies the browser never exposes to the extension (truncated `postData`,
  cache-only responses that bypass the filter) → passed through + logged.

## Headers

- Only **custom `X-*` test headers** are editable (e.g. `X-Demo`,
  `X-QA-Mode`) minus a denylist (`X-Forwarded-*`, `X-Real-IP`,
  `X-Frame-Options`, `X-Content-Type-Options`, `X-XSS-Protection`,
  `X-WebKit-CSP`, `X-Download-Options`, `X-Permitted-Cross-Domain-Policies`,
  DevTools internals). Cookie/credential/routing/framing/security-policy and
  pseudo-headers are never edited. Duplicate fields are never merged;
  `Set-Cookie` arrays pass through untouched.

## Engine

- Regex features beyond the documented subset (look-around, backreferences,
  named/atomic groups, `\p`, `>64` bounded repeats, negated shorthands inside
  classes) are rejected at save time.
- Case-insensitive matching folds single UTF-16 units only (multi-unit folds
  like `İ` and astral characters are not folded).
- `.` excludes all line terminators (`\n`, `\r`, `\u2028`, `\u2029`); no DOTALL.
- Small divergences from native JS regex, accepted and tested: `[]`/`[^]`/
  leading-`]` parse POSIX-style; stacked quantifiers (`a{2}{3}`) accepted;
  `$nn` (two digits) in a replacement is an error (only `$1`–`$9`, `$$`);
  a group that exists but didn't participate expands to `''`; a group index
  beyond the capture count fails the rule.
- A stage processes at most 10 000 committed edits; patterns over 1 024
  chars are rejected.
- Matching is synchronous and bounded by a measured time budget + step cap;
  a timer cannot interrupt a synchronous match, so oversized inputs are
  rejected *before* matching rather than mid-way.

## Master switch & scopes

- Master OFF means nothing is attached or transformed — rules stay saved.
  The optional `resume` setting controls whether ON survives a browser
  restart; without it the doc loads with master OFF.
- Scope `this tab` binds to a live `tabId`; the binding is deliberately
  session-only (stripped on load/import/export and rule duplication) — a
  copied or reloaded tab-scope rule must be rebound.
- The Chromium per-tab adapter grants Fetch patterns per scope origin
  *host*; ports are enforced at runtime (protocol limit).
- At most 8 simultaneous buffered bodies across all tabs; excess is skipped
  (`buffer-limit`), never queued while paused.
- Subresource contexts: only requests the browser reports are intercepted.
  Same-origin iframes are covered by Fetch where the browser reports them;
  unidentifiable frames/workers are skipped.
- Interception state is memory-only. Chromium's "debugging this browser"
  notice is visible while interception runs — by design; master OFF clears
  it.
- Reset & open clears site data via `browsingData` (cookies, localStorage,
  indexedDB, service workers, cache storage, file systems, webSQL) — never
  history. Engines that reject a category degrade to *partial*, reported in
  the popup; the preset page still opens.

## Privacy

- Activity ring: 200 entries, memory-only, origin+method+rule+count only.
- Rule `find`/`replace` may contain sensitive strings by user choice — never
  populated from captured traffic. Exports include them verbatim.
