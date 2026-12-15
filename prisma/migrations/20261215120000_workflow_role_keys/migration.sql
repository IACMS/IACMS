-- IAM v2: workflow steps and transitions name the roles allowed to act by IAM role KEY (the access token's `roles`
-- claim), not by IACMS-local role UUID. Existing UUIDs become the key the v1→v2 migration gives the same role
-- (iam-backend tools/v1-to-v2/lib/plan-roles.js roleKeyOf: lower-cased name, other characters → '-').

CREATE FUNCTION pg_temp.iam_role_key(role_name text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(NULLIF(regexp_replace(left(regexp_replace(regexp_replace(lower(trim(role_name)), '[^a-z0-9._-]+', '-', 'g'), '^[^a-z0-9]+', ''), 64), '-+$', ''), ''), 'role')
$$;

ALTER TABLE "workflow_steps" ADD COLUMN "allowed_roles" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "workflow_transitions" ADD COLUMN "allowed_roles" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "workflow_steps" s
SET "allowed_roles" = COALESCE((
  SELECT array_agg(DISTINCT pg_temp.iam_role_key(r."name") ORDER BY pg_temp.iam_role_key(r."name"))
  FROM "roles" r WHERE r."id" = ANY (s."allowed_role_ids")
), ARRAY[]::TEXT[])
WHERE cardinality(s."allowed_role_ids") > 0;

UPDATE "workflow_transitions" t
SET "allowed_roles" = COALESCE((
  SELECT array_agg(DISTINCT pg_temp.iam_role_key(r."name") ORDER BY pg_temp.iam_role_key(r."name"))
  FROM "roles" r WHERE r."id" = ANY (t."allowed_role_ids")
), ARRAY[]::TEXT[])
WHERE cardinality(t."allowed_role_ids") > 0;

ALTER TABLE "workflow_steps" DROP COLUMN "allowed_role_ids";
ALTER TABLE "workflow_transitions" DROP COLUMN "allowed_role_ids";
