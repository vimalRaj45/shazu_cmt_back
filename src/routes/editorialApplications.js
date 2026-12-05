const path = require('path');
const db = require('../config/db');
const { authenticate, requireRoles } = require('../middlewares/auth');
const { uploadToR2, getDownloadPresignedUrl, deleteFromR2, getObjectBuffer } = require('../config/r2');
const { logAudit } = require('../services/auditService');

const ALLOWED_RESUME_EXTENSIONS = new Set(['.pdf', '.doc', '.docx']);
const MAX_RESUME_SIZE = 10 * 1024 * 1024; // 10 MB

function normalizeFields(fields = {}) {
  const fullName = String(fields.fullName || fields.full_name || fields.name || '').trim();
  const institutionalEmail = String(fields.institutionalEmail || fields.institutional_email || fields.email || '').trim().toLowerCase();
  const organization = String(fields.organization || fields.university || fields.affiliation || '').trim();
  const preferredRole = String(fields.preferredRole || fields.preferred_role || fields.role || '').trim();
  const researchDisciplines = String(
    fields.researchDisciplines ||
      fields.research_disciplines ||
      fields.disciplines ||
      fields.scholarOrOrcid ||
      ''
  ).trim();

  const publicationName = String(
    fields.publicationName ||
      fields.publication_name ||
      fields.journal ||
      fields.conference ||
      ''
  ).trim();

  let publicationType = String(fields.publicationType || fields.publication_type || '').trim().toLowerCase();
  if (!publicationType) {
    publicationType = fields.conference && !fields.journal ? 'conference' : 'journal';
  }
  if (!['journal', 'conference'].includes(publicationType)) {
    publicationType = 'journal';
  }

  const sourceSite = String(fields.sourceSite || fields.source_site || fields.source || '').trim();

  return {
    fullName,
    institutionalEmail,
    organization,
    preferredRole,
    researchDisciplines,
    publicationName,
    publicationType,
    sourceSite,
  };
}

