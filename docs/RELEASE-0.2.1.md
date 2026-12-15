# NetReplace 0.2.1 test build

Based on samhdb90-boop/netreplace at c065a478a1b304cb0d953f45e7106c6a425b1c09. The changes are local. The upstream repository was unchanged at packaging time.

## What changed

- Creating a rule on a browser settings page no longer defaults to All sites. A deliberate All sites default is still honored. Newly migrated v1 rules require review and a save before activation. Previously migrated v2 rules keep their current scopes. Review those before turning the master on.
- The controller checks destination grants, handles tab replacement without awaiting itself, and waits for adapter readiness on controlled opens. An ordinary new tab can still make requests before attachment.
- Configuration changes become live after storage succeeds. If an OFF write fails, interception stops in memory. Check saved preferences before restarting if the browser reports a storage error.
- Reset & open supports the current site without a preset. A configured preset takes precedence. The current-site fallback uses only the origin. The first preset confirmation enables later one-click resets for that origin. Check the displayed target before clicking. Open with rules skips deletion.
- A site reset keeps history. Chromium cookie clearing can sign out sibling sites. Firefox uses hostname filters and skips HTTP cache and Cache Storage. Other open pages can recreate data. Reset failures stop automatic navigation. A successful API return alone cannot guarantee a clean session.
- Debugger timeouts mark stale edits instead of racing an outstanding read. A browser command that never resolves can still delay cleanup. Firefox optimized script caching remains a coverage limitation.
- Release packaging rejects builds with required host grants or mandatory browsingData.

## Validation

Strict TypeScript, ESLint, 87 unit tests and both browser builds passed. Tests include simulated browser APIs for storage failure, reset filters, readiness, permission revocation, queue handling and delayed CDP reads. The compiled popup rendered three rules in a Chromium shell with simulated extension APIs. Toggling the middle rule, opening without reset and resetting the current site dispatched the expected messages.

The extension end-to-end run timed out waiting for the service worker in Chromium headless shell 158. No live extension assertion completed. Actual browser data removal, production permission prompts and network interception for this build remain unverified. Earlier documents describe older versions. Use a disposable browser profile and synthetic data until the browser tests pass.

## Reproduce

Run npm ci, npm run typecheck, npm run lint and npm test. Use an extension-capable Playwright Chromium with a display for npm run test:e2e after building with NR_TEST_HOSTS=1. Clear that environment variable before npm run release. Repeat permission tests with the unpacked production ZIP. Verify the initial document contains the changed marker, seeded site data is gone and unrelated data remains. Test Firefox separately.

## Apply or roll back

On a clean checkout of the base commit, create a branch and run git apply --check followed by git apply with the supplied patch path. The source archive already contains the changes. Export rules locally before updating. For rollback, disable the extension, restore the previous unpacked build at the same path and reload it. Recheck scopes before enabling rules. Browser data deletion cannot be undone by rollback.
