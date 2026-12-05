const path = require('path');
const db = require('../config/db');
const { authenticate, requireRoles } = require('../middlewares/auth');
const {
  uploadToR2,
  getDownloadPresignedUrl,
  deleteFromR2,
  deleteManyFromR2,
  getObjectBuffer,
  listObjectsInR2,
  renameOrMoveInR2,
  PUBLIC_BASE_URL,
} = require('../config/r2');
const { logAudit } = require('../services/auditService');

function sanitizeKeySegment(segment) {
  return String(segment || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.\./g, '');
}

async function storageRoutes(fastify) {
  const adminOnly = [authenticate, requireRoles('admin')];

  // 1. LIST objects & folders in R2 bucket
  fastify.get('/objects', { preHandler: adminOnly }, async (request, reply) => {
    const { prefix = '', search = '', continuationToken = '', maxKeys = 100 } = request.query || {};
    const cleanPrefix = prefix ? `${sanitizeKeySegment(prefix)}/` : '';

    try {
      const result = await listObjectsInR2({
        prefix: cleanPrefix === '/' ? '' : cleanPrefix,
        continuationToken: continuationToken || undefined,
        maxKeys,
      });

      let objects = result.objects;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        objects = objects.filter((obj) => obj.key.toLowerCase().includes(q));
      }

      // Cross-reference keys with submission_files and editorial_applications
      const keys = objects.map((o) => o.key);
      const linkedMap = new Map();
      if (keys.length > 0) {
        const subFilesRes = await db.query(
          'SELECT s3_key, submission_id FROM submission_files WHERE s3_key = ANY($1::text[])',
          [keys]
        );
        for (const row of subFilesRes.rows) {
          linkedMap.set(row.s3_key, { type: 'submission', entityId: row.submission_id });
        }

        const edAppsRes = await db.query(
          'SELECT resume_s3_key, id FROM editorial_applications WHERE resume_s3_key = ANY($1::text[])',
          [keys]
        );
        for (const row of edAppsRes.rows) {
          linkedMap.set(row.resume_s3_key, { type: 'editorial_cv', entityId: row.id });
        }
      }

      const enrichedObjects = objects.map((obj) => ({
        ...obj,
        fileName: path.posix.basename(obj.key),
        linked: linkedMap.get(obj.key) || null,
        publicUrl: PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/${obj.key}` : null,
      }));

      return {
        bucket: result.bucket,
        prefix: result.prefix,
        folders: result.folders,
        objects: enrichedObjects,
        isTruncated: result.isTruncated,
        nextContinuationToken: result.nextContinuationToken,
      };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Failed to list R2 bucket objects', details: err.message });
    }
  });

  // 2. DOWNLOAD / Get presigned URL for an R2 object
  fastify.get('/download', { preHandler: adminOnly }, async (request, reply) => {
    const { key, stream } = request.query || {};
    if (!key) {
      return reply.code(400).send({ error: 'Object key is required' });
    }

    try {
      if (stream === 'true') {
        const buffer = await getObjectBuffer(key);
        const fileName = path.posix.basename(key).replace(/[^a-zA-Z0-9._-]/g, '_');
        reply.header('Content-Type', 'application/octet-stream');
        reply.header('Content-Disposition', `attachment; filename="${fileName}"`);
        return reply.send(buffer);
      }

      const downloadUrl = await getDownloadPresignedUrl(key);
      return { key, fileName: path.posix.basename(key), downloadUrl };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to download R2 object', details: err.message });
    }
  });

  // 3. CREATE / Upload file(s) to R2 bucket
  fastify.post('/upload', { preHandler: adminOnly }, async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: 'Content-Type must be multipart/form-data' });
    }

    const fields = {};
    const uploadedFiles = [];

    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          const buffer = await part.toBuffer();
          uploadedFiles.push({
            filename: part.filename || 'file.bin',
            mimetype: part.mimetype || 'application/octet-stream',
            buffer,
            truncated: Boolean(part.file?.truncated),
          });
        } else {
          fields[part.fieldname] = part.value;
        }
      }

      if (uploadedFiles.length === 0) {
        return reply.code(400).send({ error: 'At least one file is required' });
      }

      const cleanPrefix = sanitizeKeySegment(fields.prefix || request.query?.prefix || '');
      const results = [];

      for (const f of uploadedFiles) {
        if (f.truncated) {
          return reply.code(400).send({ error: `File ${f.filename} exceeds maximum upload size` });
        }
        const safeName = f.filename.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/_+/g, '_');
        const key = cleanPrefix ? `${cleanPrefix}/${safeName}` : safeName;
        const r2Res = await uploadToR2(key, f.buffer, f.mimetype);
        results.push({ ...r2Res, size: f.buffer.length, mimeType: f.mimetype });
      }

      await logAudit({
        userId: request.currentUser.id,
        action: 'ADMIN_R2_UPLOAD',
        entityType: 'r2_object',
        entityId: results.map((r) => r.key).join(', '),
        details: { count: results.length, keys: results.map((r) => r.key) },
      });

      return reply.code(201).send({ message: `Uploaded ${results.length} file(s) to R2`, files: results });
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Failed to upload to R2', details: err.message });
    }
  });

  // 4. UPDATE — Replace an existing R2 object in-place
  fastify.put('/replace', { preHandler: adminOnly }, async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: 'Content-Type must be multipart/form-data' });
    }

    const fields = {};
    let filePart = null;

    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          const buffer = await part.toBuffer();
          if (!filePart) {
            filePart = {
              filename: part.filename || 'file.bin',
              mimetype: part.mimetype || 'application/octet-stream',
              buffer,
              truncated: Boolean(part.file?.truncated),
            };
          }
        } else {
          fields[part.fieldname] = part.value;
        }
      }

      const targetKey = String(fields.key || request.query?.key || '').trim();
      if (!targetKey) {
        return reply.code(400).send({ error: 'Target object key is required' });
      }
      if (!filePart || filePart.truncated) {
        return reply.code(400).send({ error: 'A valid replacement file is required' });
      }

      const r2Res = await uploadToR2(targetKey, filePart.buffer, filePart.mimetype);

      // Sync file metadata in DB if this key is linked
      await db.query(
        'UPDATE submission_files SET file_size = $1, mime_type = $2 WHERE s3_key = $3',
        [filePart.buffer.length, filePart.mimetype, targetKey]
      );
      await db.query(
        'UPDATE editorial_applications SET resume_file_size = $1, resume_mime_type = $2, updated_at = CURRENT_TIMESTAMP WHERE resume_s3_key = $3',
        [filePart.buffer.length, filePart.mimetype, targetKey]
      );

      await logAudit({
        userId: request.currentUser.id,
        action: 'ADMIN_R2_REPLACE',
        entityType: 'r2_object',
        entityId: targetKey,
        details: { size: filePart.buffer.length, mimeType: filePart.mimetype },
      });

      return { message: 'Object replaced successfully', object: { ...r2Res, size: filePart.buffer.length } };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Failed to replace R2 object', details: err.message });
    }
  });

  // 5. UPDATE — Rename or move an R2 object
  fastify.put('/rename', { preHandler: adminOnly }, async (request, reply) => {
    const { oldKey, newKey } = request.body || {};
    const cleanOld = String(oldKey || '').trim();
    const cleanNew = sanitizeKeySegment(newKey);

    if (!cleanOld || !cleanNew) {
      return reply.code(400).send({ error: 'Both oldKey and newKey are required' });
    }
    if (cleanOld === cleanNew) {
      return reply.code(400).send({ error: 'newKey must be different from oldKey' });
    }

    try {
      const result = await renameOrMoveInR2(cleanOld, cleanNew);

      // Sync DB references if any
      await db.query(
        'UPDATE submission_files SET s3_key = $1, public_url = $2 WHERE s3_key = $3',
        [cleanNew, result.publicUrl, cleanOld]
      );
      await db.query(
        'UPDATE editorial_applications SET resume_s3_key = $1, resume_public_url = $2, updated_at = CURRENT_TIMESTAMP WHERE resume_s3_key = $3',
        [cleanNew, result.publicUrl, cleanOld]
      );

      await logAudit({
        userId: request.currentUser.id,
        action: 'ADMIN_R2_RENAME',
        entityType: 'r2_object',
        entityId: cleanNew,
        details: { oldKey: cleanOld, newKey: cleanNew },
      });

      return { message: 'Object renamed/moved successfully', ...result };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Failed to rename/move R2 object', details: err.message });
    }
  });

  // 6. DELETE — Single R2 object
  fastify.delete('/object', { preHandler: adminOnly }, async (request, reply) => {
    const { key } = request.query || {};
    if (!key) {
      return reply.code(400).send({ error: 'Object key is required' });
    }

    try {
      await deleteFromR2(key);

      await logAudit({
        userId: request.currentUser.id,
        action: 'ADMIN_R2_DELETE',
        entityType: 'r2_object',
        entityId: key,
        details: { key },
      });

      return { message: 'Object deleted from R2', key };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to delete R2 object', details: err.message });
    }
  });

  // 7. DELETE — Bulk delete R2 objects
  fastify.post('/bulk-delete', { preHandler: adminOnly }, async (request, reply) => {
    const { keys } = request.body || {};
    if (!Array.isArray(keys) || keys.length === 0) {
      return reply.code(400).send({ error: 'An array of object keys is required' });
    }

    try {
      const result = await deleteManyFromR2(keys);

      await logAudit({
        userId: request.currentUser.id,
        action: 'ADMIN_R2_BULK_DELETE',
        entityType: 'r2_object',
        entityId: null,
        details: { deletedCount: result.deletedCount, keys },
      });

      return { message: `Deleted ${result.deletedCount} object(s) from R2`, deletedCount: result.deletedCount };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to bulk delete R2 objects', details: err.message });
    }
  });
}

module.exports = storageRoutes;
