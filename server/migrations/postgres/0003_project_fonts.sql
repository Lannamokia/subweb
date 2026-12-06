CREATE TABLE IF NOT EXISTS project_fonts (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    original_name VARCHAR(255) NOT NULL,
    storage_name VARCHAR(128) NOT NULL,
    family VARCHAR(255),
    subfamily VARCHAR(255),
    format VARCHAR(10) NOT NULL,
    size BIGINT NOT NULL,
    sha256 VARCHAR(64) NOT NULL,
    uploaded_by VARCHAR(64) NOT NULL REFERENCES users(id),
    created_at BIGINT NOT NULL,
    UNIQUE (project_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_project_fonts_project ON project_fonts(project_id, created_at);
