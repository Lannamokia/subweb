ALTER TABLE projects ADD COLUMN IF NOT EXISTS watermark_enabled BIGINT NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS audit_enabled BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS watermark_tokens (
    token_hash VARCHAR(64) PRIMARY KEY NOT NULL,
    pattern_seed VARCHAR(64) NOT NULL,
    code_hex VARCHAR(32) NOT NULL,
    project_id VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_hash VARCHAR(64) NOT NULL,
    issued_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    viewport_width BIGINT NOT NULL,
    viewport_height BIGINT NOT NULL,
    dpr DOUBLE PRECISION NOT NULL,
    created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watermark_tokens_project ON watermark_tokens(project_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_watermark_tokens_code ON watermark_tokens(project_id, code_hex);

CREATE TABLE IF NOT EXISTS project_audit (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL,
    session_hash VARCHAR(64) NOT NULL DEFAULT '',
    action VARCHAR(80) NOT NULL,
    target_type VARCHAR(40) NOT NULL DEFAULT '',
    target_id VARCHAR(128) NOT NULL DEFAULT '',
    result VARCHAR(40) NOT NULL DEFAULT 'ok',
    ip VARCHAR(64) NOT NULL DEFAULT '',
    user_agent VARCHAR(256) NOT NULL DEFAULT '',
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_audit_project ON project_audit(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_project_audit_user ON project_audit(project_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_project_audit_action ON project_audit(project_id, action, created_at);