async function editorialApplicationRoutes(fastify) {
  // Public Webhook: Receive Editorial Board Application + Resume/CV file (multipart/form-data) and store file in R2
  fastify.post('/webhook', async (request, reply) => {
    const configuredSecret = process.env.EDITORIAL_WEBHOOK_SECRET;
    if (configuredSecret) {
      const headerSecret =
        request.headers['x-webhook-secret'] ||
        (request.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (!headerSecret || headerSecret !== configuredSecret) {
        return reply.code(401).send({ error: 'Invalid or missing webhook secret' });
      }
    } else {
      request.log.warn('[Editorial Webhook] EDITORIAL_WEBHOOK_SECRET is not set; accepting unauthenticated webhook.');
    }

    if (!request.isMultipart()) {
      return reply.code(400).send({
        error: 'Content-Type must be multipart/form-data with the Resume/CV file attached.',
      });
    }

    const fields = {};
    let resumeFile = null;

    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          const buffer = await part.toBuffer();
          if (!resumeFile) {
            resumeFile = {
              filename: part.filename || 'resume.pdf',
              mimetype: part.mimetype || 'application/pdf',
              buffer,
              truncated: Boolean(part.file?.truncated),
            };
          }
        } else {
          fields[part.fieldname] = part.value;
        }
      }
    } catch (parseErr) {
      return reply.code(400).send({ error: 'Failed to parse multipart form data', details: parseErr.message });
    }

    const payload = normalizeFields(fields);
    if (
      !payload.fullName ||
      !payload.institutionalEmail ||
      !payload.organization ||
      !payload.preferredRole ||
      !payload.researchDisciplines ||
      !payload.publicationName
    ) {
      return reply.code(400).send({
        error:
          'fullName, institutionalEmail, organization, preferredRole, researchDisciplines, and publicationName (or journal/conference) are required.',
      });
    }

    if (!resumeFile || !resumeFile.buffer || resumeFile.buffer.length === 0) {
      return reply.code(400).send({ error: 'Resume / CV file is required.' });
    }

    if (resumeFile.truncated || resumeFile.buffer.length > MAX_RESUME_SIZE) {
      return reply.code(400).send({ error: 'Resume / CV file size exceeds the 10 MB limit.' });
    }

    const ext = path.extname(resumeFile.filename).toLowerCase();
    if (!ALLOWED_RESUME_EXTENSIONS.has(ext)) {
      return reply.code(400).send({
        error: `Unsupported Resume / CV file type (${ext || 'unknown'}). Allowed: ${Array.from(ALLOWED_RESUME_EXTENSIONS).join(', ')}`,
      });
    }

    try {
      // Check duplicate pending application BEFORE uploading to R2
      const dupRes = await db.query(
        `SELECT id FROM editorial_applications
         WHERE institutional_email = $1 AND LOWER(publication_name) = LOWER($2) AND status = 'pending'`,
        [payload.institutionalEmail, payload.publicationName]
      );
      if (dupRes.rows.length > 0) {
        return reply.code(409).send({
          error: 'A pending editorial application already exists for this email and publication.',
          applicationId: dupRes.rows[0].id,
        });
      }

      // Optional match to a conference record in CMT
      const confMatch = await db.query(
        `SELECT id FROM conferences WHERE LOWER(name) = LOWER($1) OR LOWER(short_name) = LOWER($1) LIMIT 1`,
        [payload.publicationName]
      );
      const conferenceId = confMatch.rows.length > 0 ? confMatch.rows[0].id : null;

      // Upload Resume / CV to Cloudflare R2
      const pubSlug = payload.publicationName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'general';
      const cleanOriginal = resumeFile.filename.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/_+/g, '_');
      const s3Key = `editorial-applications/${pubSlug}/${Date.now()}_${cleanOriginal}`;
      const r2Result = await uploadToR2(s3Key, resumeFile.buffer, resumeFile.mimetype);

      const sourceSite = payload.sourceSite || request.headers.origin || request.headers.referer || '';

      const insertRes = await db.query(
        `INSERT INTO editorial_applications (
          publication_name, publication_type, source_site, conference_id,
          full_name, institutional_email, organization, preferred_role,
          resume_file_name, resume_file_size, resume_mime_type, resume_s3_key, resume_public_url,
          research_disciplines, raw_payload
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        RETURNING *;`,
        [
          payload.publicationName,
          payload.publicationType,
          sourceSite || null,
          conferenceId,
          payload.fullName,
          payload.institutionalEmail,
          payload.organization,
          payload.preferredRole,
          resumeFile.filename,
          resumeFile.buffer.length,
          resumeFile.mimetype,
          s3Key,
          r2Result.publicUrl,
          payload.researchDisciplines,
          JSON.stringify(fields),
        ]
      );

      const application = insertRes.rows[0];

      await logAudit({
        conferenceId,
        userId: null,
        action: 'EDITORIAL_APPLICATION_RECEIVED',
        entityType: 'editorial_application',
        entityId: application.id,
        details: {
          publicationName: application.publication_name,
          publicationType: application.publication_type,
          preferredRole: application.preferred_role,
          institutionalEmail: application.institutional_email,
          resumeFileName: application.resume_file_name,
          resumeFileSize: application.resume_file_size,
        },
      });

      return reply.code(201).send({
        message: 'Editorial application and Resume/CV stored successfully',
        application,
      });
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Failed to store editorial application', details: err.message });
    }
  });

  // Admin / Chair: List editorial applications with filters & summary
  fastify.get('/', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { publicationName, publicationType, status, preferredRole, search, page = 1, limit = 50 } = request.query || {};

    try {
      const conditions = [];
      const params = [];

      if (publicationName) {
        params.push(publicationName);
        conditions.push(`ea.publication_name = $${params.length}`);
      }
      if (publicationType) {
        params.push(publicationType);
        conditions.push(`ea.publication_type = $${params.length}`);
      }
      if (status) {
        params.push(status);
        conditions.push(`ea.status = $${params.length}`);
      }
      if (preferredRole) {
        params.push(preferredRole);
        conditions.push(`ea.preferred_role = $${params.length}`);
      }
      if (search) {
        params.push(`%${search}%`);
        conditions.push(
          `(ea.full_name ILIKE $${params.length} OR ea.institutional_email ILIKE $${params.length} OR ea.organization ILIKE $${params.length} OR ea.research_disciplines ILIKE $${params.length} OR ea.publication_name ILIKE $${params.length})`
        );
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
      const parsedPage = Math.max(parseInt(page, 10) || 1, 1);
      const offset = (parsedPage - 1) * parsedLimit;

      const listParams = [...params, parsedLimit, offset];
      const listRes = await db.query(
        `SELECT ea.*,
                u.first_name AS reviewer_first_name,
                u.last_name AS reviewer_last_name
         FROM editorial_applications ea
         LEFT JOIN users u ON ea.reviewed_by = u.id
         ${whereClause}
         ORDER BY ea.created_at DESC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );

      const summaryRes = await db.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
           COUNT(*) FILTER (WHERE status = 'under_review')::int AS under_review,
           COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
           COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected
         FROM editorial_applications`
      );

      const pubsRes = await db.query(
        `SELECT publication_name, publication_type, COUNT(*)::int AS count
         FROM editorial_applications
         GROUP BY publication_name, publication_type
         ORDER BY count DESC, publication_name ASC`
      );

      return {
        applications: listRes.rows,
        summary: summaryRes.rows[0] || { total: 0, pending: 0, under_review: 0, approved: 0, rejected: 0 },
        publications: pubsRes.rows,
        pagination: { page: parsedPage, limit: parsedLimit },
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to fetch editorial applications', details: err.message });
    }
  });

  // Admin / Chair: Download or get presigned R2 URL for applicant's Resume / CV
  fastify.get('/:id/resume', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { id } = request.params;
    const { download } = request.query || {};

    try {
      const res = await db.query(
        'SELECT id, resume_file_name, resume_mime_type, resume_s3_key, resume_public_url FROM editorial_applications WHERE id = $1',
        [id]
      );
      if (res.rows.length === 0) {
        return reply.code(404).send({ error: 'Editorial application not found' });
      }
      const app = res.rows[0];
      if (!app.resume_s3_key) {
        return reply.code(404).send({ error: 'No Resume / CV file stored for this application' });
      }

      if (download === 'true') {
        const buffer = await getObjectBuffer(app.resume_s3_key);
        const safeName = (app.resume_file_name || 'resume.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
        reply.header('Content-Type', app.resume_mime_type || 'application/octet-stream');
        reply.header('Content-Disposition', `attachment; filename="${safeName}"`);
        return reply.send(buffer);
      }

      const downloadUrl = await getDownloadPresignedUrl(app.resume_s3_key);
      return {
        downloadUrl,
        fileName: app.resume_file_name,
        publicUrl: app.resume_public_url,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to retrieve Resume / CV', details: err.message });
    }
  });

  // Admin / Chair: Update application status & review notes
  fastify.patch('/:id/status', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { id } = request.params;
    const { status, reviewNotes } = request.body || {};
    const validStatuses = ['pending', 'under_review', 'approved', 'rejected'];

    if (!status || !validStatuses.includes(status)) {
      return reply.code(400).send({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }

    try {
      const updateRes = await db.query(
        `UPDATE editorial_applications
         SET status = $1,
             review_notes = COALESCE($2, review_notes),
             reviewed_by = $3,
             reviewed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4
         RETURNING *;`,
        [status, reviewNotes !== undefined ? String(reviewNotes).trim() : null, request.currentUser.id, id]
      );

      if (updateRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Editorial application not found' });
      }

      const updated = updateRes.rows[0];
      await logAudit({
        conferenceId: updated.conference_id,
        userId: request.currentUser.id,
        action: 'EDITORIAL_APPLICATION_STATUS_UPDATED',
        entityType: 'editorial_application',
        entityId: id,
        details: { status, publicationName: updated.publication_name, institutionalEmail: updated.institutional_email },
      });

      return { application: updated };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to update editorial application', details: err.message });
    }
  });

  // Admin / Chair: Delete application and remove Resume / CV from R2
  fastify.delete('/:id', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { id } = request.params;
    try {
      const existingRes = await db.query(
        'SELECT id, publication_name, institutional_email, resume_s3_key FROM editorial_applications WHERE id = $1',
        [id]
      );
      if (existingRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Editorial application not found' });
      }

      const app = existingRes.rows[0];
      if (app.resume_s3_key) {
        try {
          await deleteFromR2(app.resume_s3_key);
        } catch (r2Err) {
          request.log.warn(`Failed to delete R2 resume (${app.resume_s3_key}): ${r2Err.message}`);
        }
      }

      await db.query('DELETE FROM editorial_applications WHERE id = $1', [id]);

      await logAudit({
        userId: request.currentUser.id,
        action: 'EDITORIAL_APPLICATION_DELETED',
        entityType: 'editorial_application',
        entityId: id,
        details: { publicationName: app.publication_name, institutionalEmail: app.institutional_email },
      });

      return { message: 'Editorial application deleted', id };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to delete editorial application', details: err.message });
    }
  });
}

module.exports = editorialApplicationRoutes;
