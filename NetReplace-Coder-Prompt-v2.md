# NetReplace | Implementation brief for the coding agent

Build and test a desktop browser extension for developers and QA teams to apply ordered HTTP match-and-replace rules on applications they own or are authorized to test. Deliver a working repository and installable development builds. Follow the decisions and milestones below. Do not stop after writing a plan. Do not claim full Burp Suite parity.

## 1. Define success from the user's perspective

A first-time user can open their test site, select **New rule**, choose what to change, type **Find** and **Replace with**, see an example and click **Save & start on this tab**. No code, proxy setup, HTTP vocabulary or visit to the settings page is required. Explain browser permission prompts before they appear. Never change traffic merely because the user opened the popup or saved a draft.

Use this as the first end-to-end acceptance test. On the included local demo, select **Data sent by this page**, find 445 and replace with 543. With replace-all on, submit once.

- Original payload is {"id":"445","reference":"445"}.
- The server must receive {"id":"543","reference":"543"} exactly once on supported browsers.
- Show the original input, the server's recorded result and a replacement count of 2. The demo uses synthetic values only.
- Stop and submit again. The server receives the original payload exactly once.
- On Firefox, show why this target is unavailable before editing. Offer the equivalent **Data received by this page** demo. Verify the server sent the original and the page received the edited result.

## 2. Browser contracts

Ship two Manifest V3 builds sharing one UI, rule engine, storage schema and test suite. Target current stable desktop releases. Verify each browser independently.

| Target | Chrome, Edge, Brave | Firefox |
| --- | --- | --- |
| Data sent by this page | Complete supported request text via CDP Fetch | Unavailable |
| Data received by this page | Supported response text via CDP Fetch | Supported response text via webRequest.filterResponseData |
| Request header value | Supported named fields via CDP | Supported named fields via blocking webRequest |
| Response header value | Supported named fields via CDP | Supported named fields via blocking webRequest |

These are implementation targets. Populate the published compatibility matrix from real test results. Distinguish supported, unavailable, restricted and unverified. A successful Chrome test proves only Chrome. Never silently substitute a visual page edit, a fetch/XHR monkey patch or a replayed request. Firefox's request-body inspection is insufficient for outgoing body replacement. Preserve incompatible imported rules as inactive with a reason. Never change their direction.

Use TypeScript in strict mode, React, Vite, npm with lockfile, Vitest and browser integration tests. Bundle everything locally. No external proxies, certificate installation, VPN, native helper, remote debugging port requirement, cloud services, analytics, remote executable code or arbitrary user scripts. The local test server is development-only. No enterprise policies, custom browser builds or security settings changes required.

Use a Chromium extension service worker and a Firefox-compatible MV3 background scripts/event page build. Register event listeners synchronously at startup. Isolate browser-specific APIs in adapters. Keep the popup independent of interception so closing it never stops an active session. Use a shared interface for capabilities, start, stop, stopAll, status, configuration updates and sanitized activity events. Keep the pure transformation function independent of UI, storage and networking. Generate separate manifests and explain every permission. Request only the permissions actually needed, including Chromium debugger access and Firefox webRequest, blocking, response filter and applicable host permissions. Prefer runtime site grants where supported.

## 3. Resolve feasibility before building the full UI

Read the official references at the end and check the installed browser versions. Record which APIs are experimental. First build a loopback demo and a minimal vertical slice for each adapter. Prove each supported cell above independently, then combined header and body changes. Include a duplicate response header and non-ASCII payload.

If a browser cannot safely perform an operation, disable just that operation for the affected browser or traffic type, give a specific reason and continue the other milestones. Document the evidence and any unmet acceptance criteria. Never make an unsupported capability appear to work. If a browser is unavailable in the build environment, implement its adapter, provide reproducible manual checks and report it as unverified.

## 4. A simple interface with advanced controls

**Popup.** Show the current site and one primary action that changes between Start on this tab and Stop on this tab. Show Off, Starting, Active, Stopping, Permission needed or Disconnected with text and icon. Include New rule, Manage rules, enabled and applicable rule count, session replacements, and a visible Stop all button. Stop all acts immediately without confirmation. Avoid contradictory on/off switches. Explain “No rules for this site” separately from a connection failure. Report active tabs even if this tab is inactive.

**Quick editor.** Default to received data, this exact origin, literal text, case-sensitive, all occurrences and all supported methods. Use a dropdown for the four targets. For headers require a field name and explain that Find applies to its value. Keep Advanced collapsed. Show a local editable sample with highlighted before/after differences, occurrence count, and warnings. Provide Save only and Save & start. A blank replacement removes matched text and requires a clear confirmation. Reject blank Find. Persist an unfinished draft for the current editor session without saving sample bodies. Never use captured traffic as a sample automatically.

