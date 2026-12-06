CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    username VARCHAR(100) NOT NULL UNIQUE,
    display_name VARCHAR(200) NOT NULL,
    password_hash TEXT NOT NULL,
    is_admin BIGINT NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    created_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
    token_hash VARCHAR(64) PRIMARY KEY NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    csrf_token VARCHAR(64) NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    last_seen_at BIGINT NOT NULL,
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    INDEX idx_sessions_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS projects (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    name VARCHAR(300) NOT NULL,
    created_by VARCHAR(64) NOT NULL,
    chinese_style VARCHAR(200) NOT NULL,
    foreign_style VARCHAR(200) NOT NULL,
    revision BIGINT NOT NULL DEFAULT 0,
    script_info LONGTEXT NOT NULL,
    extra_sections LONGTEXT NOT NULL,
    preamble LONGTEXT NOT NULL,
    original_ass LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    CONSTRAINT fk_projects_user FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS project_members (
    project_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    role VARCHAR(20) NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (project_id, user_id),
    CONSTRAINT fk_members_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_members_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    INDEX idx_members_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS styles (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    name VARCHAR(200) NOT NULL,
    order_index BIGINT NOT NULL,
    data LONGTEXT NOT NULL,
    CONSTRAINT fk_styles_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    INDEX idx_styles_project (project_id, order_index)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS speakers (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    name VARCHAR(200) NOT NULL,
    color VARCHAR(32) NOT NULL,
    order_index BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    CONSTRAINT fk_speakers_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    UNIQUE KEY uq_speakers_project_name (project_id, name),
    INDEX idx_speakers_project (project_id, order_index)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS subtitle_lines (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    position BIGINT NOT NULL,
    comment BIGINT NOT NULL DEFAULT 0,
    layer BIGINT NOT NULL DEFAULT 0,
    start_ms BIGINT NOT NULL,
    end_ms BIGINT NOT NULL,
    style VARCHAR(200) NOT NULL,
    actor VARCHAR(200) NOT NULL DEFAULT '',
    margin_l BIGINT NOT NULL DEFAULT 0,
    margin_r BIGINT NOT NULL DEFAULT 0,
    margin_v BIGINT NOT NULL DEFAULT 0,
    effect VARCHAR(500) NOT NULL DEFAULT '',
    text LONGTEXT NOT NULL,
    extradata TEXT NOT NULL,
    version BIGINT NOT NULL DEFAULT 1,
    updated_by VARCHAR(200) NOT NULL DEFAULT '',
    updated_at BIGINT NOT NULL,
    CONSTRAINT fk_lines_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    INDEX idx_lines_project (project_id, position)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS operations (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    client_id VARCHAR(64) NOT NULL DEFAULT '',
    user_id VARCHAR(64) NOT NULL,
    user_name VARCHAR(200) NOT NULL,
    action VARCHAR(200) NOT NULL,
    entity_type VARCHAR(40) NOT NULL,
    entity_id VARCHAR(64) NOT NULL,
    summary TEXT NOT NULL,
    forward LONGTEXT NOT NULL,
    inverse LONGTEXT NOT NULL,
    is_undo BIGINT NOT NULL DEFAULT 0,
    at BIGINT NOT NULL,
    CONSTRAINT fk_operations_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    INDEX idx_operations_project (project_id, revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS project_snapshots (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    data LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    CONSTRAINT fk_snapshots_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    INDEX idx_snapshots_project (project_id, revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS media_assets (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    kind VARCHAR(40) NOT NULL,
    original_name TEXT NOT NULL,
    path TEXT NOT NULL,
    duration_ms BIGINT NOT NULL DEFAULT 0,
    width BIGINT NOT NULL DEFAULT 0,
    height BIGINT NOT NULL DEFAULT 0,
    fps DOUBLE NOT NULL DEFAULT 0,
    tracks JSON NOT NULL,
    state VARCHAR(20) NOT NULL DEFAULT 'queued',
    progress DOUBLE PRECISION NOT NULL DEFAULT 0,
    backend VARCHAR(20) NOT NULL DEFAULT 'none',
    error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    CONSTRAINT fk_media_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    INDEX idx_media_project (project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS processing_jobs (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    asset_id VARCHAR(64) NOT NULL,
    kind VARCHAR(40) NOT NULL,
    state VARCHAR(20) NOT NULL DEFAULT 'queued',
    progress DOUBLE NOT NULL DEFAULT 0,
    attempts BIGINT NOT NULL DEFAULT 0,
    max_attempts BIGINT NOT NULL DEFAULT 3,
    lease_owner VARCHAR(100),
    lease_expires_at BIGINT,
    idempotency_key VARCHAR(160) NOT NULL,
    error TEXT,
    log_summary TEXT,
    cancel_requested BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    CONSTRAINT fk_jobs_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_jobs_asset FOREIGN KEY (asset_id) REFERENCES media_assets(id) ON DELETE CASCADE,
    UNIQUE KEY uq_jobs_idempotency (project_id, idempotency_key),
    INDEX idx_jobs_state (state, lease_expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS import_drafts (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    name VARCHAR(300) NOT NULL,
    ass_text LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    CONSTRAINT fk_drafts_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS attachments (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    kind VARCHAR(40) NOT NULL,
    name TEXT NOT NULL,
    data LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    CONSTRAINT fk_attachments_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
