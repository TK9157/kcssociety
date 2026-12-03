async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }

  if (typeof req.body === 'string') {
    return req.body.trim() ? JSON.parse(req.body) : {};
  }

  if (Buffer.isBuffer(req.body)) {
    const raw = req.body.toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  }

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const webhookUrl = (process.env.GOOGLE_SHEET_WEBHOOK_URL || '').trim();
  if (!webhookUrl) {
    return res.status(500).json({
      error: 'GOOGLE_SHEET_WEBHOOK_URL environment variable is not configured.'
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (parseErr) {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'A valid email address is required.' });
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';

  const normalizedStatus = (
    typeof body.status === 'string' && body.status.trim()
      ? body.status.trim()
      : 'ON'
  ).toUpperCase();
  if (normalizedStatus !== 'ON' && normalizedStatus !== 'OFF') {
    return res.status(400).json({ error: "Status must be 'ON' or 'OFF'." });
  }

  let url;
  try {
    url = new URL(webhookUrl);
  } catch (urlErr) {
    return res.status(500).json({ error: 'GOOGLE_SHEET_WEBHOOK_URL is not a valid URL.' });
  }

  url.searchParams.set('name', name || '');
  url.searchParams.set('email', email);
  url.searchParams.set('status', normalizedStatus);

  try {
    const upstream = await fetch(url.toString(), {
      method: 'GET',
      redirect: 'follow'
    });

    if (!upstream.ok) {
      return res.status(502).json({
        error: `Google Sheet webhook returned status ${upstream.status}.`
      });
    }

    const rawText = await upstream.text();
    let data = rawText;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch (jsonErr) {
      // Preserve raw non-JSON response text if Apps Script returned plain text
    }

    return res.status(200).json({ ok: true, upstream: data });
  } catch (error) {
    console.error('Error forwarding to GOOGLE_SHEET_WEBHOOK_URL:', error);
    return res.status(502).json({
      error: error.message || 'Failed to log user activity to Google Sheet.'
    });
  }
};
