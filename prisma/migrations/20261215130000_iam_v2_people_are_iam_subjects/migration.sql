-- IAM v2: people (and partner machines) are IAM subjects. IACMS no longer owns accounts, so its tables stop
-- pointing at the v1 `users` table, and columns that record who acted accept any IAM subject: a user id (uuid) or a
-- machine client id (`c_…`, partner API). Names come from the IACMS directory (identity_projection).
-- The v1 identity tables themselves (users, roles, user_roles, api_keys, oauth_*, …) are left in place here; they are
-- dropped by a later migration after the production cutover to IAM v2.

-- 1. Foreign keys from IACMS tables to v1 identity tables.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.conrelid::regclass AS tbl, c.conname
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND c.confrelid::regclass::text IN ('users', 'roles', 'api_keys')
      AND c.conrelid::regclass::text IN (
        'tenants', 'departments', 'workflows', 'cases', 'case_history', 'assignments', 'case_referrals',
        'case_attachments', 'audit_logs', 'webhooks', 'integrations', 'files', 'chunk_uploads',
        'chat_conversations', 'chat_participants', 'chat_messages', 'chat_attachments', 'chat_reactions'
      )
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

-- 2. Actor columns hold IAM subjects (user uuid or machine client id).
ALTER TABLE "workflows" ALTER COLUMN "created_by" TYPE TEXT USING "created_by"::text;
ALTER TABLE "cases" ALTER COLUMN "created_by" TYPE TEXT USING "created_by"::text;
ALTER TABLE "case_history" ALTER COLUMN "actor_id" TYPE TEXT USING "actor_id"::text;
ALTER TABLE "assignments" ALTER COLUMN "assigned_by" TYPE TEXT USING "assigned_by"::text;
ALTER TABLE "case_referrals" ALTER COLUMN "referred_by" TYPE TEXT USING "referred_by"::text;
ALTER TABLE "case_referrals" ALTER COLUMN "accepted_by" TYPE TEXT USING "accepted_by"::text;
ALTER TABLE "case_referrals" ALTER COLUMN "rejected_by" TYPE TEXT USING "rejected_by"::text;
ALTER TABLE "case_attachments" ALTER COLUMN "uploaded_by" TYPE TEXT USING "uploaded_by"::text;

-- 3. Directory lookups by person (names for any agency's staff, e.g. a referral's sender).
CREATE INDEX IF NOT EXISTS "identity_projection_subject_id_idx" ON "identity_projection" ("subject_id");
