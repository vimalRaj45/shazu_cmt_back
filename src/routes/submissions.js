const path = require('path');
const archiver = require('archiver');
const db = require('../config/db');
const { authenticate, requireRoles } = require('../middlewares/auth');
const { uploadToR2, getDownloadPresignedUrl, deleteFromR2, getObjectBuffer } = require('../config/r2');
const { sendSubmissionConfirmation, sendWithdrawalNotification } = require('../services/emailService');
const { logAudit } = require('../services/auditService');

async function submissionRoutes(fastify, options) {
  async function canAccessSubmission(user, submissionId, correspondingAuthorId) {
    if (user.role === 'admin' || user.role === 'chair') return true;
    if (correspondingAuthorId === user.id) return true;
    const assignedRes = await db.query(
      'SELECT id FROM reviewer_assignments WHERE submission_id = $1 AND reviewer_id = $2',
      [submissionId, user.id]
    );
    return assignedRes.rows.length > 0;
  }

  async function getAuthorizedFileDownload(fileId, currentUser) {
    const fileRes = await db.query(
      `SELECT sf.*, s.corresponding_author_id
       FROM submission_files sf
       JOIN submissions s ON sf.submission_id = s.id
       WHERE sf.id = $1`,
      [fileId]
    );
    if (fileRes.rows.length === 0) {
      return { status: 404, error: 'File not found' };
    }
    const file = fileRes.rows[0];
    const allowed = await canAccessSubmission(currentUser, file.submission_id, file.corresponding_author_id);
    if (!allowed) {
      return { status: 403, error: 'You are not authorized to access this file.' };
    }
    const downloadUrl = await getDownloadPresignedUrl(file.s3_key);
    return { status: 200, file, downloadUrl };
  }

  // Generate unique, race-condition-free submission number using PostgreSQL sequence
  async function allocateSubmissionIdAndNumber(client) {
    const year = new Date().getFullYear();
    const seqRes = await client.query("SELECT nextval(pg_get_serial_sequence('submissions', 'id')) AS id");
    const nextId = parseInt(seqRes.rows[0].id, 10);
    const submissionNumber = `CMT-${year}-${String(nextId + 100).padStart(5, '0')}`;
    return { nextId, submissionNumber };
  }

  // Author: List my submissions
  fastify.get('/my', { preHandler: [authenticate] }, async (request, reply) => {
    try {
      const userId = request.currentUser.id;
      const res = await db.query(
        `SELECT s.*, 
                c.name as conference_name, c.short_name as conference_short_name,
                t.name as track_name,
                pd.decision, pd.decision_notes,
                (SELECT json_agg(sa.* ORDER BY sa.author_order ASC) FROM submission_authors sa WHERE sa.submission_id = s.id) as authors,
                (SELECT json_agg(sf.*) FROM submission_files sf WHERE sf.submission_id = s.id) as files
         FROM submissions s
         JOIN conferences c ON s.conference_id = c.id
         LEFT JOIN tracks t ON s.track_id = t.id
         LEFT JOIN paper_decisions pd ON s.id = pd.submission_id
         WHERE s.corresponding_author_id = $1 OR s.id IN (
           SELECT submission_id FROM submission_authors WHERE email = $2
         )
         ORDER BY s.created_at DESC`,
        [userId, request.currentUser.email]
      );
      return { submissions: res.rows };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to fetch author submissions', details: err.message });
    }
  });

  // Chair/Admin: List all submissions for a conference
  fastify.get('/conference/:conferenceId', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { conferenceId } = request.params;
    const { trackId, status, search, page, limit } = request.query || {};

    try {
      let queryText = `
        SELECT s.*, 
               t.name as track_name,
               u.first_name as author_first_name, u.last_name as author_last_name, u.email as author_email,
               pd.decision, pd.decision_notes,
               (SELECT COUNT(*) FROM reviewer_assignments ra WHERE ra.submission_id = s.id) as assigned_reviewers_count,
               (SELECT COUNT(*) FROM reviews r WHERE r.submission_id = s.id AND r.is_draft = false) as completed_reviews_count,
               (SELECT ROUND(AVG(r.overall_score), 2) FROM reviews r WHERE r.submission_id = s.id AND r.is_draft = false) as average_score,
               (SELECT json_agg(sa.* ORDER BY sa.author_order ASC) FROM submission_authors sa WHERE sa.submission_id = s.id) as authors,
               (SELECT json_agg(sf.*) FROM submission_files sf WHERE sf.submission_id = s.id) as files
        FROM submissions s
        LEFT JOIN tracks t ON s.track_id = t.id
        LEFT JOIN users u ON s.corresponding_author_id = u.id
        LEFT JOIN paper_decisions pd ON s.id = pd.submission_id
        WHERE s.conference_id = $1
      `;
      const params = [conferenceId];

      if (trackId) {
        params.push(trackId);
        queryText += ` AND s.track_id = $${params.length}`;
      }

      if (status) {
        params.push(status);
        queryText += ` AND s.status = $${params.length}`;
      }

      if (search) {
        params.push(`%${search}%`);
        queryText += ` AND (s.title ILIKE $${params.length} OR s.submission_number ILIKE $${params.length})`;
      }

      queryText += ' ORDER BY s.id DESC';

      const parsedLimit = limit ? Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200) : null;
      const parsedPage = page ? Math.max(parseInt(page, 10) || 1, 1) : 1;
      if (parsedLimit) {
        const offset = (parsedPage - 1) * parsedLimit;
        params.push(parsedLimit, offset);
        queryText += ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
      }

      const res = await db.query(queryText, params);
      return { submissions: res.rows };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to fetch conference submissions', details: err.message });
    }
  });

  // Get single submission by ID
  fastify.get('/:id', { preHandler: [authenticate] }, async (request, reply) => {
    const { id } = request.params;
    const userId = request.currentUser.id;
    const userRole = request.currentUser.role;

    try {
      const res = await db.query(
        `SELECT s.*, 
                c.name as conference_name, c.short_name as conference_short_name,
                c.review_deadline, c.decision_date, c.camera_ready_deadline,
                t.name as track_name,
                u.first_name as author_first_name, u.last_name as author_last_name, u.email as author_email,
                pd.decision, pd.decision_notes
         FROM submissions s
         JOIN conferences c ON s.conference_id = c.id
         LEFT JOIN tracks t ON s.track_id = t.id
         LEFT JOIN users u ON s.corresponding_author_id = u.id
         LEFT JOIN paper_decisions pd ON s.id = pd.submission_id
         WHERE s.id = $1`,
        [id]
      );

      if (res.rows.length === 0) {
        return reply.code(404).send({ error: 'Submission not found' });
      }

      const submission = res.rows[0];

      // Access control check:
      // Admin/Chair can view all, Author can view own, Reviewer can view only if assigned
      const allowed = await canAccessSubmission(request.currentUser, id, submission.corresponding_author_id);
      if (!allowed) {
        return reply.code(403).send({ error: 'You are not authorized to view this paper submission.' });
      }

      // Fetch authors
      const authorsRes = await db.query('SELECT * FROM submission_authors WHERE submission_id = $1 ORDER BY author_order ASC', [id]);
      submission.authors = authorsRes.rows;

      // Fetch files
      const filesRes = await db.query('SELECT * FROM submission_files WHERE submission_id = $1 ORDER BY uploaded_at DESC', [id]);
      submission.files = filesRes.rows;

      return { submission };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to fetch submission', details: err.message });
    }
  });

  // Create new Paper Submission
  fastify.post('/', { preHandler: [authenticate] }, async (request, reply) => {
    const {
      conferenceId,
      trackId,
      title,
      abstract,
      keywords = [],
      authors = [],
    } = request.body || {};

    if (!conferenceId || !title || !abstract) {
      return reply.code(400).send({ error: 'Conference ID, Title, and Abstract are required' });
    }

    // Verify conference exists and is open
    const confRes = await db.query('SELECT * FROM conferences WHERE id = $1', [conferenceId]);
    if (confRes.rows.length === 0) {
      return reply.code(404).send({ error: 'Conference does not exist' });
    }
    const conf = confRes.rows[0];
    const isPrivileged = request.currentUser.role === 'admin' || request.currentUser.role === 'chair';

    if (!isPrivileged && conf.status !== 'open') {
      return reply.code(400).send({ error: `Submissions are currently closed for this conference (status: ${conf.status}).` });
    }

    if (!isPrivileged && conf.submission_deadline && new Date(conf.submission_deadline) < new Date()) {
      return reply.code(400).send({ error: 'The submission deadline for this conference has passed.' });
    }

    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      const { nextId, submissionNumber } = await allocateSubmissionIdAndNumber(client);

      const subRes = await client.query(
        `INSERT INTO submissions (id, conference_id, track_id, submission_number, title, abstract, keywords, corresponding_author_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'submitted')
         RETURNING *;`,
        [nextId, conferenceId, trackId || null, submissionNumber, title.trim(), abstract.trim(), keywords, request.currentUser.id]
      );

      const newSub = subRes.rows[0];

      // Add Primary / Corresponding Author first
      if (Array.isArray(authors) && authors.length > 0) {
        for (let i = 0; i < authors.length; i++) {
          const a = authors[i];
          await client.query(
            `INSERT INTO submission_authors (submission_id, name, email, institution, department, country, is_primary, is_corresponding, author_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);`,
            [
              newSub.id,
              a.name || `${request.currentUser.first_name} ${request.currentUser.last_name}`,
              a.email || request.currentUser.email,
              a.institution || request.currentUser.institution || '',
              a.department || '',
              a.country || '',
              i === 0,
              a.is_corresponding !== undefined ? a.is_corresponding : i === 0,
              i + 1,
            ]
          );
        }
      } else {
        // Default current user as primary author
        await client.query(
          `INSERT INTO submission_authors (submission_id, name, email, institution, department, country, is_primary, is_corresponding, author_order)
           VALUES ($1, $2, $3, $4, $5, $6, true, true, 1);`,
          [
            newSub.id,
            `${request.currentUser.first_name} ${request.currentUser.last_name}`,
            request.currentUser.email,
            request.currentUser.institution || '',
            request.currentUser.department || '',
            request.currentUser.country || '',
          ]
        );
      }

      await client.query('COMMIT');

      // Send automated Hostinger email confirmation
      sendSubmissionConfirmation({
        user: request.currentUser,
        conference: conf,
        submission: newSub,
      }).catch((e) => console.error('Failed to send submission email:', e.message));

      await logAudit({
        conferenceId,
        userId: request.currentUser.id,
        action: 'SUBMISSION_CREATED',
        entityType: 'submission',
        entityId: newSub.id,
        details: { submissionNumber: newSub.submission_number, title: newSub.title },
      });

      return { submission: newSub };
    } catch (err) {
      await client.query('ROLLBACK');
      return reply.code(500).send({ error: 'Failed to create submission', details: err.message });
    } finally {
      client.release();
    }
  });

  // Update/Edit Paper Submission (Author / Chair / Admin)
  fastify.put('/:id', { preHandler: [authenticate] }, async (request, reply) => {
    const { id } = request.params;
    const {
      title,
      abstract,
      keywords,
      trackId,
      authors,
    } = request.body || {};

    const userId = request.currentUser.id;
    const userRole = request.currentUser.role;

    const client = await db.getClient();
    try {
      const subRes = await client.query('SELECT * FROM submissions WHERE id = $1', [id]);
      if (subRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Submission not found' });
      }

      const submission = subRes.rows[0];
      const isOwner = submission.corresponding_author_id === userId;
      const isPrivileged = userRole === 'admin' || userRole === 'chair';

      if (!isOwner && !isPrivileged) {
        return reply.code(403).send({ error: 'You are not authorized to update this submission' });
      }

      // Check editable status for regular authors
      if (!isPrivileged && ['accepted', 'rejected', 'camera_ready_approved'].includes(submission.status)) {
        return reply.code(400).send({ error: `Cannot edit submission after it has been ${submission.status.replace(/_/g, ' ')}` });
      }

      await client.query('BEGIN');

      const updatedSubRes = await client.query(
        `UPDATE submissions SET
            title = COALESCE($1, title),
            abstract = COALESCE($2, abstract),
            keywords = COALESCE($3, keywords),
            track_id = COALESCE($4, track_id),
            updated_at = CURRENT_TIMESTAMP
         WHERE id = $5
         RETURNING *;`,
        [
          title ? title.trim() : null,
          abstract ? abstract.trim() : null,
          Array.isArray(keywords) ? keywords : null,
          trackId !== undefined ? trackId : null,
          id,
        ]
      );

      // If authors array provided, replace/synchronize authors
      if (Array.isArray(authors) && authors.length > 0) {
        await client.query('DELETE FROM submission_authors WHERE submission_id = $1', [id]);
        for (let i = 0; i < authors.length; i++) {
          const a = authors[i];
          await client.query(
            `INSERT INTO submission_authors (submission_id, name, email, institution, department, country, is_primary, is_corresponding, author_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);`,
            [
              id,
              a.name || `${request.currentUser.first_name} ${request.currentUser.last_name}`,
              a.email || request.currentUser.email,
              a.institution || '',
              a.department || '',
              a.country || '',
              a.is_primary !== undefined ? a.is_primary : (i === 0),
              a.is_corresponding !== undefined ? a.is_corresponding : (i === 0),
              a.author_order || (i + 1),
            ]
          );
        }
      }

      await client.query('COMMIT');

      // Fetch updated authors
      const authorsRes = await db.query('SELECT * FROM submission_authors WHERE submission_id = $1 ORDER BY author_order ASC', [id]);
      const updatedSubmission = updatedSubRes.rows[0];
      updatedSubmission.authors = authorsRes.rows;

      await logAudit({
        conferenceId: submission.conference_id,
        userId: request.currentUser.id,
        action: 'SUBMISSION_UPDATED',
        entityType: 'submission',
        entityId: id,
        details: { title: updatedSubmission.title, submissionNumber: submission.submission_number },
      });

      return { submission: updatedSubmission };
    } catch (err) {
      await client.query('ROLLBACK');
      return reply.code(500).send({ error: 'Failed to update submission', details: err.message });
    } finally {
      client.release();
    }
  });

  // Delete or Withdraw Paper Submission (Author / Admin / Chair)
  fastify.delete('/:id', { preHandler: [authenticate] }, async (request, reply) => {
    const { id } = request.params;
    const userId = request.currentUser.id;
    const userRole = request.currentUser.role;

    const client = await db.getClient();
    try {
      const subRes = await client.query('SELECT * FROM submissions WHERE id = $1', [id]);
      if (subRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Submission not found' });
      }

      const submission = subRes.rows[0];
      const isOwner = submission.corresponding_author_id === userId;
      const isPrivileged = userRole === 'admin' || userRole === 'chair';

      if (!isOwner && !isPrivileged) {
        return reply.code(403).send({ error: 'You are not authorized to delete this submission' });
      }

      // If regular author, verify not in accepted or approved status
      const isApprovedOrAccepted = ['accepted', 'camera_ready_pending', 'camera_ready_approved'].includes(submission.status);
      if (!isPrivileged && isApprovedOrAccepted) {
        return reply.code(400).send({
          error: 'This paper has already been accepted/approved for publication and cannot be deleted or withdrawn by authors. Please contact the conference chair if you need assistance.',
        });
      }

      // Fetch conference details
      const confRes = await client.query('SELECT * FROM conferences WHERE id = $1', [submission.conference_id]);
      const conference = confRes.rows[0] || {};

      // Fetch assigned reviewers so we can notify them of the paper withdrawal
      const assignedReviewersRes = await client.query(
        `SELECT u.email, u.first_name, u.last_name 
         FROM reviewer_assignments ra
         JOIN users u ON ra.reviewer_id = u.id
         WHERE ra.submission_id = $1`,
        [id]
      );
      const assignedReviewers = assignedReviewersRes.rows;

      // 1. Fetch and permanently delete all uploaded files from Cloudflare R2
      const filesRes = await client.query('SELECT * FROM submission_files WHERE submission_id = $1', [id]);
      for (const file of filesRes.rows) {
        if (file.s3_key) {
          try {
            await deleteFromR2(file.s3_key);
          } catch (r2Err) {
            request.log.warn(`Failed to delete object from R2 (${file.s3_key}): ${r2Err.message}`);
          }
        }
      }

      await client.query('BEGIN');

      // 2. Explicitly delete all associated child records across all dependent tables
      // (a) Session presentations (conference schedule slots)
      await client.query('DELETE FROM session_presentations WHERE submission_id = $1', [id]);

      // (b) Paper decisions (accept / reject / revision decision history)
      await client.query('DELETE FROM paper_decisions WHERE submission_id = $1', [id]);

      // (c) Peer reviews (scores, 9-question evaluations, feedback, chair confidential notes)
      await client.query('DELETE FROM reviews WHERE submission_id = $1', [id]);

      // (d) Conflict of interest declarations
      await client.query('DELETE FROM conflicts WHERE submission_id = $1', [id]);

      // (e) Reviewer assignments and invitations
      await client.query('DELETE FROM reviewer_assignments WHERE submission_id = $1', [id]);

      // (f) Submission files records
      await client.query('DELETE FROM submission_files WHERE submission_id = $1', [id]);

      // (g) Submission authors and co-authors
      await client.query('DELETE FROM submission_authors WHERE submission_id = $1', [id]);

      // (h) Finally, delete the main paper submission record
      await client.query('DELETE FROM submissions WHERE id = $1', [id]);

      await client.query('COMMIT');

      // Log audit trail
      await logAudit({
        conferenceId: submission.conference_id,
        userId: request.currentUser.id,
        action: isOwner ? 'SUBMISSION_WITHDRAWN' : 'ADMIN_DELETED_SUBMISSION',
        entityType: 'submission',
        entityId: id,
        details: { 
          submissionNumber: submission.submission_number, 
          title: submission.title,
          filesRemoved: filesRes.rows.length,
          reviewersNotified: assignedReviewers.length,
        },
      });

      // Notify assigned reviewers asynchronously
      if (assignedReviewers.length > 0 && typeof sendWithdrawalNotification === 'function') {
        for (const rev of assignedReviewers) {
          try {
            await sendWithdrawalNotification({
              toEmail: rev.email,
              toName: `${rev.first_name} ${rev.last_name}`,
              paperTitle: submission.title,
              submissionNumber: submission.submission_number,
              conferenceName: conference.name || conference.short_name || 'Conference',
              conferenceId: submission.conference_id,
            });
          } catch (mailErr) {
            request.log.warn(`Failed to send withdrawal notification to reviewer ${rev.email}: ${mailErr.message}`);
          }
        }
      }

      return { 
        message: 'Submission and all associated manuscripts, files, reviews, and assignments deleted successfully', 
        id 
      };
    } catch (err) {
      await client.query('ROLLBACK');
      return reply.code(500).send({ error: 'Failed to delete submission', details: err.message });
    } finally {
      client.release();
    }
  });

  // Update submission status (Admin / Chair)
  fastify.patch('/:id/status', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { id } = request.params;
    const { status, notes } = request.body || {};

    const validStatuses = ['draft', 'submitted', 'under_review', 'revision_required', 'accepted', 'rejected', 'camera_ready_pending', 'camera_ready_approved'];
    if (!status || !validStatuses.includes(status)) {
      return reply.code(400).send({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }

    try {
      const res = await db.query(
        `UPDATE submissions SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *`,
        [status, id]
      );
      if (res.rows.length === 0) {
        return reply.code(404).send({ error: 'Submission not found' });
      }

      const updatedSub = res.rows[0];

      await logAudit({
        conferenceId: updatedSub.conference_id,
        userId: request.currentUser.id,
        action: 'SUBMISSION_STATUS_UPDATED',
        entityType: 'submission',
        entityId: id,
        details: { newStatus: status, notes },
      });

      return { submission: updatedSub };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to update submission status', details: err.message });
    }
  });

  // Upload file (manuscript, supplementary, revision, camera_ready, presentation) directly to R2
  fastify.post('/:id/upload-file', { preHandler: [authenticate] }, async (request, reply) => {
    const { id } = request.params;
    const data = await request.file();

    if (!data) {
      return reply.code(400).send({ error: 'No file uploaded' });
    }

    try {
      const subRes = await db.query(
        `SELECT s.*, c.short_name as conference_short_name
         FROM submissions s
         LEFT JOIN conferences c ON s.conference_id = c.id
         WHERE s.id = $1`,
        [id]
      );
      if (subRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Submission not found' });
      }
      const submission = subRes.rows[0];

      const isPrivileged = request.currentUser.role === 'admin' || request.currentUser.role === 'chair';
      const isOwner = submission.corresponding_author_id === request.currentUser.id;
      if (!isPrivileged && !isOwner) {
        return reply.code(403).send({ error: 'You are not authorized to upload files to this submission.' });
      }

      const queryType = request.query && (request.query.fileType || request.query.type);
      let fileType = queryType || (data.fields && data.fields.fileType && data.fields.fileType.value);

      // If not explicitly provided, infer from current submission status
      if (!fileType) {
        if (submission.status === 'revision_required') {
          fileType = 'revision';
        } else if (
          submission.status === 'accepted' ||
          submission.status === 'camera_ready_pending' ||
          submission.status === 'camera_ready_approved'
        ) {
          fileType = 'camera_ready';
        } else {
          fileType = 'manuscript';
        }
      }

      const buffer = await data.toBuffer();
      const originalFilename = data.filename || 'manuscript.pdf';
      const mimeType = data.mimetype;
      const fileSize = buffer.length;

      const ALLOWED_EXTENSIONS = new Set(['.pdf', '.doc', '.docx', '.zip', '.ppt', '.pptx', '.tex']);
      const ext = (path.extname(originalFilename) || '.pdf').toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        return reply.code(400).send({ error: `Unsupported file type (${ext}). Allowed: ${Array.from(ALLOWED_EXTENSIONS).join(', ')}` });
      }

      const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
      if (fileSize > MAX_FILE_SIZE || data.file?.truncated) {
        return reply.code(400).send({ error: 'File size exceeds the 10 MB limit. Please upload a smaller file.' });
      }

      // Get current version count for this file type to assign next version
      const verRes = await db.query(
        'SELECT COUNT(*) FROM submission_files WHERE submission_id = $1 AND file_type = $2',
        [id, fileType]
      );
      const nextVersion = parseInt(verRes.rows[0].count, 10) + 1;

      // Build standardized, space-free file name
      const confCode = (submission.conference_short_name || 'CONF').replace(/[^a-zA-Z0-9_-]/g, '_');
      const subCode = (submission.submission_number || `SUB-${submission.id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
      const typeLabel = fileType === 'camera_ready' ? 'CameraReady' : fileType === 'revision' ? 'Revision' : fileType === 'supplementary' ? 'Supplementary' : 'Manuscript';
      
      // Standardized display name e.g. "ICACIT-2026_CMT-2026-00101_Revision_v2.pdf"
      const standardizedFilename = `${confCode}_${subCode}_${typeLabel}_v${nextVersion}${ext}`;

      // Clean original filename without spaces for S3 storage safety
      const cleanOriginal = originalFilename.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/_+/g, '_');
      const timestamp = Date.now();
      const s3Key = `conferences/${submission.conference_id}/submissions/${subCode}/${fileType}_v${nextVersion}_${timestamp}_${cleanOriginal}`;

      // Upload to Cloudflare R2
      const r2Result = await uploadToR2(s3Key, buffer, mimeType);

      // Record in DB with the clean standardized filename
      const fileRecordRes = await db.query(
        `INSERT INTO submission_files (submission_id, file_type, file_name, file_size, mime_type, s3_key, public_url, version, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *;`,
        [id, fileType, standardizedFilename, fileSize, mimeType, s3Key, r2Result.publicUrl, nextVersion, request.currentUser.id]
      );

      // Update submission status if uploading revision or camera-ready
      let updatedStatus = submission.status;
      if (fileType === 'revision' || submission.status === 'revision_required') {
        const queryRebuttal = request.query && request.query.rebuttalNotes;
        const fieldRebuttal = data.fields && data.fields.rebuttalNotes && data.fields.rebuttalNotes.value;
        const rebuttalNotes = queryRebuttal || fieldRebuttal || '';
        updatedStatus = 'under_review';
        await db.query(
          `UPDATE submissions 
           SET status = 'under_review', 
               rebuttal_notes = COALESCE(NULLIF($1, ''), rebuttal_notes), 
               updated_at = CURRENT_TIMESTAMP 
           WHERE id = $2`,
          [rebuttalNotes ? String(rebuttalNotes).trim() : null, id]
        );
      } else if (fileType === 'camera_ready') {
        updatedStatus = 'camera_ready_pending';
        await db.query(`UPDATE submissions SET status = 'camera_ready_pending', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
      }

      await logAudit({
        conferenceId: submission.conference_id,
        userId: request.currentUser.id,
        action: 'FILE_UPLOADED',
        entityType: 'submission_file',
        entityId: fileRecordRes.rows[0].id,
        details: { submissionId: id, fileType, filename: standardizedFilename, originalFilename, size: fileSize },
      });

      return { file: fileRecordRes.rows[0] };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'File upload failed', details: err.message });
    }
  });

  // Get download presigned URL / file details
  fastify.get('/files/:fileId', { preHandler: [authenticate] }, async (request, reply) => {
    const { fileId } = request.params;
    try {
      const result = await getAuthorizedFileDownload(fileId, request.currentUser);
      if (result.error) {
        return reply.code(result.status).send({ error: result.error });
      }
      const { file, downloadUrl } = result;
      return {
        file,
        downloadUrl,
        publicUrl: file.public_url,
        fileName: file.file_name,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to generate download URL', details: err.message });
    }
  });

  // Get download presigned URL for a file (legacy alias)
  fastify.get('/files/:fileId/download', { preHandler: [authenticate] }, async (request, reply) => {
    const { fileId } = request.params;
    try {
      const result = await getAuthorizedFileDownload(fileId, request.currentUser);
      if (result.error) {
        return reply.code(result.status).send({ error: result.error });
      }
      const { file, downloadUrl } = result;
      return {
        downloadUrl,
        publicUrl: file.public_url,
        fileName: file.file_name,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to generate download URL', details: err.message });
    }
  });

  // Delete a submission file (Admin / Chair / File Owner)
  fastify.delete('/files/:fileId', { preHandler: [authenticate] }, async (request, reply) => {
    const { fileId } = request.params;
    const idNum = parseInt(fileId, 10);
    if (isNaN(idNum)) {
      return reply.code(400).send({ error: 'Invalid file ID' });
    }

    try {
      const fileRes = await db.query(
        `SELECT sf.*, s.conference_id, s.corresponding_author_id, s.submission_number
         FROM submission_files sf
         JOIN submissions s ON sf.submission_id = s.id
         WHERE sf.id = $1`,
        [idNum]
      );

      if (fileRes.rows.length === 0) {
        return reply.code(404).send({ error: 'File not found in database or already deleted' });
      }

      const file = fileRes.rows[0];
      const isPrivileged = request.currentUser.role === 'admin' || request.currentUser.role === 'chair';
      const isOwner = request.currentUser.id === file.uploaded_by || request.currentUser.id === file.corresponding_author_id;

      if (!isPrivileged && !isOwner) {
        return reply.code(403).send({ error: 'You do not have permission to delete this file' });
      }

      // 1. Delete from R2 bucket
      if (file.s3_key) {
        try {
          await deleteFromR2(file.s3_key);
        } catch (r2Err) {
          request.log.warn(`Failed to delete object from R2 (${file.s3_key}): ${r2Err.message}`);
        }
      }

      // 2. Delete from DB
      await db.query('DELETE FROM submission_files WHERE id = $1', [idNum]);

      // 3. Audit log
      await logAudit({
        conferenceId: file.conference_id,
        userId: request.currentUser.id,
        action: 'FILE_DELETED',
        entityType: 'submission_file',
        entityId: idNum,
        details: { submissionId: file.submission_id, submissionNumber: file.submission_number, fileName: file.file_name },
      });

      return { message: 'File deleted successfully', fileId: idNum };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to delete file', details: err.message });
    }
  });

  // Download all files as a ZIP archive (Chair/Admin)
  fastify.get('/conference/:conferenceId/download-zip', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { conferenceId } = request.params;
    const { fileType, trackId, status } = request.query || {};

    try {
      let query = `
        SELECT sf.*, s.submission_number, s.title, c.short_name as conference_short_name
        FROM submission_files sf
        JOIN submissions s ON sf.submission_id = s.id
        JOIN conferences c ON s.conference_id = c.id
        WHERE s.conference_id = $1
      `;
      const params = [conferenceId];

      if (fileType && fileType !== 'all') {
        params.push(fileType);
        query += ` AND sf.file_type = $${params.length}`;
      }

      if (trackId) {
        params.push(trackId);
        query += ` AND s.track_id = $${params.length}`;
      }

      if (status) {
        params.push(status);
        query += ` AND s.status = $${params.length}`;
      }

      query += ` ORDER BY s.submission_number ASC, sf.version DESC`;

      const filesRes = await db.query(query, params);
      if (filesRes.rows.length === 0) {
        return reply.code(404).send({ error: 'No files found matching the criteria to download' });
      }

      const confCode = (filesRes.rows[0].conference_short_name || 'CONF').replace(/[^a-zA-Z0-9_-]/g, '_');
      const zipFilename = `${confCode}_Submissions_Backup_${new Date().toISOString().slice(0, 10)}.zip`;

      const archive = archiver('zip', { zlib: { level: 6 } });

      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', `attachment; filename="${zipFilename}"`);

      // Pipe archive to response stream
      reply.send(archive);

      for (const f of filesRes.rows) {
        try {
          const buffer = await getObjectBuffer(f.s3_key);
          const subFolder = f.submission_number ? f.submission_number.replace(/[^a-zA-Z0-9_-]/g, '_') : `SUB_${f.submission_id}`;
          const cleanName = f.file_name ? f.file_name.replace(/[^a-zA-Z0-9._-]/g, '_') : `file_${f.id}.pdf`;
          archive.append(buffer, { name: `${subFolder}/${cleanName}` });
        } catch (fileErr) {
          request.log.error(`[ZIP Warning] Failed to add file ${f.id} (${f.s3_key}): ${fileErr.message}`);
        }
      }

      await archive.finalize();
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Failed to generate ZIP archive', details: err.message });
    }
  });

  // Bulk Delete Submission Files (Admin / Chair)
  fastify.post('/conference/:conferenceId/bulk-delete-files', { preHandler: [authenticate, requireRoles('admin', 'chair')] }, async (request, reply) => {
    const { conferenceId } = request.params;
    const { fileIds } = request.body || {};

    if (!Array.isArray(fileIds) || fileIds.length === 0) {
      return reply.code(400).send({ error: 'Please provide an array of fileIds to delete' });
    }

    try {
      const filesRes = await db.query(
        `SELECT sf.id, sf.s3_key, sf.file_name, sf.submission_id, s.conference_id, s.submission_number
         FROM submission_files sf
         JOIN submissions s ON sf.submission_id = s.id
         WHERE sf.id = ANY($1::int[]) AND s.conference_id = $2`,
        [fileIds, conferenceId]
      );

      let deletedCount = 0;
      for (const f of filesRes.rows) {
        if (f.s3_key) {
          try {
            await deleteFromR2(f.s3_key);
          } catch (r2Err) {
            request.log.warn(`Failed to delete R2 object (${f.s3_key}): ${r2Err.message}`);
          }
        }
        await db.query('DELETE FROM submission_files WHERE id = $1', [f.id]);
        deletedCount++;
      }

      await logAudit({
        conferenceId,
        userId: request.currentUser.id,
        action: 'BULK_FILES_DELETED',
        entityType: 'submission_file',
        entityId: null,
        details: { deletedCount, fileIds },
      });

      return { message: `Successfully deleted ${deletedCount} files`, deletedCount };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to bulk delete files', details: err.message });
    }
  });
}

module.exports = submissionRoutes;