**Advanced.** Method, exact path or path prefix, content type, case sensitivity, first/all, regex, group and profile. Show a readable summary such as “Change all 445 to 543 in JSON sent to this site under /orders.” Include Test this rule and Test active rules using the same transformation code as live execution. Explain why a sample was skipped. Do not send a network request from preview.

**Manager.** Provide a searchable, filterable, full-page table with enable checkbox, name, target, Find, replacement, scope, count, edit, duplicate, delete with undo, drag ordering and keyboard move up/down. Mask rule values until revealed. Add profile selection, group toggles, bulk enable/disable, JSON import/export, local activity and settings. One active profile at a time. Duplicate rules start disabled. Support light/dark/system themes, keyboard operation, visible focus, readable contrast and labels for screen readers. Keep state synchronized across open views.

### Everyday workflow and precision controls

- Make the four choices readable. Put “Change what I send” and “Change what I receive” first. Put the two header choices under Advanced. Remember the last successful choice per site. Keep the site visible next to Start. A returning user with a saved rule can start on the current tab in one click after permissions are granted. Opening the popup never starts a session.
- Offer two optional presets beside plain text. “Change a JSON field” lets users paste a synthetic example, select a field from a tree and edit that field only. “Change a form field” uses the decoded field name and explicitly selects first or all repeated values. Keep regex off by default. Never inspect live traffic to populate the editor.
- Persist a selector kind (whole text, JSON pointer or form field) and selector value. For JSON use RFC 6901 exact paths, including array indices. Match and replace inside the selected string value only. For numbers, booleans and null require a whole-value match and a valid same-type replacement. Use a lossless token parser to edit just the selected span. Preserve neighboring bytes, escapes outside the edit, large integers and formatting. Reject ambiguous duplicate keys, missing fields, wrong media types and invalid results with a reason. Apply selectors to the current intermediate body in rule order. Test that changing /id leaves /reference unchanged even when both equal "445".
- Show a local “Why didn't it work?” view with the most recent known reason and one relevant action. Distinguish stopped, wrong site, missing permission, no matching text, unsupported payload, size limit and disconnected debugger. When no eligible event was seen, say so without guessing. Show how to approve a separate API origin manually. Never widen scope automatically.
- Show a clear active badge per tab, a pause control that keeps saved rules, and Undo for the last rule edit. Explain that Undo affects future traffic only. On Chromium explain the visible debugging notification before first use and how to stop it. If another debugger disconnects the extension, update the badge immediately.
- Add an offline practice example in the popup that uses the pure rule engine with synthetic data. Mark it “Preview only”. Keep the separate server receipt test as the proof of outgoing changes. Give the user a simple test result for that demo with original, received and number of submissions.
- Usability acceptance test on Chrome and Edge separately. From a fresh profile install the ready-made folder, create the first rule without opening Advanced, close the popup, submit, verify the server receipt, stop, and submit unchanged. Then restart the browser and verify one-click activation of the saved rule. Record actual steps and permission prompts.

## 5. Scope, lifecycle and privacy

- Start disabled. A saved rule, a site permission and a running tab are separate states. Apply only when the tab is explicitly started, its top-level origin is approved, the destination origin is approved for that tab, and the active rule matches. Show the effective scope before Start.
- Default to the current exact HTTP(S) origin including scheme and effective port. Parse URLs with URL, never substring-match hostnames. No global wildcard. Support multiple explicitly selected tabs. Adding a separate API origin requires explicit confirmation. Explain if the browser's permission is broader than the runtime origin check.
- Check scope again at each stage and redirect hop. Stop on navigation away from the approved top-level origin. Ignore requests with unknown ownership, restricted pages, private windows and unrelated background traffic. Handle same-origin frames where verified. Skip unapproved or unidentifiable frames and workers. Document service worker, cache and child-target coverage.
- Stop all first prevents new transformations, then safely releases pending work and tears down owned sessions. It cannot undo already sent changes. Never detach another tool's session. Handle tab closure, permission loss, debugger conflicts, user cancellation and background restarts. Reconcile live sessions against session-only authorization. If uncertain, stop safely. Never resume on browser restart. Never hide the browser's debugging notification or auto-reattach after a user disconnects.
- Persist configuration locally. Keep activity in a bounded in-memory or session-only ring of 200 entries. Clear logs and reset counters separately. Record time, tab, origin, method, direction, rule ID/display name, replacement count, outcome and short reason. Omit paths, queries, fragments, credentials, cookies, tokens, bodies, header values and raw errors from logs and console. Never send diagnostics externally. Render user content as inert text.
- Warn that saved rule text and exported JSON can contain sensitive information. Never populate them from live credentials. Restrict storage access to trusted extension contexts where available. Do not store raw network traffic.

