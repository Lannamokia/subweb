ALTER TABLE projects ADD COLUMN watermark_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN audit_enabled INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS watermark_tokens (
    token_hash TEXT PRIMARY KEY NOT NULL,
    pattern_seed TEXT NOT NULL,
    code_hex TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_hash TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    viewport_width INTEGER NOT NULL,
    viewport_height INTEGER NOT NULL,
    dpr DOUBLE PRECISION NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watermark_tokens_project ON watermark_tokens(project_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_watermark_tokens_code ON watermark_tokens(project_id, code_hex);

CREATE TABLE IF NOT EXISTS project_audit (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    session_hash TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    target_type TEXT NOT NULL DEFAULT '',
    target_id TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT 'ok',
    ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_audit_project ON project_audit(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_project_audit_user ON project_audit(project_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_project_audit_action ON project_audit(project_id, action, created_at);
