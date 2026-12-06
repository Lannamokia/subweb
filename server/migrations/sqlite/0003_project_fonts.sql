CREATE TABLE IF NOT EXISTS project_fonts (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    original_name TEXT NOT NULL,
    storage_name TEXT NOT NULL,
    family TEXT,
    subfamily TEXT,
    format TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    uploaded_by TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_project_fonts_project ON project_fonts(project_id, created_at);