## 6. Deterministic rules and data safety

Persist a versioned document containing profiles, groups, ordered rule IDs, rules and settings. Each rule has a stable ID, name, enabled flag, group, target, exact destination origin, optional path condition, methods, media types, optional header name, find, replacement, mode, caseSensitive and replaceAll. Validate on read, edit and import. Maintain a single writer and revision check to prevent lost updates. Snapshot the current configuration for each processing stage. Recheck stop and authorization before committing.

1. Evaluate all filters against original stage metadata. Match paths without query or fragment. Prefix /api matches /api and /api/items, never /apix. Compare media types ignoring case and parameters. A missing filtered field fails the filter.
2. Run eligible rules top to bottom exactly once. Table order is priority. Each rule sees the previous output for its target. Never loop until stable. No recursive matching of a rule's own output. Treat header names case-insensitively.
3. Literal mode treats dollar signs and backslashes literally. Use a locally bundled, bounded, non-backtracking regex engine compatible with extension CSP. Support numbered capture replacements $1 through $9 and $$ in regex mode only. Reject missing groups, unsupported syntax and empty-match patterns. Guard against zero-length matches at runtime. Never fall back to unrestricted native regex on user patterns.
4. Default to 1 MiB per body, adjustable up to 5 MiB. Bound output as well as input, including intermediate expansions. Cap patterns at 1,024 characters and edits at 10,000 per stage. Check budgets during construction. Limit concurrent buffered bodies and skip excess work instead of queuing paused traffic. Default to at most eight simultaneous buffered bodies across active tabs. Use measured time budgets and document limits. A timer alone cannot interrupt synchronous matching.
5. Support complete UTF-8 plain text, JSON including +json, XML including +xml, HTML and URL-encoded forms. Strictly decode and preserve untouched bytes where possible. Validate final JSON and XML with bundled safe parsers, without running scripts or resolving external entities. Skip invalid transformations and explain why. For forms operate on decoded values only, preserve keys, repeated fields, order and untouched encoding. Reject malformed escapes. Preview must mirror these semantics.
6. Skip unknown or ambiguous encodings, compressed bodies in v1, missing or incomplete payloads, binary files, multipart uploads, downloads, streaming data, event streams, WebSocket frames, range responses, redirects' bodies, HEAD and bodyless statuses. HTTPS itself is eligible when the browser exposes supported text. Skip integrity-protected representations when validity cannot be preserved.
7. Modify existing named header values only. Initially allow ordinary custom test headers such as X-Demo and X-QA-Mode. Maintain a documented conservative allowlist. Reject control characters, invalid names, pseudo-headers, credential, cookie, routing, framing and security-policy fields. Never merge duplicate fields. Preserve unrelated headers including separate Set-Cookie fields. Skip a change if the browser cannot faithfully represent the required fields.
8. Treat each stage as one transaction. Validate all planned changes before applying. On an unsafe transformation preserve the original stage wherever possible. Count only committed replacements. A no-op, failed commit or rolled-back stage earns no successful replacements. Distinguish an adapter accepting a change from a server confirming receipt.
9. Validate JSON imports against a strict schema with size and count limits, unique IDs, valid references, regex checks and version checks. Preview changes and conflicts. Import into a new inactive profile. Never grant permissions or start sessions from an import. Leave existing data intact on failure. Export configuration only. Test migration and round-trip behavior.

## 7. Transport-specific correctness

**Chromium.** Use chrome.debugger and CDP Fetch. Attach only to selected tabs. Narrow Fetch.enable patterns to necessary stages and destinations, then enforce scope independently. Use Fetch.requestPaused and distinguish request and response stages including error events. Route operations to the originating session. Track each pause separately by tab, session, request ID and stage, accounting for redirects and repeated events. Use documented child sessions only where tested.

- For complete outgoing text use Fetch.continueRequest with correctly encoded UTF-8 bytes as base64 postData. Preserve method and URL. Never guess missing post data or rebuild uploads from partial metadata. Verify framing against the local server with shorter and longer replacements.
- For eligible incoming text use Fetch.getResponseBody, respecting base64Encoded. Base64 is a transport representation. Avoid double decoding. Use Fetch.fulfillRequest for changed bodies with the original status, applicable status text, preserved header list and correct bytes. Reconcile lengths and stale validators. Skip when this cannot be done safely. Use Fetch.continueResponse for header-only edits only when supported with all required fields. Otherwise skip with a reason unless a verified safe equivalent exists.
- Avoid fetching a body when no body rule qualifies. Fetch.getResponseBody buffers the whole response. Preflight size and skip unknown or oversized responses before reading. Check actual bytes afterward. Document that declared lengths cannot guarantee a hard memory cap.
- Give each pause one owner and one final resolution. Continue unchanged promptly on unmatched traffic. Guard against late callbacks, conflicting commands and detach races. Never issue a competing continuation or disable Fetch during an outstanding body read where the protocol leaves behavior undefined. A timeout does not cancel a CDP command. Track slow reads, stop admitting changes, drain safely and surface unresolved browser failures. Never blindly retry an ambiguous commit. Test shutdown during reads.

