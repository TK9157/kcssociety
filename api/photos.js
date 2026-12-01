const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3/files';
const DEFAULT_ROOT_FOLDER_ID = '17cF8BzA10iBCTYh1D1twk2vFKLqCEOKF';
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const VERCEL_SAFE_BYTES = 4 * 1024 * 1024; // 4 MB to stay safely under Vercel 4.5 MB limit

function sanitizeFilename(name, fallback = 'kcs-photo.jpg') {
  const cleaned = String(name || fallback)
    .replace(/["\\\r\n/]/g, '_')
    .trim();
  return cleaned || fallback;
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

async function handleDownload(req, res, fileId, apiKey) {
  if (!SAFE_ID_REGEX.test(fileId)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'Invalid file ID.' });
  }

  const metaParams = new URLSearchParams({
    fields: 'id,name,mimeType,size',
    supportsAllDrives: 'true',
    key: apiKey
  });

  const meta = await fetchDriveJson(`${DRIVE_API_BASE}/${fileId}?${metaParams.toString()}`);
  const fileSize = Number(meta.size || 0);
  const safeName = sanitizeFilename(req.query.name || meta.name, `${fileId}.jpg`);

  let binaryResp;
  let outputMime = meta.mimeType || 'image/jpeg';

  if (fileSize > 0 && fileSize <= VERCEL_SAFE_BYTES) {
    const mediaParams = new URLSearchParams({
      alt: 'media',
      supportsAllDrives: 'true',
      key: apiKey
    });
    binaryResp = await fetch(`${DRIVE_API_BASE}/${fileId}?${mediaParams.toString()}`);
  } else {
    // Fallback to high-res Drive image rendition if original exceeds serverless payload limit
    binaryResp = await fetch(
      `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w2400`
    );
    outputMime = 'image/jpeg';
  }

  if (!binaryResp.ok) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(binaryResp.status).json({
      error: `Unable to fetch image bytes (${binaryResp.status}).`
    });
  }

  const arrayBuffer = await binaryResp.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  res.setHeader('Content-Type', binaryResp.headers.get('content-type') || outputMime);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
  );
  res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate');
  return res.status(200).send(buffer);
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
    // Optional single-file proxy download endpoint for multi-select Download & Share
    const downloadId = typeof req.query.download === 'string' ? req.query.download.trim() : '';
    if (downloadId) {
      return await handleDownload(req, res, downloadId, apiKey);
    }

    const rootFolderId = (
      process.env.DRIVE_FOLDER_ID || DEFAULT_ROOT_FOLDER_ID
    ).trim();

    const requestedFolderId =
      typeof req.query.folderId === 'string' ? req.query.folderId.trim() : '';
    const targetFolder = requestedFolderId || rootFolderId;

    if (!SAFE_ID_REGEX.test(targetFolder)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).json({ error: 'Invalid folderId parameter.' });
    }

    const pageToken =
      typeof req.query.pageToken === 'string' ? req.query.pageToken.trim() : '';

    // Step 1: Query child subfolders (albums) inside targetFolder ordered by name
    const folderQuery = `mimeType = 'application/vnd.google-apps.folder' and '${targetFolder}' in parents and trashed = false`;
    const folderParams = new URLSearchParams({
      q: folderQuery,
      orderBy: 'name',
      fields: 'files(id,name)',
      pageSize: '100',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      key: apiKey
    });

    const folderData = await fetchDriveJson(`${DRIVE_API_BASE}?${folderParams.toString()}`);
    const folders = (folderData.files || []).filter((f) => SAFE_ID_REGEX.test(f.id));

    // Step 2: Build image query
    // - If ?folderId= is NOT passed and child subfolders exist inside DRIVE_FOLDER_ID,
    //   query images across all child subfolder IDs in one Drive API request.
    // - If ?folderId= IS passed (or no subfolders exist), query images strictly inside targetFolder.
    let imageQuery;
    if (!requestedFolderId && folders.length > 0) {
      const parentClauses = folders.map((f) => `'${f.id}' in parents`).join(' or ');
      imageQuery = `mimeType contains 'image/' and (${parentClauses}) and trashed = false`;
    } else {
      imageQuery = `mimeType contains 'image/' and '${targetFolder}' in parents and trashed = false`;
    }

    const rawPageSize = Number(req.query.pageSize || 48);
    const pageSize = Number.isFinite(rawPageSize)
      ? Math.min(Math.max(Math.trunc(rawPageSize), 1), 100)
      : 48;

    const imageParams = new URLSearchParams({
      q: imageQuery,
      fields:
        'nextPageToken,files(id,name,mimeType,thumbnailLink,webViewLink,webContentLink,createdTime,size,imageMediaMetadata(width,height),parents)',
      orderBy: 'createdTime desc,name',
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

    const folderNameMap = new Map(folders.map((f) => [f.id, f.name]));

    const photos = files.map((file) => {
      const parentId = Array.isArray(file.parents) && file.parents.length > 0 ? file.parents[0] : targetFolder;
      return {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        folderId: parentId,
        albumName: folderNameMap.get(parentId) || null,
        createdTime: file.createdTime || null,
        size: file.size ? Number(file.size) : null,
        width: file.imageMediaMetadata?.width || null,
        height: file.imageMediaMetadata?.height || null,
        thumbnailUrl: file.thumbnailLink
          ? file.thumbnailLink.replace(/=s\d+$/, '=w800')
          : `https://drive.google.com/thumbnail?id=${file.id}&sz=w800`,
        fullUrl: `https://drive.google.com/thumbnail?id=${file.id}&sz=w2000`,
        webViewLink: file.webViewLink || `https://drive.google.com/file/d/${file.id}/view`,
        downloadUrl: `/api/photos?download=${encodeURIComponent(file.id)}&name=${encodeURIComponent(file.name)}`,
        directDownloadUrl:
          file.webContentLink || `https://drive.google.com/uc?export=download&id=${file.id}`
      };
    });

    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate');
    return res.status(200).json({
      rootFolderId,
      targetFolder,
      folders: folders.map((f) => ({ id: f.id, name: f.name })),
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
