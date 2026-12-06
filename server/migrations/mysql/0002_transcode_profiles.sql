CREATE TABLE IF NOT EXISTS transcode_profiles (
    id VARCHAR(64) PRIMARY KEY NOT NULL,
    name VARCHAR(120) NOT NULL UNIQUE,
    description LONGTEXT NOT NULL,
    enabled BIGINT NOT NULL DEFAULT 1,
    sort_order BIGINT NOT NULL DEFAULT 0,
    renditions LONGTEXT NOT NULL,
    audio_kbps BIGINT NOT NULL DEFAULT 128,
    audience_max BIGINT NOT NULL DEFAULT 20,
    qsv_low_power VARCHAR(10) NOT NULL DEFAULT 'auto',
    is_builtin BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE media_assets ADD COLUMN transcode_profile_id VARCHAR(64);
ALTER TABLE media_assets ADD COLUMN profile_name VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE media_assets ADD COLUMN profile_json LONGTEXT NULL;
ALTER TABLE media_assets ADD COLUMN qsv_low_power VARCHAR(10) NOT NULL DEFAULT 'auto';
ALTER TABLE media_assets ADD COLUMN qsv_low_power_used BIGINT NOT NULL DEFAULT 0;
ALTER TABLE media_assets ADD COLUMN renditions LONGTEXT NULL;

INSERT IGNORE INTO transcode_profiles
    (id, name, description, enabled, sort_order, renditions, audio_kbps, audience_max, qsv_low_power, is_builtin, created_at, updated_at)
VALUES
    ('preset-cn-1-4', '1–4 人高清',
     '1080p 8000k / 720p 4000k / 540p 2000k / 360p 800k，适合 1–4 位并发观众。',
     1, 10,
     '[{"height":1080,"videoKbps":8000,"maxrateKbps":8800,"bufsizeKbps":16000},{"height":720,"videoKbps":4000,"maxrateKbps":4400,"bufsizeKbps":8000},{"height":540,"videoKbps":2000,"maxrateKbps":2200,"bufsizeKbps":4000},{"height":360,"videoKbps":800,"maxrateKbps":880,"bufsizeKbps":1600}]',
     128, 4, 'auto', 1, 0, 0),
    ('preset-cn-5-8', '5–8 人均衡',
     '720p 4000k / 540p 2000k / 360p 800k，适合 5–8 位并发观众。',
     1, 20,
     '[{"height":720,"videoKbps":4000,"maxrateKbps":4400,"bufsizeKbps":8000},{"height":540,"videoKbps":2000,"maxrateKbps":2200,"bufsizeKbps":4000},{"height":360,"videoKbps":800,"maxrateKbps":880,"bufsizeKbps":1600}]',
     128, 8, 'auto', 1, 0, 0),
    ('preset-cn-9-12', '9–12 人省流',
     '540p 2500k / 360p 1000k / 240p 500k，适合 9–12 位并发观众。',
     1, 30,
     '[{"height":540,"videoKbps":2500,"maxrateKbps":2750,"bufsizeKbps":5000},{"height":360,"videoKbps":1000,"maxrateKbps":1100,"bufsizeKbps":2000},{"height":240,"videoKbps":500,"maxrateKbps":550,"bufsizeKbps":1000}]',
     128, 12, 'auto', 1, 0, 0),
    ('preset-cn-13-20', '13–20 人多人',
     '540p 1500k / 360p 800k / 240p 400k，适合 13–20 位并发观众。',
     1, 40,
     '[{"height":540,"videoKbps":1500,"maxrateKbps":1650,"bufsizeKbps":3000},{"height":360,"videoKbps":800,"maxrateKbps":880,"bufsizeKbps":1600},{"height":240,"videoKbps":400,"maxrateKbps":440,"bufsizeKbps":800}]',
     96, 20, 'auto', 1, 0, 0);

UPDATE media_assets SET profile_json = '{}' WHERE profile_json IS NULL;
UPDATE media_assets SET renditions = '[]' WHERE renditions IS NULL;
