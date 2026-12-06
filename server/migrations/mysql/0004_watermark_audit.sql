ALTER TABLE projects ADD COLUMN watermark_enabled BIGINT NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN audit_enabled BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS watermark_tokens (
    token_hash VARCHAR(64) PRIMARY KEY NOT NULL,
    pattern_seed VARCHAR(64) NOT NULL,
    code_hex VARCHAR(32) NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    session_hash VARCHAR(64) NOT NULL,
    issued_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    viewport_width BIGINT NOT NULL,
    viewport_height BIGINT NOT NULL,
    dpr DOUBLE NOT NULL,
    created_at BIGINT NOT NULL,
    CONSTRAINT fk_watermark_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_watermark_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    INDEX idx_watermark_tokens_project (project_id, expires_at),
    INDEX idx_watermark_tokens_code (project_id, code_hex)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS project_audit (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    session_hash VARCHAR(64) NOT NULL DEFAULT '',
    action VARCHAR(80) NOT NULL,
    target_type VARCHAR(40) NOT NULL DEFAULT '',
    target_id VARCHAR(128) NOT NULL DEFAULT '',
    result VARCHAR(40) NOT NULL DEFAULT 'ok',
    ip VARCHAR(64) NOT NULL DEFAULT '',
    user_agent VARCHAR(256) NOT NULL DEFAULT '',
    metadata LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    CONSTRAINT fk_audit_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    INDEX idx_project_audit_project (project_id, created_at),
    INDEX idx_project_audit_user (project_id, user_id, created_at),
    INDEX idx_project_audit_action (project_id, action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