**Firefox.** Use blocking webRequest header events and filterResponseData for eligible responses. Register the filter early enough for Firefox's cache behavior. Correlate response metadata and request IDs. Pass through immediately if ineligible. Preserve original chunks until validation. Handle UTF-8 characters and matches split across chunks. If the limit is exceeded, flush original bytes in order and pass through the remainder exactly once. Always close or disconnect filters correctly on completion, cancellation, error or stop. Verify response framing and cache behavior with real Firefox. Never advertise outgoing body edits through this adapter.

## 8. Execute in this order

1. Scaffold the two manifests, typed adapter contract, fixture server and browser feasibility tests from section 3. Record evidence.
2. Implement schema, migrations, pure match engine, safe codecs, limits and unit tests. Lock preview and live semantics together.
3. Complete both adapters, authorization, session lifecycle, failure handling and counters. Run transport tests before adding convenience features.
4. Build the quick workflow, demo, manager, profiles, import/export and activity view. Verify keyboard use and popup reopening.
5. Run the release checks below, fix regressions, build both distributions and write documentation. Continue through all milestones without waiting for routine design approvals.

## 9. Release checks and delivery

Use synthetic loopback fixtures only, with two origins on separate ports. Include JSON echo, text, forms, HTML, XML, Unicode, repeated headers, gzip, redirects, binary, multipart, slow/chunked, large, empty, concurrent and error endpoints. Use unique submission IDs and a server-side receipt counter. Verify both the bytes received by the server and the data exposed to page code. Never infer success from the extension log alone.

- Test each supported target alone and in combination. Verify replace-first/all, case, captures, dollar signs, rule order, group/profile toggles, preview parity, invalid structures, malformed imports and expansion limits.
- Prove an unselected tab on the same site stays unchanged. Test different ports, deceptive hostname suffixes, cross-origin redirects, navigation, restricted pages and permission denial. Test Stop all during active traffic, debugger conflicts, restart and persistence without reactivation.
- Assert byte-for-byte preservation of skipped bodies and unrelated repeated headers. Verify no stale lengths, duplicate submissions, stuck requests or leaked filters. Run at least 50 simultaneous local requests and report completion, skips, failures and latency against an extension-off baseline. Check logs and exports for synthetic secret markers.
- Use real browser automation where compatible. If automation conflicts with debugger attachment, provide a deterministic manual procedure using a normal browser profile and the demo. Never label a manual checklist as an executed test.

Deliver a ready-to-use NetReplace-Chromium.zip containing the compiled extension with manifest.json at the archive root. Include a one-page START-HERE guide beside the archive. Explain how to extract once into a permanent folder, open chrome://extensions or edge://extensions, enable Developer mode, click Load unpacked, select the folder containing manifest.json, pin the icon and start on an approved test tab. Include update and uninstall steps. Verify the extracted ZIP independently of the repository. Ordinary use must require no terminal, Node.js, running server, proxy, certificate or separate browser launch. Clearly distinguish manual installation from store distribution.

Deliver all sources, lockfile, test fixtures, tests, generated manifests, dist/chromium and dist/firefox, a Firefox temporary-install package, README, architecture notes, limitations and a browser/version results table. Include Chrome, Edge and Brave Load unpacked steps plus Firefox temporary installation and normal signing requirements. Do not claim store approval.

Support npm ci, npm run typecheck, npm run lint, npm test, npm run test:e2e, npm run demo and npm run build. Run them from a clean checkout where possible. End with exact commands executed, results, browser versions, known failures, untested items and a 60-second first-rule walkthrough. Do not substitute mocks, screenshots or UI-only behavior for network proof.

## Official references to verify before implementation

- https://developer.chrome.com/docs/extensions/reference/api/debugger
- https://chromedevtools.github.io/devtools-protocol/tot/Fetch/
- https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle
- https://developer.chrome.com/docs/extensions/reference/api/storage
- https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/BlockingResponse
- https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/filterResponseData
- https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/StreamFilter
- https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background
- https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/api-support
- https://support.brave.com/hc/en-us/articles/360017909112-How-can-I-add-extensions-to-Brave
