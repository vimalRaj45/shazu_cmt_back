const fs = require('fs');
const path = require('path');
const db = require('../config/db');

async function migrate() {
  console.log('--- Starting Database Migration for Shazu Soft CMT ---');
  try {
    const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
    await db.query(schemaSql);

    // Update existing user roles if chair or participant exist
    await db.query(`
      UPDATE users SET role = 'admin' WHERE role = 'chair';
      UPDATE users SET role = 'author' WHERE role = 'participant';
    `);

    // Safely add rebuttal_notes column to submissions table if not exists
    try {
      await db.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS rebuttal_notes TEXT;`);
    } catch (colErr) {
      console.log('Column notice:', colErr.message);
    }

    // Safely add 9-question review columns to reviews table
    try {
      await db.query(`
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_relevance VARCHAR(100);
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_structure VARCHAR(100);
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_language VARCHAR(100);
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_figures_tables VARCHAR(100);
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_discussion_conclusions VARCHAR(100);
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_references_cited VARCHAR(100);
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_comments_authors TEXT;
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_special_comments_editor TEXT;
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS q_reviewer_decision VARCHAR(100);
      `);
    } catch (reviewColErr) {
      console.log('Review columns notice:', reviewColErr.message);
    }

    // Safely add profile columns to users table if not exists
    try {
      await db.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS qualification VARCHAR(100);
        ALTER TABLE users ADD COLUMN IF NOT EXISTS designation VARCHAR(150);
        ALTER TABLE users ADD COLUMN IF NOT EXISTS domain VARCHAR(150);
        ALTER TABLE users ADD COLUMN IF NOT EXISTS areas_of_interest TEXT[] DEFAULT '{}';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS expertise_keywords TEXT[] DEFAULT '{}';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS max_review_limit INTEGER DEFAULT 3;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS orcid_id VARCHAR(50);
        ALTER TABLE users ADD COLUMN IF NOT EXISTS google_scholar_url TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT;
      `);
    } catch (userColErr) {
      console.log('User columns notice:', userColErr.message);
    }

    // Safely update check constraint for 3 roles: admin, reviewer, author
    try {
      await db.query(`
        ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
        ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'reviewer', 'author'));
      `);
    } catch (constraintErr) {
      console.log('Constraint notice:', constraintErr.message);
    }

    // Safely ensure editorial_applications table, R2 file columns, and indices exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS editorial_applications (
        id SERIAL PRIMARY KEY,
        publication_name VARCHAR(255) NOT NULL,
        publication_type VARCHAR(50) NOT NULL DEFAULT 'journal' CHECK (publication_type IN ('journal', 'conference')),
        source_site VARCHAR(255),
        conference_id INTEGER REFERENCES conferences(id) ON DELETE SET NULL,
        full_name VARCHAR(200) NOT NULL,
        institutional_email VARCHAR(255) NOT NULL,
        organization VARCHAR(255) NOT NULL,
        preferred_role VARCHAR(100) NOT NULL,
        resume_file_name VARCHAR(255) NOT NULL,
        resume_file_size BIGINT NOT NULL,
        resume_mime_type VARCHAR(100),
        resume_s3_key TEXT NOT NULL,
        resume_public_url TEXT,
        research_disciplines TEXT NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'under_review', 'approved', 'rejected')),
        reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        review_notes TEXT,
        reviewed_at TIMESTAMP WITH TIME ZONE,
        raw_payload JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      ALTER TABLE editorial_applications DROP COLUMN IF EXISTS linkedin_url;
      ALTER TABLE editorial_applications DROP COLUMN IF EXISTS resume_cv_url;
      ALTER TABLE editorial_applications ADD COLUMN IF NOT EXISTS resume_file_name VARCHAR(255);
      ALTER TABLE editorial_applications ADD COLUMN IF NOT EXISTS resume_file_size BIGINT;
      ALTER TABLE editorial_applications ADD COLUMN IF NOT EXISTS resume_mime_type VARCHAR(100);
      ALTER TABLE editorial_applications ADD COLUMN IF NOT EXISTS resume_s3_key TEXT;
      ALTER TABLE editorial_applications ADD COLUMN IF NOT EXISTS resume_public_url TEXT;
      CREATE INDEX IF NOT EXISTS idx_editorial_apps_pub ON editorial_applications(publication_name);
      CREATE INDEX IF NOT EXISTS idx_editorial_apps_status ON editorial_applications(status);
      CREATE INDEX IF NOT EXISTS idx_editorial_apps_email ON editorial_applications(institutional_email);
    `);

    console.log('✅ Database tables, 3-role constraints, and indices successfully created/verified!');
  } catch (err) {
    console.error('❌ Migration failed:', err);
    process.exit(1);
  } finally {
    await db.pool.end();
  }
}

if (require.main === module) {
  migrate();
}

module.exports = migrate;
