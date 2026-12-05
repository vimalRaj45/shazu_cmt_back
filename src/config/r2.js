require('dotenv').config();
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  CopyObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const r2Client = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

const BUCKET_NAME = process.env.R2_BUCKET_NAME || 'shazusoftbucket';
const PUBLIC_BASE_URL = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');

/**
 * Upload a buffer or stream to Cloudflare R2
 */
async function uploadToR2(key, fileBuffer, contentType) {
  const command = new PutObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
    Body: fileBuffer,
    ContentType: contentType,
  });

  await r2Client.send(command);

  // Return public dev url if available or key
  const publicUrl = PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/${key}` : `/${key}`;
  return {
    key,
    publicUrl,
    bucket: BUCKET_NAME,
  };
}

/**
 * Generate a pre-signed URL (valid for 1 hour, inline by default for in-browser viewing)
 */
async function getDownloadPresignedUrl(key, expiresIn = 3600, { inline = true } = {}) {
  const command = new GetObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
    ...(inline ? { ResponseContentDisposition: 'inline' } : {}),
  });
  return await getSignedUrl(r2Client, command, { expiresIn });
}

/**
 * Delete an object from R2
 */
async function deleteFromR2(key) {
  const command = new DeleteObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
  });
  return await r2Client.send(command);
}

/**
 * Get an object as a Buffer from R2
 */
async function getObjectBuffer(key) {
  const command = new GetObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
  });
  const response = await r2Client.send(command);
  const byteArray = await response.Body.transformToByteArray();
  return Buffer.from(byteArray);
}

/**
 * List objects and virtual folders in R2
 */
async function listObjectsInR2({ prefix = '', continuationToken = undefined, maxKeys = 100 } = {}) {
  const command = new ListObjectsV2Command({
    Bucket: BUCKET_NAME,
    Prefix: prefix || undefined,
    Delimiter: '/',
    ContinuationToken: continuationToken || undefined,
    MaxKeys: Math.min(Math.max(parseInt(maxKeys, 10) || 100, 1), 1000),
  });
  const res = await r2Client.send(command);
  const folders = (res.CommonPrefixes || []).map((p) => p.Prefix);
  const objects = (res.Contents || [])
    .filter((obj) => obj.Key !== prefix)
    .map((obj) => ({
      key: obj.Key,
      size: obj.Size || 0,
      lastModified: obj.LastModified,
      etag: obj.ETag ? obj.ETag.replace(/"/g, '') : '',
    }));

  return {
    bucket: BUCKET_NAME,
    prefix,
    folders,
    objects,
    isTruncated: Boolean(res.IsTruncated),
    nextContinuationToken: res.NextContinuationToken || null,
  };
}

/**
 * Rename or move an object within R2 (Copy + Delete)
 */
async function renameOrMoveInR2(oldKey, newKey) {
  const encodedSource = `${BUCKET_NAME}/${encodeURIComponent(oldKey).replace(/%2F/g, '/')}`;
  await r2Client.send(
    new CopyObjectCommand({
      Bucket: BUCKET_NAME,
      CopySource: encodedSource,
      Key: newKey,
    })
  );
  await deleteFromR2(oldKey);
  const publicUrl = PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/${newKey}` : `/${newKey}`;
  return { oldKey, newKey, publicUrl };
}

/**
 * Bulk delete objects from R2 (in batches of 1000)
 */
async function deleteManyFromR2(keys = []) {
  if (!Array.isArray(keys) || keys.length === 0) return { deletedCount: 0 };
  let deletedCount = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000).map((Key) => ({ Key }));
    const res = await r2Client.send(
      new DeleteObjectsCommand({
        Bucket: BUCKET_NAME,
        Delete: { Objects: chunk, Quiet: false },
      })
    );
    deletedCount += (res.Deleted || []).length;
  }
  return { deletedCount };
}

module.exports = {
  r2Client,
  uploadToR2,
  getDownloadPresignedUrl,
  deleteFromR2,
  deleteManyFromR2,
  getObjectBuffer,
  listObjectsInR2,
  renameOrMoveInR2,
  BUCKET_NAME,
  PUBLIC_BASE_URL,
};


