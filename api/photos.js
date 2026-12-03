const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3/files';
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const VERCEL_SAFE_BYTES = 4 * 1024 * 1024; // 4 MB to stay safely under Vercel 4.5 MB limit

function sanitizeFilename(name, fallback = 'kcs-photo.jpg') {
  const cleaned = String(name || fallback)
    .replace(/["\\\r\n/]/g, '_')
    .trim();
  return cleaned || fallback;
}

function escapeDriveQueryValue(val) {
  return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function handleNamesLookup(req, res, targetFolder, rawNames, apiKey) {
  const names = Array.from(
    new Set(
      String(rawNames || '')
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean)
    )
  ).slice(0, 50);

  if (!names.length) {
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate');
    return res.status(200).json({ files: [], map: {} });
  }

  const nameClauses = names.map((n) => `name = '${escapeDriveQueryValue(n)}'`);
  const query = `(${nameClauses.join(' or ')}) and '${targetFolder}' in parents and mimeType contains 'image/' and trashed = false`;

  const params = new URLSearchParams({
    q: query,
    fields: 'files(id,name,mimeType)',
    pageSize: '100',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
    key: apiKey
  });

  const data = await fetchDriveJson(`${DRIVE_API_BASE}?${params.toString()}`);
  const files = (data.files || []).map((file) => ({
    id: file.id,
    name: file.name,
    imageUrl: `/api/image?id=${encodeURIComponent(file.id)}`
  }));

  const map = {};
  files.forEach((item) => {
    map[item.name] = item;
  });

  res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate');
  return res.status(200).json({ files, map });
}

async function fetchDriveJson(url) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      data?.error?.message || `Google Drive API error (${response.status})`;
    const err = new Error(message);
    err.status = response.status;
    err.details = data?.error || null;
    throw err;
  }
  return data;
}

async function handleDownload(req, res, fileId) {
  if (!SAFE_ID_REGEX.test(fileId)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'Invalid file ID.' });
  }

  // Redirect directly to Google Drive uncompressed original download so large DSLR files
  // never hit Vercel's 4.5 MB serverless payload limit or fall back to thumbnails.
  res.setHeader('Cache-Control', 'no-store');
  return res.redirect(
    302,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`
  );
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = (
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_DRIVE_API_KEY ||
    ''
  ).trim();

  if (!apiKey) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({
      error:
        'GOOGLE_API_KEY environment variable is not configured. Please add GOOGLE_API_KEY in Vercel Environment Variables (and .env for local dev).'
    });
  }

  try {
    const downloadId = typeof req.query.download === 'string' ? req.query.download.trim() : '';
    if (downloadId) {
      return await handleDownload(req, res, downloadId);
    }

    const rootFolderId = (process.env.DRIVE_FOLDER_ID || '').trim();
    const requestedFolderId =
      typeof req.query.folderId === 'string' ? req.query.folderId.trim() : '';
    const targetFolder = requestedFolderId || rootFolderId;

    if (!targetFolder) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(500).json({
        error:
          'DRIVE_FOLDER_ID environment variable is not configured. Please add DRIVE_FOLDER_ID in Vercel Environment Variables (and .env for local dev).'
      });
    }

    if (!SAFE_ID_REGEX.test(targetFolder)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).json({ error: 'Invalid folderId parameter.' });
    }

    if (typeof req.query.names === 'string') {
      return await handleNamesLookup(req, res, targetFolder, req.query.names, apiKey);
    }

    const pageToken =
      typeof req.query.pageToken === 'string' ? req.query.pageToken.trim() : '';

    const rawPageSize = Number(req.query.pageSize || 100);
    const pageSize = Number.isFinite(rawPageSize)
      ? Math.min(Math.max(Math.trunc(rawPageSize), 1), 100)
      : 100;

    // Query images directly inside targetFolder ordered by name with pageSize=100
    const imageQuery = `'${targetFolder}' in parents and mimeType contains 'image/' and trashed = false`;

    const imageParams = new URLSearchParams({
      q: imageQuery,
      fields:
        'nextPageToken,files(id,name,mimeType,thumbnailLink,webViewLink,webContentLink,createdTime,size,imageMediaMetadata(width,height),parents)',
      orderBy: 'name',
      pageSize: String(pageSize),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      key: apiKey
    });

    if (pageToken) {
      imageParams.set('pageToken', pageToken);
    }

    const imageData = await fetchDriveJson(`${DRIVE_API_BASE}?${imageParams.toString()}`);
    const files = imageData.files || [];

    const photos = files.map((file) => ({
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      folderId: targetFolder,
      albumName: null,
      createdTime: file.createdTime || null,
      size: file.size ? Number(file.size) : null,
      width: file.imageMediaMetadata?.width || null,
      height: file.imageMediaMetadata?.height || null,
      thumbnailUrl: `/api/image?id=${encodeURIComponent(file.id)}&size=600`,
      fullUrl: `https://drive.google.com/thumbnail?id=${file.id}&sz=w2000`,
      webViewLink: file.webViewLink || `https://drive.google.com/file/d/${file.id}/view`,
      downloadUrl: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(file.id)}`,
      directDownloadUrl: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(file.id)}`
    }));

    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate');
    return res.status(200).json({
      rootFolderId: targetFolder,
      targetFolder,
      folders: [],
      photos,
      nextPageToken: imageData.nextPageToken || null
    });
  } catch (error) {
    console.error('Error in /api/photos:', error);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(error.status || 500).json({
      error: error.message || 'Failed to load photos from Google Drive.'
    });
  }
};
