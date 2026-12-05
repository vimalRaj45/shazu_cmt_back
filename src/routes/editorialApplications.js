const db = require('../config/db');
const { authenticate, requireRoles } = require('../middlewares/auth');
const { logAudit } = require('../services/auditService');

function isValidHttpUrl(value) {
  if (!value) return true;
  try {
    const parsed = new URL(String(value).trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeWebhookPayload(body = {}) {
  const fullName = (body.fullName || body.full_name || body.name || '').trim();
  const institutionalEmail = (body.institutionalEmail || body.institutional_email || body.email || '').trim().toLowerCase();
  const organization = (body.organization || body.university || body.affiliation || '').trim();
  const preferredRole = (body.preferredRole || body.preferred_role || body.role || '').trim();
  const linkedinUrl = (body.linkedinUrl || body.linkedin_url || body.linkedin || '').trim();
  const resumeCvUrl = (body.resumeCvUrl || body.resume_cv_url || body.cvUrl || body.resumeUrl || '').trim();
  const researchDisciplines = (
    body.researchDisciplines ||
    body.research_disciplines ||
    body.disciplines ||
    body.scholarOrOrcid ||
    ''
  ).trim();

  const publicationName = (
    body.publicationName ||
    body.publication_name ||
    body.journal ||
    body.conference ||
    ''
  ).trim();

  let publicationType = (body.publicationType || body.publication_type || '').trim().toLowerCase();
  if (!publicationType) {
    publicationType = body.conference && !body.journal ? 'conference' : 'journal';
  }
  if (!['journal', 'conference'].includes(publicationType)) {
    publicationType = 'journal';
  }

  const sourceSite = (body.sourceSite || body.source_site || body.source || '').trim();

  return {
    fullName,
    institutionalEmail,
    organization,
    preferredRole,
    linkedinUrl,
    resumeCvUrl,
    researchDisciplines,
    publicationName,
    publicationType,
    sourceSite,
  };
}

async function editorialApplicationRoutes(fastify) {
  // Public Webhook: Receive Editorial Board Applications from external journal/conference sites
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

    const payload = normalizeWebhookPayload(request.body || {});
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

    if (!isValidHttpUrl(payload.linkedinUrl) || !isValidHttpUrl(payload.resumeCvUrl)) {
      return reply.code(400).send({
        error: 'linkedinUrl and resumeCvUrl must be valid http:// or https:// URLs.',
      });
    }

    try {
      // Check duplicate pending application for same email + publication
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

      const sourceSite = payload.sourceSite || request.headers.origin || request.headers.referer || '';

      const insertRes = await db.query(
        `INSERT INTO editorial_applications (
          publication_name, publication_type, source_site, conference_id,
          full_name, institutional_email, organization, preferred_role,
          linkedin_url, resume_cv_url, research_disciplines, raw_payload
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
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
          payload.linkedinUrl || null,
          payload.resumeCvUrl || null,
          payload.researchDisciplines,
          JSON.stringify(request.body || {}),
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
        },
      });

      return reply.code(201).send({
        message: 'Editorial application received successfully',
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

  // Admin / Chair: Delete application
  fastify.delete('/:id', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { id } = request.params;
    try {
      const delRes = await db.query('DELETE FROM editorial_applications WHERE id = $1 RETURNING id, publication_name, institutional_email', [id]);
      if (delRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Editorial application not found' });
      }

      await logAudit({
        userId: request.currentUser.id,
        action: 'EDITORIAL_APPLICATION_DELETED',
        entityType: 'editorial_application',
        entityId: id,
        details: delRes.rows[0],
      });

      return { message: 'Editorial application deleted', id };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to delete editorial application', details: err.message });
    }
  });
}

module.exports = editorialApplicationRoutes;
