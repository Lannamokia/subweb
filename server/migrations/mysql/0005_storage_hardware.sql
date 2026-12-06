ALTER TABLE projects ADD COLUMN storage_backend VARCHAR(16) NOT NULL DEFAULT 'local';
ALTER TABLE media_assets ADD COLUMN storage_backend VARCHAR(16) NOT NULL DEFAULT 'local';
ALTER TABLE media_assets ADD COLUMN object_key LONGTEXT NOT NULL;
ALTER TABLE media_assets ADD COLUMN transcoder_backend VARCHAR(16) NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS app_settings (
    setting_key VARCHAR(128) PRIMARY KEY NOT NULL,
    value LONGTEXT NOT NULL,
    updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS hardware_probes (
    backend VARCHAR(16) PRIMARY KEY NOT NULL,
    encoder VARCHAR(64) NOT NULL DEFAULT '',
    probed BIGINT NOT NULL DEFAULT 0,
    available BIGINT NULL,
    low_power BIGINT NULL,
    detail LONGTEXT NULL,
    probed_at BIGINT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS media_uploads (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    object_key LONGTEXT NOT NULL,
    upload_id LONGTEXT NOT NULL,
    part_size BIGINT NOT NULL,
    size BIGINT NOT NULL,
    name VARCHAR(255) NOT NULL,
    content_type VARCHAR(255) NOT NULL DEFAULT '',
    state VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    completed_at BIGINT NULL,
    CONSTRAINT fk_media_uploads_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_media_uploads_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    INDEX idx_media_uploads_project (project_id, state, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
