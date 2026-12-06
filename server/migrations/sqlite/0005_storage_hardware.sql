ALTER TABLE projects ADD COLUMN storage_backend TEXT NOT NULL DEFAULT 'local';
ALTER TABLE media_assets ADD COLUMN storage_backend TEXT NOT NULL DEFAULT 'local';
ALTER TABLE media_assets ADD COLUMN object_key TEXT NOT NULL DEFAULT '';
ALTER TABLE media_assets ADD COLUMN transcoder_backend TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS app_settings (
    setting_key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS hardware_probes (
    backend TEXT PRIMARY KEY NOT NULL,
    encoder TEXT NOT NULL DEFAULT '',
    probed INTEGER NOT NULL DEFAULT 0,
    available INTEGER,
    low_power INTEGER,
    detail TEXT,
    probed_at INTEGER
);

CREATE TABLE IF NOT EXISTS media_uploads (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    object_key TEXT NOT NULL,
    upload_id TEXT NOT NULL,
    part_size INTEGER NOT NULL,
    size INTEGER NOT NULL,
    name TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_media_uploads_project ON media_uploads(project_id, state, expires_at);
