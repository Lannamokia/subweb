CREATE TABLE IF NOT EXISTS project_active_media (
    project_id VARCHAR(64) PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    asset_id VARCHAR(64) NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
    updated_at BIGINT NOT NULL
);

INSERT INTO project_active_media (project_id, asset_id, updated_at)
SELECT m.project_id, m.id, m.created_at
FROM media_assets m
WHERE m.id = (
    SELECT m2.id FROM media_assets m2
    WHERE m2.project_id = m.project_id
    ORDER BY m2.created_at DESC, m2.id DESC
    LIMIT 1
);
