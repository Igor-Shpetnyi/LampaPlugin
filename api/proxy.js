// Plain CORS + Referer proxy for the UAFLIX plugin (Vercel serverless).
//
//   GET /api/proxy?url=<encoded url>
//
// Browsers (and Lampa on Samsung/LG) can't read uafix.net / ashdi.vip /
// zetvideo.net pages directly: none of them send CORS headers, and
// zetvideo also wants a Referer page JS can't set. Cloudflare Workers
// can't be used for uafix.net / ashdi.vip — both answer 403 to them.
// Only these hosts are allowed, so this isn't an open proxy.

const ALLOWED_HOSTS = [/(^|\.)uafix\.net$/, /(^|\.)zetvideo\.net$/, /(^|\.)ashdi\.vip$/];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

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

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');

  let target;
  try {
    target = new URL(req.query.url);
  } catch (e) {
    res.status(400).send('bad url');
    return;
  }
  if (!ALLOWED_HOSTS.some((re) => re.test(target.hostname))) {
    res.status(403).send('host not allowed');
    return;
  }

  let upstream;
  try {
    upstream = await fetch(target, {
      headers: { 'User-Agent': UA, Referer: 'https://uafix.net/' },
      redirect: 'follow'
    });
  } catch (e) {
    res.status(502).send('upstream failed: ' + e.message);
    return;
  }

  const type = upstream.headers.get('content-type') || 'application/octet-stream';
  if (isM3u8(type, target.pathname)) {
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const proxyBase = `${proto}://${req.headers.host}/api/proxy?url=`;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.status(upstream.status).send(rewriteM3u8(await upstream.text(), target.href, proxyBase));
    return;
  }

  res.setHeader('Content-Type', type);
  res.status(upstream.status).send(Buffer.from(await upstream.arrayBuffer()));
};
