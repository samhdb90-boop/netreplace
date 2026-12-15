/**
 * fixture.mjs — NetReplace local development fixture server.
 *
 * DEV-ONLY LOCAL FIXTURE. Serves synthetic loopback test data on
 * 127.0.0.1 only. All values are synthetic; nothing here is real
 * production data. Do not expose this server to any network.
 *
 * Two HTTP origins:
 *   - Site origin: http://127.0.0.1:18080  (demo page + shared endpoints)
 *   - API origin:  http://127.0.0.1:18081  (shared endpoints + CORS)
 *
 * Ports are overridable via FIXTURE_PORT_A / FIXTURE_PORT_B.
 * No npm dependencies — plain node:http. Run: `node server/fixture.mjs`
 */
import http from 'node:http';
import zlib from 'node:zlib';

const HOST = '127.0.0.1';
const PORT_A = Number(process.env.FIXTURE_PORT_A) || 18080;
const PORT_B = Number(process.env.FIXTURE_PORT_B) || 18081;
const RECEIPT_MAX = 500;
const LARGE_BYTES = 1536 * 1024; // 1.5 MiB

/** In-memory receipt ring shared by both origins. */
const receipts = [];
let nextReceiptId = 1;

/**
 * Read the full request body as a Buffer.
 * @param {http.IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Record a receipt for a request. Path only (query stripped); only the
 * content-type header is retained; cookies are never stored.
 * @param {http.IncomingMessage} req
 * @param {Buffer} body
 * @param {number} originPort
 * @returns {{id:number}}
 */
function recordReceipt(req, body, originPort) {
  const receipt = {
    id: nextReceiptId++,
    when: new Date().toISOString(),
    originPort,
    method: req.method,
    url: new URL(req.url, 'http://fixture.local').pathname,
    headers: { 'content-type': req.headers['content-type'] ?? null },
    bodyUtf8: body.toString('utf8'),
    bodyLength: body.length,
  };
  receipts.push(receipt);
  if (receipts.length > RECEIPT_MAX) receipts.shift();
  return receipt;
}

/**
 * Send a response, adding CORS headers when on the API origin.
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {Record<string, string|string[]>} headers
 * @param {Buffer|string} body
 * @param {boolean} cors
 */
function send(res, status, headers, body, cors) {
  if (cors) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
  }
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.writeHead(status);
  res.end(body);
}

/** @param {http.ServerResponse} res @param {boolean} cors */
function notFound(res, cors) {
  send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found', cors);
}

