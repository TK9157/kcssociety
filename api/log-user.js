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

  const name =
    typeof body.name === 'string' && body.name.trim()
      ? body.name.trim()
      : email.split('@')[0];

  const statusRaw = typeof body.status === 'string' ? body.status.trim().toUpperCase() : '';
  if (statusRaw !== 'ON' && statusRaw !== 'OFF') {
    return res.status(400).json({ error: "Status must be 'ON' or 'OFF'." });
  }

  try {
    const upstreamResp = await fetch(webhookUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name,
        email,
        status: statusRaw
      })
    });

    if (!upstreamResp.ok) {
      return res.status(502).json({
        error: `Google Sheet webhook returned status ${upstreamResp.status}.`
      });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error forwarding to GOOGLE_SHEET_WEBHOOK_URL:', error);
    return res.status(502).json({
      error: error.message || 'Failed to log user activity to Google Sheet.'
    });
  }
};
