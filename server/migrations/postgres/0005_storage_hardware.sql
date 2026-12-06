ALTER TABLE projects ADD COLUMN IF NOT EXISTS storage_backend VARCHAR(16) NOT NULL DEFAULT 'local';
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS storage_backend VARCHAR(16) NOT NULL DEFAULT 'local';
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS object_key TEXT NOT NULL DEFAULT '';
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS transcoder_backend VARCHAR(16) NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS app_settings (
    setting_key VARCHAR(128) PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS hardware_probes (
    backend VARCHAR(16) PRIMARY KEY NOT NULL,
    encoder VARCHAR(64) NOT NULL DEFAULT '',
    probed BIGINT NOT NULL DEFAULT 0,
    available BIGINT,
    low_power BIGINT,
    detail TEXT,
    probed_at BIGINT
);

CREATE TABLE IF NOT EXISTS media_uploads (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    object_key TEXT NOT NULL,
    upload_id TEXT NOT NULL,
    part_size BIGINT NOT NULL,
    size BIGINT NOT NULL,
    name VARCHAR(255) NOT NULL,
    content_type VARCHAR(255) NOT NULL DEFAULT '',
    state VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    completed_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_media_uploads_project ON media_uploads(project_id, state, expires_at);