/** Self-contained demo page served on the site origin (GET /). */
const DEMO_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>NetReplace demo</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; max-width: 46rem; }
  h1 { font-size: 1.4rem; }
  section { border: 1px solid #ccc; border-radius: 6px; padding: 1rem; margin: 1rem 0; }
  .box { margin: .5rem 0; }
  label { display: block; font-size: .8rem; color: #555; }
  pre { background: #f4f4f4; padding: .5rem; border-radius: 4px; min-height: 1.2em; }
  button { padding: .4rem .9rem; margin: .25rem 0; }
</style>
</head>
<body>
<h1>NetReplace demo</h1>
<p>This page serves synthetic fixture values for local extension testing only.
   Nothing here is real data.</p>

<section>
<h2>Request-body demo (Data sent by this page)</h2>
<button id="submitOnce">Submit once</button>
<div class="box"><label>Sent by page</label>
<pre id="sentBox">{"id":"445","reference":"445"}</pre></div>
<div class="box"><label>Received by server</label>
<pre id="recvBox">(nothing yet)</pre></div>
<div class="box"><label>Server submission count</label>
<pre id="countBox">-</pre></div>
</section>

<section>
<h2>Response-body demo (Data received by this page)</h2>
<button id="fetchOnce">Fetch once</button>
<div class="box"><label>Original server payload</label>
<pre id="origBox">server says 445 for you</pre></div>
<div class="box"><label>Received from server</label>
<pre id="payloadBox">(nothing yet)</pre></div>
</section>

<section>
<h2>API origin demo</h2>
<p>Posts the same body to the separate API origin (127.0.0.1:18081) to test
   per-origin approval.</p>
<button id="apiSubmit">Submit to API origin</button>
<div class="box"><label>API response</label>
<pre id="apiBox">(nothing yet)</pre></div>
</section>

<button id="resetBtn">reset counters</button>

<script>
var BODY = '{"id":"445","reference":"445"}';
function setText(id, t) { document.getElementById(id).textContent = t; }

document.getElementById('submitOnce').addEventListener('click', function () {
  fetch('/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: BODY
  })
    .then(function (r) { return r.text(); })
    .then(function (t) {
      setText('recvBox', t);
      return fetch('/receipts/count');
    })
    .then(function (r) { return r.text(); })
    .then(function (t) { setText('countBox', t); })
    .catch(function (e) { setText('recvBox', 'error: ' + e); });
});

document.getElementById('fetchOnce').addEventListener('click', function () {
  fetch('/payload')
    .then(function (r) { return r.text(); })
    .then(function (t) { setText('payloadBox', t); })
    .catch(function (e) { setText('payloadBox', 'error: ' + e); });
});

document.getElementById('apiSubmit').addEventListener('click', function () {
  fetch('http://127.0.0.1:18081/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: BODY
  })
    .then(function (r) { return r.text(); })
    .then(function (t) { setText('apiBox', t); })
    .catch(function (e) { setText('apiBox', 'error: ' + e); });
});

document.getElementById('resetBtn').addEventListener('click', function () {
  fetch('/receipts/clear', { method: 'POST' })
    .then(function () { setText('countBox', '-'); })
    .catch(function () {});
});
</script>
</body>
</html>`;

/** Precomputed fixture payloads. */
const LARGE_BODY = 'AB445-'.repeat(LARGE_BYTES / 6);
const BINARY_BODY = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const GZIP_BODY = zlib.gzipSync('compressed payload 445');
const SLOW_CHUNKS = ['slow ', '445 ', 'response ', 'done'];

/**
 * Build a request handler for one origin.
 * @param {{originPort:number, cors:boolean, site:boolean}} opts
 */
function makeHandler({ originPort, cors, site }) {
  return async function handler(req, res) {
    try {
      req.on('error', (e) => console.error('[fixture] request error:', e.message));
      const path = new URL(req.url, 'http://fixture.local').pathname;
      const method = req.method;

      // Preflight
      if (method === 'OPTIONS') {
        send(res, 204, {}, '', cors);
        return;
      }

      // --- recording POST endpoints ---
      if (method === 'POST' &&
          (path === '/echo' || path === '/text' || path === '/form' || path === '/multipart')) {
        const body = await readBody(req);
        const receipt = recordReceipt(req, body, originPort);
        const ct =
          path === '/echo' ? 'application/json' :
          path === '/form' ? 'application/x-www-form-urlencoded' :
          path === '/multipart' ? (req.headers['content-type'] ?? 'multipart/form-data') :
          'text/plain; charset=utf-8';
        send(res, 200, { 'content-type': ct, 'x-receipt-id': String(receipt.id) }, body, cors);
        return;
      }

      // --- simple GET endpoints ---
      if (method === 'GET') {
        switch (path) {
          case '/':
            if (site) {
              send(res, 200, { 'content-type': 'text/html; charset=utf-8' }, DEMO_PAGE, cors);
            } else {
              notFound(res, cors);
            }
            return;
          case '/payload':
            if (site) {
              send(res, 200, { 'content-type': 'text/plain; charset=utf-8' },
                'server says 445 for you', cors);
            } else {
              notFound(res, cors);
            }
            return;
          case '/text':
            send(res, 200, { 'content-type': 'text/plain; charset=utf-8' },
              'The quick brown fox 445 jumps', cors);
            return;
          case '/html':
            send(res, 200, { 'content-type': 'text/html; charset=utf-8' },
              '<!doctype html><html><body><p id="count">Status: 445 items</p></body></html>',
              cors);
            return;
          case '/xml':
            send(res, 200, { 'content-type': 'application/xml' },
              '<root><id>445</id><note>ok</note></root>', cors);
            return;
          case '/unicode':
            send(res, 200, { 'content-type': 'text/plain; charset=utf-8' },
              'Grüße 445 —  — 😀', cors);
            return;
          case '/dup-headers':
            res.setHeader('X-Demo', ['first', 'second']);
            send(res, 200, { 'content-type': 'text/plain; charset=utf-8', 'X-QA-Mode': 'on' },
              'ok', cors);
            return;
          case '/gzip':
            send(res, 200, {
              'content-type': 'text/plain; charset=utf-8',
              'content-encoding': 'gzip',
            }, GZIP_BODY, cors);
            return;
          case '/redirect':
            send(res, 302, { location: '/text' }, '', cors);
            return;
          case '/binary':
            send(res, 200, { 'content-type': 'application/octet-stream' }, BINARY_BODY, cors);
            return;
          case '/large':
            send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, LARGE_BODY, cors);
            return;
          case '/empty':
            send(res, 204, {}, '', cors);
            return;
          case '/concurrent':
            setTimeout(() => {
              send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, 'ok 445', cors);
            }, 20);
            return;
          case '/error':
            send(res, 500, { 'content-type': 'text/plain; charset=utf-8' }, 'boom', cors);
            return;
          case '/receipts':
            send(res, 200, { 'content-type': 'application/json' },
              JSON.stringify(receipts), cors);
            return;
          case '/receipts/count':
            send(res, 200, { 'content-type': 'text/plain; charset=utf-8' },
              String(receipts.length), cors);
            return;
          case '/headers-echo':
            send(res, 200, { 'content-type': 'application/json' }, JSON.stringify({
              'x-demo': req.headers['x-demo'] ?? null,
              'x-qa-mode': req.headers['x-qa-mode'] ?? null,
              'x-test-client': req.headers['x-test-client'] ?? null,
              'content-type': req.headers['content-type'] ?? null,
            }), cors);
            return;
          default:
            break;
        }
      }

      // --- /slow: write 4 chunks, 250ms apart (GET or POST) ---
      if ((method === 'GET' || method === 'POST') && path === '/slow') {
        if (method === 'POST') await readBody(req); // drain body
        if (cors) {
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', '*');
        }
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        let i = 0;
        const tick = () => {
          if (i < SLOW_CHUNKS.length) {
            res.write(SLOW_CHUNKS[i++]);
            setTimeout(tick, 250);
          } else {
            res.end();
          }
        };
        tick();
        return;
      }

      // --- POST-only endpoints ---
      if (method === 'POST' && path === '/receipts/clear') {
        await readBody(req);
        receipts.length = 0;
        send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, 'ok', cors);
        return;
      }

      notFound(res, cors);
    } catch (err) {
      console.error('[fixture] handler error:', err);
      if (!res.headersSent) {
        try {
          send(res, 500, { 'content-type': 'text/plain; charset=utf-8' },
            'internal fixture error', cors);
        } catch { /* socket already gone */ }
      } else {
        try { res.end(); } catch { /* ignore */ }
      }
    }
  };
}

const serverA = http.createServer(makeHandler({ originPort: PORT_A, cors: false, site: true }));
const serverB = http.createServer(makeHandler({ originPort: PORT_B, cors: true, site: false }));

serverA.on('error', (e) => console.error('[fixture] site server error:', e.message));
serverB.on('error', (e) => console.error('[fixture] api server error:', e.message));
process.on('uncaughtException', (e) => console.error('[fixture] uncaught:', e));
process.on('unhandledRejection', (e) => console.error('[fixture] unhandled rejection:', e));

serverA.listen(PORT_A, HOST, () => console.log(`listening http://${HOST}:${PORT_A}`));
serverB.listen(PORT_B, HOST, () => console.log(`listening http://${HOST}:${PORT_B}`));

process.on('SIGINT', () => {
  console.log('\n[fixture] shutting down');
  serverA.close();
  serverB.close();
  setTimeout(() => process.exit(0), 200).unref();
});
