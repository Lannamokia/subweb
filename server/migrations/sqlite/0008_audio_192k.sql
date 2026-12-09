-- Raise AAC bitrate for built-in presets only; administrator-created profiles
-- keep their explicitly configured bitrate.
UPDATE transcode_profiles
SET audio_kbps = 192
WHERE is_builtin = 1 AND id LIKE 'preset-cn-%';
