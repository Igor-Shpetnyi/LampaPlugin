// Local test bench: run Lampa + this plugin in a desktop browser.
//
//   node dev/server.js        → open http://localhost:8787/
//
// A desktop browser enforces CORS and can't send Referer, which the
// Lampa app on a TV mostly doesn't have to care about. So this server:
//   /            → Lampa web build, proxied from yumata.github.io/lampa,
//                  with a loader that injects our plugin once Lampa is up
//   /uaflix.js   → the plugin, read fresh from disk on every request
//   /proxy?url=  → fetches allow-listed source sites server-side, adds
//                  Referer + an open CORS header, rewrites HLS playlists
// The plugin detects it's running on localhost and routes everything
// through /proxy; on a real TV it talks to the sites directly instead.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8787;
const LAMPA_ORIGIN = 'https://yumata.github.io/lampa';
const PLUGIN_FILE = path.join(__dirname, '..', 'uaflix.js');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const ALLOWED_HOSTS = [/(^|\.)uafix\.net$/, /(^|\.)zetvideo\.net$/, /(^|\.)ashdi\.vip$/];

const LOADER = `<script>
(function wait() {
  if (window.Lampa && window.Lampa.Listener) {
    var s = document.createElement('script');
    s.src = '/uaflix.js?t=' + Date.now();
    document.body.appendChild(s);
  } else setTimeout(wait, 200);
})();
</script>`;

function isM3u8(contentType, url) {
  return /mpegurl/i.test(contentType || '') || /\.m3u8($|\?)/i.test(url);
}

function rewriteM3u8(text, baseUrl, proxyBase) {
  const wrap = (u) => proxyBase + encodeURIComponent(new URL(u, baseUrl).toString());
  return text.split('\n').map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t[0] === '#') return line.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + wrap(u) + '"');
    return wrap(t);
  }).join('\n');
}

async function handleProxy(req, res, reqUrl) {
  const target = reqUrl.searchParams.get('url');
  let targetUrl;
  try { targetUrl = new URL(target); } catch (e) { return send(res, 400, 'bad url'); }
  if (!ALLOWED_HOSTS.some((re) => re.test(targetUrl.hostname))) return send(res, 403, 'host not allowed');

  const headers = { 'User-Agent': UA, Referer: 'https://uafix.net/' };
  if (req.headers.range) headers.Range = req.headers.range;

  let upstream;
  try {
    upstream = await fetch(targetUrl, { headers, redirect: 'follow' });
  } catch (e) {
    return send(res, 502, 'upstream failed: ' + e.message);
  }
  const type = upstream.headers.get('content-type') || 'application/octet-stream';
  console.log('[proxy]', upstream.status, targetUrl.href.slice(0, 140));

  const out = { 'Access-Control-Allow-Origin': '*', 'Content-Type': type };
  if (isM3u8(type, targetUrl.pathname)) {
    const proxyBase = `http://${req.headers.host}/proxy?url=`;
    const body = rewriteM3u8(await upstream.text(), targetUrl.href, proxyBase);
    res.writeHead(upstream.status, { ...out, 'Content-Type': 'application/vnd.apple.mpegurl' });
    return res.end(body);
  }
  for (const h of ['content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  res.writeHead(upstream.status, out);
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

async function handleLampa(req, res, reqUrl) {
  const p = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
  let upstream;
  try {
    upstream = await fetch(LAMPA_ORIGIN + p + reqUrl.search, { headers: { 'User-Agent': UA } });
  } catch (e) {
    return send(res, 502, 'lampa upstream failed: ' + e.message);
  }
  const type = upstream.headers.get('content-type') || 'application/octet-stream';
  if (p === '/index.html') {
    const html = (await upstream.text()).replace('</body>', LOADER + '\n</body>');
    res.writeHead(upstream.status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    return res.end(html);
  }
  res.writeHead(upstream.status, { 'Content-Type': type });
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

function send(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(text);
}

http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);
  if (reqUrl.pathname === '/uaflix.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(PLUGIN_FILE));
  }
  const handler = reqUrl.pathname === '/proxy' ? handleProxy : handleLampa;
  handler(req, res, reqUrl).catch((e) => {
    console.error(e);
    if (!res.headersSent) send(res, 500, String(e));
  });
}).listen(PORT, () => console.log(`Lampa + UAFLIX dev: http://localhost:${PORT}/`));
