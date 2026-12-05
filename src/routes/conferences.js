const db = require('../config/db');
const { authenticate, requireRoles } = require('../middlewares/auth');
const { logAudit } = require('../services/auditService');

async function conferenceRoutes(fastify, options) {
  // List conferences (Regular users only see active & non-completed; Admins see all)
  fastify.get('/', async (request, reply) => {
    try {
      let isAdminOrChair = false;
      try {
        const authHeader = request.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
          const token = authHeader.substring(7);
          const decoded = fastify.jwt.verify(token);
          if (decoded && (decoded.role === 'admin' || decoded.role === 'chair')) {
            isAdminOrChair = true;
          }
        }
      } catch (_) {}

      const { all } = request.query || {};
      let whereClause = '';
      if (!isAdminOrChair && all !== 'true') {
        whereClause = `WHERE (c.is_active IS NULL OR c.is_active = true) AND c.status != 'completed'`;
      }

      const res = await db.query(`
        SELECT c.*, 
               u.first_name as creator_first_name, u.last_name as creator_last_name,
               (SELECT COUNT(*) FROM tracks WHERE conference_id = c.id) as track_count,
               (SELECT COUNT(*) FROM submissions WHERE conference_id = c.id) as submission_count
        FROM conferences c
        LEFT JOIN users u ON c.created_by = u.id
        ${whereClause}
        ORDER BY c.start_date DESC
      `);
      return { conferences: res.rows };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to fetch conferences', details: err.message });
    }
  });

  // Public: Verify if a partner journal / conference exists and is active in CMT
  fastify.get('/verify-partner', async (request, reply) => {
    const rawName = (request.query?.name || request.query?.journal || request.query?.conference || '').trim();
    if (!rawName) {
      return reply.code(400).send({ error: 'Journal or conference name is required' });
    }

    try {
      const confRes = await db.query(
        `SELECT id, name, short_name, status, is_active, submission_deadline, start_date, end_date
         FROM conferences
         WHERE LOWER(short_name) = LOWER($1) OR LOWER(name) = LOWER($1)
         ORDER BY id DESC
         LIMIT 1`,
        [rawName]
      );

      if (confRes.rows.length === 0) {
        return {
          exists: false,
          active: false,
          submissionsOpen: false,
          reason: 'not_found',
          status: null,
          message: `"${rawName}" does not exist in CMT.`,
        };
      }

      const conf = confRes.rows[0];
      const isInactive = conf.is_active === false || conf.status === 'draft' || conf.status === 'completed';
      const statusLabel = String(conf.status || 'unknown').replace(/_/g, ' ');

      if (isInactive) {
        return {
          exists: true,
          active: false,
          submissionsOpen: false,
          reason: 'inactive',
          status: conf.status,
          conference: conf,
          message: `"${conf.name}" (${conf.short_name}) is currently not active (Status: ${statusLabel}).`,
        };
      }

      return {
        exists: true,
        active: true,
        submissionsOpen: conf.status === 'open',
        reason: 'active',
        status: conf.status,
        conference: conf,
        message: `Verified active: "${conf.name}" (${conf.short_name}) — Status: ${statusLabel}.`,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to verify partner journal/conference', details: err.message });
    }
  });

  // Get conference by ID (with tracks, chairs, and stats)
  fastify.get('/:id', async (request, reply) => {
    const { id } = request.params;
    try {
      const confRes = await db.query(
        `SELECT c.*, u.first_name as creator_first_name, u.last_name as creator_last_name
         FROM conferences c
         LEFT JOIN users u ON c.created_by = u.id
         WHERE c.id = $1`,
        [id]
      );

      if (confRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Conference not found' });
      }

      const conf = confRes.rows[0];

      // Tracks
      const tracksRes = await db.query('SELECT * FROM tracks WHERE conference_id = $1 ORDER BY name ASC', [id]);
      conf.tracks = tracksRes.rows;

      // Chairs
      const chairsRes = await db.query(
        `SELECT u.id, u.first_name, u.last_name, u.email, u.institution 
         FROM conference_chairs cc
         JOIN users u ON cc.user_id = u.id
         WHERE cc.conference_id = $1`,
        [id]
      );
      conf.chairs = chairsRes.rows;

      // Reviewers count
      const revCountRes = await db.query('SELECT COUNT(*) FROM conference_reviewers WHERE conference_id = $1', [id]);
      conf.reviewer_count = parseInt(revCountRes.rows[0].count, 10);

      // Submission count
      const subCountRes = await db.query('SELECT COUNT(*) FROM submissions WHERE conference_id = $1', [id]);
      conf.submission_count = parseInt(subCountRes.rows[0].count, 10);

      return { conference: conf };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to fetch conference details', details: err.message });
    }
  });

  // Create conference (Admin or Chair)
  fastify.post('/', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const {
      name,
      shortName,
      description,
      venue,
      logoUrl,
      startDate,
      endDate,
      submissionDeadline,
      reviewDeadline,
      decisionDate,
      cameraReadyDeadline,
      status = 'open',
      chairIds = [],
      tracks = [],
    } = request.body || {};

    if (!name || !shortName || !startDate || !endDate || !submissionDeadline) {
      return reply.code(400).send({ error: 'Conference Name, Short Name, Start/End Dates, and Submission Deadline are required.' });
    }

    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      const confRes = await client.query(
        `INSERT INTO conferences (name, short_name, description, venue, logo_url, start_date, end_date, submission_deadline, review_deadline, decision_date, camera_ready_deadline, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *;`,
        [
          name,
          shortName,
          description || '',
          venue || '',
          logoUrl || '',
          startDate,
          endDate,
          submissionDeadline,
          reviewDeadline || null,
          decisionDate || null,
          cameraReadyDeadline || null,
          status,
          request.currentUser.id,
        ]
      );

      const newConf = confRes.rows[0];

      // Add default chair if creator is chair/admin or explicit chairIds
      const chairsToAssign = new Set(chairIds);
      chairsToAssign.add(request.currentUser.id);

      for (const chairId of chairsToAssign) {
        await client.query(
          `INSERT INTO conference_chairs (conference_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING;`,
          [newConf.id, chairId]
        );
      }

      // Add tracks if provided
      if (Array.isArray(tracks) && tracks.length > 0) {
        for (const t of tracks) {
          const tName = typeof t === 'string' ? t : t.name;
          const tDesc = typeof t === 'object' ? t.description : '';
          if (tName && tName.trim()) {
            await client.query(
              `INSERT INTO tracks (conference_id, name, description, is_active) VALUES ($1, $2, $3, true);`,
              [newConf.id, tName.trim(), tDesc || '']
            );
          }
        }
      } else {
        // Default General track
        await client.query(
          `INSERT INTO tracks (conference_id, name, description, is_active) VALUES ($1, 'Main Track', 'General Track', true);`,
          [newConf.id]
        );
      }

      await client.query('COMMIT');

      await logAudit({
        conferenceId: newConf.id,
        userId: request.currentUser.id,
        action: 'CONFERENCE_CREATED',
        entityType: 'conference',
        entityId: newConf.id,
        details: { name: newConf.name, shortName: newConf.short_name },
      });

      return { conference: newConf };
    } catch (err) {
      await client.query('ROLLBACK');
      return reply.code(500).send({ error: 'Failed to create conference', details: err.message });
    } finally {
      client.release();
    }
  });

  // Update conference
  fastify.put('/:id', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { id } = request.params;
    const {
      name,
      shortName,
      description,
      venue,
      logoUrl,
      startDate,
      endDate,
      submissionDeadline,
      reviewDeadline,
      decisionDate,
      cameraReadyDeadline,
      status,
      isActive,
    } = request.body || {};

    try {
      const res = await db.query(
        `UPDATE conferences SET
            name = COALESCE($1, name),
            short_name = COALESCE($2, short_name),
            description = COALESCE($3, description),
            venue = COALESCE($4, venue),
            logo_url = COALESCE($5, logo_url),
            start_date = COALESCE($6, start_date),
            end_date = COALESCE($7, end_date),
            submission_deadline = COALESCE($8, submission_deadline),
            review_deadline = COALESCE($9, review_deadline),
            decision_date = COALESCE($10, decision_date),
            camera_ready_deadline = COALESCE($11, camera_ready_deadline),
            status = COALESCE($12, status),
            is_active = COALESCE($13, is_active),
            updated_at = CURRENT_TIMESTAMP
         WHERE id = $14
         RETURNING *;`,
        [
          name,
          shortName,
          description,
          venue,
          logoUrl,
          startDate,
          endDate,
          submissionDeadline,
          reviewDeadline,
          decisionDate,
          cameraReadyDeadline,
          status,
          isActive !== undefined ? isActive : null,
          id,
        ]
      );

      if (res.rows.length === 0) {
        return reply.code(404).send({ error: 'Conference not found' });
      }

      await logAudit({
        conferenceId: id,
        userId: request.currentUser.id,
        action: 'CONFERENCE_UPDATED',
        entityType: 'conference',
        entityId: id,
        details: { status, name, isActive },
      });

      return { conference: res.rows[0] };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to update conference', details: err.message });
    }
  });

  // Toggle Conference Active/Deactivated State (Hide from users)
  fastify.patch('/:id/toggle-active', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { id } = request.params;
    try {
      const confRes = await db.query('SELECT * FROM conferences WHERE id = $1', [id]);
      if (confRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Conference not found' });
      }

      const conf = confRes.rows[0];
      const newActiveState = !(conf.is_active ?? true);

      const updateRes = await db.query(
        `UPDATE conferences 
         SET is_active = $1, 
             updated_at = CURRENT_TIMESTAMP 
         WHERE id = $2 
         RETURNING *;`,
        [newActiveState, id]
      );

      await logAudit({
        conferenceId: id,
        userId: request.currentUser.id,
        action: newActiveState ? 'CONFERENCE_ACTIVATED' : 'CONFERENCE_DEACTIVATED',
        entityType: 'conference',
        entityId: id,
        details: { conferenceName: conf.name, isActive: newActiveState },
      });

      return {
        message: newActiveState
          ? 'Conference activated and now visible to users.'
          : 'Conference deactivated and hidden from regular users.',
        conference: updateRes.rows[0],
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to toggle conference status', details: err.message });
    }
  });

  // Delete conference (Admin / Chair)
  fastify.delete('/:id', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { id } = request.params;
    const { force } = request.query || {};
    const client = await db.getClient();
    try {
      const confRes = await client.query('SELECT * FROM conferences WHERE id = $1', [id]);
      if (confRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Conference not found' });
      }

      const conf = confRes.rows[0];

      // Check if active submissions exist
      const subRes = await client.query('SELECT COUNT(*) FROM submissions WHERE conference_id = $1', [id]);
      const subCount = parseInt(subRes.rows[0].count, 10);
      if (subCount > 0 && force !== 'true') {
        return reply.code(400).send({
          error: `Cannot delete conference with ${subCount} existing paper submissions. You can Deactivate it (to hide from users) or force delete.`,
          hasSubmissions: true,
          submissionCount: subCount,
        });
      }

      await client.query('BEGIN');

      // 1. Delete session presentations (referencing conference_sessions and submissions)
      await client.query(
        `DELETE FROM session_presentations 
         WHERE session_id IN (SELECT id FROM conference_sessions WHERE conference_id = $1)
            OR submission_id IN (SELECT id FROM submissions WHERE conference_id = $1)`,
        [id]
      );

      // 2. Delete conference sessions
      await client.query('DELETE FROM conference_sessions WHERE conference_id = $1', [id]);

      // 3. Delete conflicts
      await client.query(
        `DELETE FROM conflicts 
         WHERE conference_id = $1 
            OR submission_id IN (SELECT id FROM submissions WHERE conference_id = $1)`,
        [id]
      );

      // 4. Delete announcements
      await client.query('DELETE FROM announcements WHERE conference_id = $1', [id]);

      // 5. Delete submission child records & submissions
      await client.query('DELETE FROM reviews WHERE submission_id IN (SELECT id FROM submissions WHERE conference_id = $1)', [id]);
      await client.query('DELETE FROM reviewer_assignments WHERE submission_id IN (SELECT id FROM submissions WHERE conference_id = $1)', [id]);
      await client.query('DELETE FROM paper_decisions WHERE submission_id IN (SELECT id FROM submissions WHERE conference_id = $1)', [id]);
      await client.query('DELETE FROM submission_files WHERE submission_id IN (SELECT id FROM submissions WHERE conference_id = $1)', [id]);
      await client.query('DELETE FROM submission_authors WHERE submission_id IN (SELECT id FROM submissions WHERE conference_id = $1)', [id]);
      await client.query('DELETE FROM submissions WHERE conference_id = $1', [id]);

      // 6. Delete conference chairs and reviewers
      await client.query('DELETE FROM conference_chairs WHERE conference_id = $1', [id]);
      await client.query('DELETE FROM conference_reviewers WHERE conference_id = $1', [id]);

      // 7. Delete tracks
      await client.query('DELETE FROM tracks WHERE conference_id = $1', [id]);

      // 8. Disassociate email logs and audit logs (set conference_id to NULL to preserve logs without FK violation)
      await client.query('UPDATE email_logs SET conference_id = NULL WHERE conference_id = $1', [id]);
      await client.query('UPDATE audit_logs SET conference_id = NULL WHERE conference_id = $1', [id]);

      // 9. Finally delete the conference itself
      await client.query('DELETE FROM conferences WHERE id = $1', [id]);

      await client.query('COMMIT');

      await logAudit({
        conferenceId: null,
        userId: request.currentUser?.id,
        action: 'ADMIN_DELETED_CONFERENCE',
        entityType: 'conference',
        entityId: id,
        details: { conferenceName: conf.name, shortName: conf.short_name, forced: force === 'true' },
      });

      return { message: 'Conference deleted successfully', id };
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('[Delete Conference Error]:', err);
      return reply.code(500).send({ error: 'Failed to delete conference', details: err.message });
    } finally {
      client.release();
    }
  });
}

module.exports = conferenceRoutes;
