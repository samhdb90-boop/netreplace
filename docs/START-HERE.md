# NetReplace — Start here

One page: install → first rule → verify → update → uninstall.
Everything here is a **manual install** (developer mode); there is no store
listing and no store approval is claimed.

## Chrome / Edge / Brave

1. Download `NetReplace-Chromium.zip`.
2. **Extract it once** into a permanent folder you will not move or delete,
   e.g. `C:\tools\NetReplace\` (the folder must contain `manifest.json` at
   its top level).
3. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
4. Toggle **Developer mode** (top right).
5. Click **Load unpacked** → select the folder containing `manifest.json`.
6. The NetReplace icon appears in the toolbar — **pin it**.

## Firefox (temporary install)

1. Open `about:debugging#/runtime/this-firefox`.
2. **Load Temporary Add-on…** → pick `manifest.json` inside the extracted
   `dist/firefox` folder (or select `NetReplace-Firefox.zip` directly).
3. Temporary add-ons are removed when Firefox closes. Normal (non-temporary)
   installation requires the extension to be signed by Mozilla — this build
   is not signed and does not claim it.

## First rule in 60 seconds

1. Open your test site — for example `http://127.0.0.1:18080/` from
   `npm run demo`.
2. In a disposable profile, open the NetReplace popup.
3. **New rule** → choose "Request body" on Chromium, scope **This site**, Find `445`,
   Replace `543` → **Save**.
4. Turn the master switch ON. The browser asks for permission to read/change data on the site — approve.
   (On Chrome/Edge you'll also see a "… is debugging this browser" notice —
   that's how Chromium intercepts traffic. Turn the master **OFF** to dismiss
   it.)
5. Submit the form on the page. The server receipt shows the modified values.
6. Turn the master **OFF** — submit again and the original values go through
   unchanged.

### Scope menu (per rule)

- **All sites** — applies to every permitted destination.
- **Selected sites** — only the destination origins you enter.
- **This site** — only the origin the rule was created for.
- **This tab** — the bound tab across permitted sites. Rebind after a restart.

## Open or reset

Use **Open with rules** for a new tab without deleting data. **Reset & open** clears site data first. A saved preset takes priority over the current tab. Check the displayed origin. Chromium may also clear sibling-domain cookies. Reset keeps browser history. Use a disposable profile.

## Update

1. Build/download the new ZIP.
2. Extract into the same folder, replacing the old files.
3. On `chrome://extensions` click the reload icon on the NetReplace card
   (Firefox: reload the temporary add-on in `about:debugging`).
4. Interception restarts cleanly — use Bind to reconnect tab rules; the master switch honors the "resume"
   setting.

## Uninstall

- `chrome://extensions` → NetReplace → **Remove**. Saved rules are deleted
  with the extension's storage.
- Firefox temporary add-ons disappear on restart; remove manually in
  `about:addons` if needed.

## Requires

- No terminal, Node.js, server, proxy, certificate or extra browser launch
  for ordinary use. The demo server is for testing only.
- A desktop browser: Chrome 120+, Edge (current), Brave (current), or
  Firefox 128+.
