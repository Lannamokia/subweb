CREATE TABLE IF NOT EXISTS project_fonts (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    original_name VARCHAR(255) NOT NULL,
    storage_name VARCHAR(128) NOT NULL,
    family VARCHAR(255) NULL,
    subfamily VARCHAR(255) NULL,
    format VARCHAR(10) NOT NULL,
    size BIGINT NOT NULL,
    sha256 VARCHAR(64) NOT NULL,
    uploaded_by VARCHAR(64) NOT NULL,
    created_at BIGINT NOT NULL,
    CONSTRAINT fk_project_fonts_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    CONSTRAINT fk_project_fonts_user FOREIGN KEY (uploaded_by) REFERENCES users(id),
    UNIQUE KEY uq_project_fonts_hash (project_id, sha256),
    INDEX idx_project_fonts_project (project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
