-- Up Migration
-- Safari School Transport: Step 3 Auth Credentials & OAuth2 Refresh Token Rotation

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_hash TEXT;

CREATE TABLE refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  school_id UUID REFERENCES schools(id) ON DELETE CASCADE,
  role user_role NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  replaced_by_id UUID REFERENCES refresh_tokens(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  revoke_reason VARCHAR(80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT refresh_tokens_school_required_unless_platform CHECK (
    role = 'PLATFORM_ADMIN' OR school_id IS NOT NULL
  )
);

CREATE INDEX idx_refresh_tokens_family ON refresh_tokens (family_id);
CREATE INDEX idx_refresh_tokens_user_active ON refresh_tokens (user_id, revoked_at, expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE refresh_tokens TO safari_app;

ALTER TABLE refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens FORCE ROW LEVEL SECURITY;

CREATE POLICY refresh_tokens_isolation_policy ON refresh_tokens
  FOR ALL
  USING (
    app_is_platform_admin()
    OR (
      school_id IS NOT NULL
      AND school_id = app_current_school_id()
      AND user_id = app_current_user_id()
    )
  )
  WITH CHECK (
    app_is_platform_admin()
    OR (
      school_id IS NOT NULL
      AND school_id = app_current_school_id()
      AND user_id = app_current_user_id()
    )
  );

-- Down Migration
DROP POLICY IF EXISTS refresh_tokens_isolation_policy ON refresh_tokens;
ALTER TABLE refresh_tokens DISABLE ROW LEVEL SECURITY;
DROP TABLE IF EXISTS refresh_tokens;
ALTER TABLE users DROP COLUMN IF EXISTS password_hash;
