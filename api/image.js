const { Readable } = require('stream');

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const DEFAULT_SIZE = 1200;
const MIN_SIZE = 100;
const MAX_SIZE = 4000;

function parseSize(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_SIZE;
  return Math.min(Math.max(Math.trunc(num), MIN_SIZE), MAX_SIZE);
}

async function fetchImageCandidate(url) {
  const resp = await fetch(url, {
    redirect: 'follow',
    headers: {
      Accept: 'image/jpeg,image/png,image/webp,image/*,*/*;q=0.8',
      'User-Agent': 'Mozilla/5.0 (compatible; KCSGalleryProxy/1.0)'
    }
  });

  if (!resp.ok) {
    return null;
  }

  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  // Google Drive returns text/html when hitting a virus-scan interstitial or auth page
  if (contentType.includes('text/html')) {
    if (resp.body && typeof resp.body.cancel === 'function') {
      resp.body.cancel().catch(() => { });
    }
    return null;
  }

  return resp;
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    return res.status(204).end();
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  if (!id || !SAFE_ID_REGEX.test(id)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'Invalid or missing file id parameter.' });
  }

  const size = parseSize(typeof req.query.size === 'string' ? req.query.size.trim() : DEFAULT_SIZE);
  const mode = typeof req.query.mode === 'string' ? req.query.mode.trim().toLowerCase() : '';

  const candidates =
    mode === 'original'
      ? [
          `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`,
          `https://lh3.googleusercontent.com/d/${encodeURIComponent(id)}=w${size}`,
          `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w${size}`
        ]
      : [
          `https://lh3.googleusercontent.com/d/${encodeURIComponent(id)}=w${size}`,
          `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w${size}`
        ];

  try {
    let upstream = null;
    for (const candidateUrl of candidates) {
      upstream = await fetchImageCandidate(candidateUrl);
      if (upstream) break;
    }

    if (!upstream) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(502).json({ error: 'Unable to fetch image from Google Drive.' });
    }

    const upstreamType = (upstream.headers.get('content-type') || '').split(';')[0].trim();
    const outputType = upstreamType.startsWith('image/') ? upstreamType : 'image/jpeg';

    res.statusCode = 200;
    res.setHeader('Content-Type', outputType);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');

    if (upstream.body && typeof Readable.fromWeb === 'function') {
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', (streamErr) => {
        console.error('Stream error in /api/image:', streamErr);
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
      return;
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());
    return res.send(buffer);
  } catch (error) {
    console.error('Error in /api/image:', error);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({ error: error.message || 'Image proxy failed.' });
  }
};
