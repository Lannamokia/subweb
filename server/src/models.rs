//! Portable domain types shared by the database, API and WebSocket layers.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// ASS V4+ style.
#[expect(
    clippy::struct_excessive_bools,
    reason = "the ASS style format has four independent boolean flags"
)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Style {
    /// Style name.
    pub name: String,
    /// Font family.
    pub fontname: String,
    /// Font size.
    pub fontsize: f64,
    /// Primary colour in `&HAABBGGRR` notation.
    pub primary_color: String,
    /// Secondary colour.
    pub secondary_color: String,
    /// Outline colour.
    pub outline_color: String,
    /// Back colour.
    pub back_color: String,
    /// Bold flag.
    pub bold: bool,
    /// Italic flag.
    pub italic: bool,
    /// Underline flag.
    pub underline: bool,
    /// Strikeout flag.
    pub strikeout: bool,
    /// Horizontal scale percentage.
    pub scale_x: f64,
    /// Vertical scale percentage.
    pub scale_y: f64,
    /// Letter spacing.
    pub spacing: f64,
    /// Rotation angle.
    pub angle: f64,
    /// Border style (1 outline, 3 opaque box).
    pub border_style: i64,
    /// Outline width.
    pub outline: f64,
    /// Shadow distance.
    pub shadow: f64,
    /// Numpad alignment 1-9.
    pub alignment: i64,
    /// Left margin.
    pub margin_l: i64,
    /// Right margin.
    pub margin_r: i64,
    /// Vertical margin.
    pub margin_v: i64,
    /// Character encoding.
    pub encoding: i64,
}

impl Style {
    /// Build a safe default style used when an import lacks styles.
    #[must_use]
    pub fn default_style(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            fontname: "Arial".to_owned(),
            fontsize: 48.0,
            primary_color: "&H00FFFFFF".to_owned(),
            secondary_color: "&H000019FF".to_owned(),
            outline_color: "&H00000000".to_owned(),
            back_color: "&H64000000".to_owned(),
            bold: false,
            italic: false,
            underline: false,
            strikeout: false,
            scale_x: 100.0,
            scale_y: 100.0,
            spacing: 0.0,
            angle: 0.0,
            border_style: 1,
            outline: 2.0,
            shadow: 2.0,
            alignment: 2,
            margin_l: 10,
            margin_r: 10,
            margin_v: 10,
            encoding: 1,
        }
    }
}

/// Subtitle event / line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleLine {
    /// Stable UUID.
    pub id: String,
    /// `Comment:` instead of `Dialogue:`.
    pub comment: bool,
    /// ASS layer.
    pub layer: i64,
    /// Start time in milliseconds.
    pub start_ms: i64,
    /// End time in milliseconds.
    pub end_ms: i64,
    /// Style name.
    pub style: String,
    /// ASS Actor / speaker name.
    pub actor: String,
    /// Left margin.
    pub margin_l: i64,
    /// Right margin.
    pub margin_r: i64,
    /// Vertical margin.
    pub margin_v: i64,
    /// Effect field.
    pub effect: String,
    /// Text including override tags.
    pub text: String,
    /// Row version for optimistic concurrency.
    pub version: i64,
    /// Display name of the last editor.
    pub updated_by: String,
    /// Update time in Unix milliseconds.
    pub updated_at: i64,
}

/// Patch accepted by `update-lines`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LinePatch {
    /// Comment flag.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<bool>,
    /// Layer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layer: Option<i64>,
    /// Start ms.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_ms: Option<i64>,
    /// End ms.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<i64>,
    /// Style.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    /// Actor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    /// Left margin.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub margin_l: Option<i64>,
    /// Right margin.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub margin_r: Option<i64>,
    /// Vertical margin.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub margin_v: Option<i64>,
    /// Effect.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect: Option<String>,
    /// Text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

impl LinePatch {
    /// Apply this patch to a line.
    pub fn apply(&self, line: &mut SubtitleLine) {
        if let Some(value) = self.comment {
            line.comment = value;
        }
        if let Some(value) = self.layer {
            line.layer = value;
        }
        if let Some(value) = self.start_ms {
            line.start_ms = value;
        }
        if let Some(value) = self.end_ms {
            line.end_ms = value;
        }
        if let Some(value) = &self.style {
            line.style.clone_from(value);
        }
        if let Some(value) = &self.actor {
            line.actor.clone_from(value);
        }
        if let Some(value) = self.margin_l {
            line.margin_l = value;
        }
        if let Some(value) = self.margin_r {
            line.margin_r = value;
        }
        if let Some(value) = self.margin_v {
            line.margin_v = value;
        }
        if let Some(value) = &self.effect {
            line.effect.clone_from(value);
        }
        if let Some(value) = &self.text {
            line.text.clone_from(value);
        }
    }

    /// Validate values that must not be negative.
    ///
    /// # Errors
    ///
    /// Returns an error when a time or margin is negative.
    pub fn validate(&self) -> Result<(), String> {
        for value in [
            self.layer,
            self.start_ms,
            self.end_ms,
            self.margin_l,
            self.margin_r,
            self.margin_v,
        ]
        .into_iter()
        .flatten()
        {
            if value < 0 {
                return Err("times, layer and margins must not be negative".to_owned());
            }
        }
        if matches!((self.start_ms, self.end_ms), (Some(start), Some(end)) if end <= start) {
            return Err("end time must be greater than start time".to_owned());
        }
        Ok(())
    }
}

/// Speaker metadata (colour is Web-only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Speaker {
    /// Stable UUID.
    pub id: String,
    /// Canonical name, also used as Actor text.
    pub name: String,
    /// Display colour.
    pub color: String,
    /// Display order.
    pub order: i64,
    /// Derived reference count.
    pub line_count: i64,
}

/// Speaker patch accepted by `update-speaker`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SpeakerPatch {
    /// New name.
    pub name: Option<String>,
    /// New colour.
    pub color: Option<String>,
    /// New order.
    pub order: Option<i64>,
    /// Ignored derived field accepted from the frontend.
    pub line_count: Option<i64>,
}

/// Project metadata returned in the editor snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMeta {
    /// Project UUID.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Chinese default style.
    pub chinese_style: String,
    /// Foreign default style.
    pub foreign_style: String,
    /// Script Info key/values.
    pub script_info: BTreeMap<String, String>,
    /// Raw unknown sections preserved verbatim.
    pub extra_sections: Vec<String>,
    /// Creator display name.
    pub created_by: String,
    /// Visible + steganographic watermark enabled.
    pub watermark_enabled: bool,
    /// Project audit enabled.
    pub audit_enabled: bool,
}

/// Full editor snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSnapshot {
    /// Project metadata.
    pub meta: ProjectMeta,
    /// Styles in original order.
    pub styles: Vec<Style>,
    /// Speakers.
    pub speakers: Vec<Speaker>,
    /// Lines in display order.
    pub lines: Vec<SubtitleLine>,
    /// Monotonic project revision.
    pub revision: i64,
    /// Media status.
    pub media: MediaStatus,
}

/// Media processing state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaState {
    /// No media uploaded.
    None,
    /// Waiting for a worker.
    Queued,
    /// Running ffprobe.
    Probing,
    /// Transcoding HLS.
    Transcoding,
    /// Computing spectrum.
    Spectrum,
    /// Ready for playback.
    Ready,
    /// Failed.
    Failed,
    /// Cancelled.
    Cancelled,
}

impl MediaState {
    /// Parse a stored state, defaulting to `queued`.
    #[must_use]
    pub fn from_db(value: &str) -> Self {
        match value {
            "none" => Self::None,
            "probing" => Self::Probing,
            "transcoding" => Self::Transcoding,
            "spectrum" => Self::Spectrum,
            "ready" => Self::Ready,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => Self::Queued,
        }
    }

    /// Stable database value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Queued => "queued",
            Self::Probing => "probing",
            Self::Transcoding => "transcoding",
            Self::Spectrum => "spectrum",
            Self::Ready => "ready",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Audio track summary.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrackInfo {
    /// Stream index.
    pub index: i64,
    /// Language tag.
    pub language: String,
    /// Codec name.
    pub codec: String,
    /// Channel count.
    pub channels: i64,
    /// Source sample rate; zero when an older stored track lacks this field.
    #[serde(default)]
    pub sample_rate: u32,
}

/// Media status shown by the editor.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaStatus {
    /// State.
    pub state: MediaState,
    /// Progress 0..1.
    pub progress: f64,
    /// Actual backend.
    pub backend: String,
    /// Duration in milliseconds.
    pub duration_ms: i64,
    /// Width.
    pub width: i64,
    /// Height.
    pub height: i64,
    /// Frames per second.
    pub fps: f64,
    /// Audio tracks.
    pub tracks: Vec<AudioTrackInfo>,
    /// Failure message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Media asset id, when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<String>,
    /// Selected transcoding profile name.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub profile_name: String,
    /// Requested QSV low-power policy.
    pub qsv_low_power: String,
    /// Whether low-power mode was actually used.
    pub qsv_low_power_used: bool,
    /// Actual rendition names written to HLS.
    pub renditions: Vec<String>,
    /// Storage backend used for this asset.
    pub storage_backend: String,
    /// Version tag for browser caching; changes when the asset is regenerated.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub cache_key: String,
}

impl Default for MediaStatus {
    fn default() -> Self {
        Self {
            state: MediaState::None,
            progress: 0.0,
            backend: "none".to_owned(),
            duration_ms: 0,
            width: 0,
            height: 0,
            fps: 0.0,
            tracks: Vec::new(),
            error: None,
            asset_id: None,
            profile_name: String::new(),
            qsv_low_power: "auto".to_owned(),
            qsv_low_power_used: false,
            renditions: Vec::new(),
            storage_backend: "local".to_owned(),
            cache_key: String::new(),
        }
    }
}

/// Mutation sent by the editor.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Mutation {
    /// Update one or more lines with version checks.
    UpdateLines {
        /// Updates.
        updates: Vec<LineUpdate>,
    },
    /// Insert lines after `afterId` (or at the beginning).
    InsertLines {
        /// Anchor line; `null` inserts at the start.
        after_id: Option<String>,
        /// New lines.
        lines: Vec<SubtitleLine>,
    },
    /// Delete lines by id.
    DeleteLines {
        /// Deleted lines.
        lines: Vec<SubtitleLine>,
    },
    /// Move lines one position.
    MoveLines {
        /// Line ids.
        ids: Vec<String>,
        /// -1 up, 1 down.
        direction: i64,
    },
    /// Add a speaker.
    AddSpeaker {
        /// Speaker.
        speaker: Speaker,
    },
    /// Update speaker metadata.
    UpdateSpeaker {
        /// Speaker id.
        id: String,
        /// Patch.
        patch: SpeakerPatch,
    },
    /// Rename a speaker and all references.
    RenameSpeaker {
        /// Speaker id.
        id: String,
        /// New name.
        name: String,
    },
    /// Merge speakers.
    MergeSpeakers {
        /// Source speaker ids.
        from_ids: Vec<String>,
        /// Target speaker id.
        into_id: String,
        /// Ignored undo metadata from the client.
        previous_actors: Option<Value>,
        /// Ignored undo metadata from the client.
        previous_speakers: Option<Value>,
    },
    /// Delete a speaker.
    DeleteSpeaker {
        /// Speaker id.
        id: String,
        /// `clear` clears actor references.
        mode: String,
    },
    /// Change default styles.
    SetDefaultStyles {
        /// Chinese style.
        chinese: Option<String>,
        /// Foreign style.
        foreign: Option<String>,
    },
    /// Replace all styles.
    ReplaceStyles {
        /// Styles.
        styles: Vec<Style>,
    },
}

/// One line update.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineUpdate {
    /// Line id.
    pub id: String,
    /// Expected current version.
    pub base_version: i64,
    /// Patch.
    pub patch: LinePatch,
}

/// Operation request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyRequest {
    /// Operation id used for idempotency.
    pub operation_id: String,
    /// Client id for diagnostics.
    #[serde(default)]
    pub client_id: Option<String>,
    /// Last revision observed by the client.
    #[serde(default)]
    pub base_revision: Option<i64>,
    /// Mutations.
    pub mutations: Vec<Mutation>,
    /// Client metadata.
    #[serde(default)]
    pub meta: Option<ApplyMeta>,
    /// Internal: enforce stricter current-state checks (single-step revert).
    #[serde(default, skip_serializing)]
    pub strict_versions: bool,
    /// Expected source line versions (used by derived operations such as vertical text).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub expected_versions: BTreeMap<String, i64>,
}

/// Client-provided operation metadata.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyMeta {
    /// User id (ignored; session wins).
    #[serde(default)]
    pub user_id: Option<String>,
    /// User name (ignored; session wins).
    #[serde(default)]
    pub user_name: Option<String>,
    /// Undo marker.
    #[serde(default)]
    pub is_undo: bool,
    /// Operation id (ignored; top-level wins).
    #[serde(default)]
    pub operation_id: Option<String>,
    /// Client-provided readable summary, persisted when non-empty.
    #[serde(default)]
    pub summary: Option<String>,
    /// Client-provided inverse mutations (accepted for compatibility; the
    /// server computes and stores the authoritative inverse).
    #[serde(default)]
    pub inverse_mutations: Option<Vec<Mutation>>,
}

/// Operation audit entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationEntry {
    /// Operation id.
    pub id: String,
    /// Project revision created by this operation.
    pub revision: i64,
    /// User id.
    pub user_id: String,
    /// User name.
    pub user_name: String,
    /// Mutation action summary.
    pub action: String,
    /// Entity type.
    pub entity_type: String,
    /// Entity id.
    pub entity_id: String,
    /// Human-readable summary.
    pub summary: String,
    /// Unix milliseconds.
    pub at: i64,
    /// Undo marker.
    pub is_undo: bool,
}

/// Conflict information returned by apply.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyConflict {
    /// Line id.
    pub line_id: String,
    /// Current server line.
    pub server_line: SubtitleLine,
    /// Attempted patch.
    pub attempted_patch: LinePatch,
}

/// Successful apply response.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplySuccess {
    /// Always true.
    pub ok: bool,
    /// New revision.
    pub revision: i64,
    /// Whether this was an idempotent replay.
    pub duplicate: bool,
}

/// Conflict apply response.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyConflictResponse {
    /// Always false.
    pub ok: bool,
    /// Always `conflict`.
    pub reason: &'static str,
    /// Conflicts.
    pub conflicts: Vec<ApplyConflict>,
}

/// Presence user.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceUser {
    /// User id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Avatar colour.
    pub color: String,
    /// Whether this is the requesting user.
    pub is_self: bool,
    /// Line currently being edited.
    pub editing_line_id: Option<String>,
    /// Last activity Unix milliseconds.
    pub last_active_at: i64,
}

/// Public user info.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInfo {
    /// User id.
    pub id: String,
    /// Login name.
    pub username: String,
    /// Display name.
    pub display_name: String,
    /// Global administrator.
    pub is_admin: bool,
    /// CSRF token for authenticated writes.
    pub csrf_token: String,
}

/// Login payload.
#[derive(Debug, Clone, Deserialize)]
pub struct LoginRequest {
    /// Username.
    pub username: String,
    /// Password.
    pub password: String,
}

/// Login response.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResponse {
    /// User.
    pub user: UserInfo,
}

/// Project list entry.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    /// Project id.
    pub id: String,
    /// Name.
    pub name: String,
    /// Role.
    pub role: String,
    /// Revision.
    pub revision: i64,
    /// Number of lines.
    pub line_count: i64,
    /// Last update Unix milliseconds.
    pub updated_at: i64,
    /// Cover version; zero means no cover.
    pub cover_version: i64,
}

/// Project member entry.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberEntry {
    /// User id.
    pub user_id: String,
    /// Username.
    pub username: String,
    /// Display name.
    pub display_name: String,
    /// Role.
    pub role: String,
}

/// Role name used by project membership.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Role {
    /// Read-only.
    Viewer,
    /// Can edit content.
    Editor,
    /// Can manage members and the project.
    Owner,
}

impl Role {
    /// Parse a role.
    ///
    /// # Errors
    ///
    /// Returns an error for unknown values.
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "viewer" => Ok(Self::Viewer),
            "editor" => Ok(Self::Editor),
            "owner" => Ok(Self::Owner),
            other => Err(format!("invalid role {other:?}")),
        }
    }

    /// Stable string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::Editor => "editor",
            Self::Owner => "owner",
        }
    }

    /// Whether this role can edit content.
    #[must_use]
    pub const fn can_edit(self) -> bool {
        matches!(self, Self::Editor | Self::Owner)
    }

    /// Whether this role can manage membership.
    #[must_use]
    pub const fn can_manage(self) -> bool {
        matches!(self, Self::Owner)
    }
}

/// Working document assembled by the ASS parser.
#[derive(Debug, Clone)]
pub struct ImportedDocument {
    /// Script Info key/values.
    pub script_info: BTreeMap<String, String>,
    /// Styles in source order.
    pub styles: Vec<Style>,
    /// Parsed lines.
    pub lines: Vec<SubtitleLine>,
    /// Actor names in first-seen order.
    pub actors: Vec<String>,
    /// Unknown sections preserved verbatim.
    pub extra_sections: Vec<String>,
    /// Raw original ASS text.
    pub raw: String,
    /// Attachments (fonts/graphics names and data).
    pub attachments: Vec<Attachment>,
    /// Non-fatal parse warnings.
    pub warnings: Vec<String>,
    /// Original `[Events]` Format line, when present.
    pub event_format: Vec<String>,
    /// Original `[V4+ Styles]` Format line, when present.
    pub style_format: Vec<String>,
    /// Detected source encoding label.
    pub encoding: String,
    /// Raw lines before the first section (for example generator comments).
    pub preamble: Vec<String>,
}

/// Embedded attachment preserved from the source ASS.
#[derive(Debug, Clone)]
pub struct Attachment {
    /// `font` or `graphic`.
    pub kind: String,
    /// Original filename.
    pub name: String,
    /// Encoded content (base64) or filename reference.
    pub data: String,
}

/// QSV low-power policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QsvLowPower {
    /// Try low power, fall back to normal QSV and record the result.
    Auto,
    /// Require low power; fail when unsupported.
    On,
    /// Disable low power.
    Off,
}

impl QsvLowPower {
    /// Parse a stored policy.
    ///
    /// # Errors
    ///
    /// Returns an error for unknown values.
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "auto" | "" => Ok(Self::Auto),
            "on" => Ok(Self::On),
            "off" => Ok(Self::Off),
            other => Err(format!("invalid QSV low power policy {other:?}")),
        }
    }

    /// Stable database/API value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::On => "on",
            Self::Off => "off",
        }
    }
}

/// One video rendition in a transcoding profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeRendition {
    /// Target height, never upscaled above the source.
    pub height: i64,
    /// Nominal video bitrate in kbps.
    pub video_kbps: i64,
    /// VBV maximum bitrate in kbps.
    pub maxrate_kbps: i64,
    /// VBV buffer size in kbps.
    pub bufsize_kbps: i64,
}

/// Persisted transcoding profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeProfile {
    /// Stable id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Description.
    pub description: String,
    /// Whether users can select it.
    pub enabled: bool,
    /// Display order.
    pub sort_order: i64,
    /// Video renditions.
    pub renditions: Vec<TranscodeRendition>,
    /// AAC audio bitrate in kbps.
    pub audio_kbps: i64,
    /// Audience count used for the upload estimate.
    pub audience_max: i64,
    /// QSV low-power policy.
    pub qsv_low_power: QsvLowPower,
    /// Seeded built-in profile.
    pub is_builtin: bool,
    /// Creation time.
    pub created_at: i64,
    /// Update time.
    pub updated_at: i64,
}

/// Bandwidth estimate attached to a profile.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BandwidthEstimate {
    /// Highest nominal video bitrate.
    pub highest_video_kbps: i64,
    /// Audio bitrate.
    pub audio_kbps: i64,
    /// Highest single-viewer nominal kbps (video + audio).
    pub single_nominal_kbps: i64,
    /// Highest single-viewer Mbps including 5% protocol overhead.
    pub single_overhead_mbps: f64,
    /// Audience count used for the total.
    pub audience_max: i64,
    /// Estimated aggregate upload Mbps including audio and 5% overhead.
    pub estimated_total_mbps: f64,
    /// Non-fatal policy warnings.
    pub warnings: Vec<String>,
}

/// Profile plus computed estimate returned by the API.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeProfileView {
    /// Profile fields.
    #[serde(flatten)]
    pub profile: TranscodeProfile,
    /// Computed bandwidth estimate.
    pub bandwidth: BandwidthEstimate,
}

impl TranscodeProfile {
    /// Compute the upload estimate. ABR clients download one video rendition
    /// plus the audio track at a time, so the largest rendition is used.
    #[must_use]
    #[expect(
        clippy::cast_precision_loss,
        reason = "bitrate estimates are displayed as Mbps with limited precision"
    )]
    pub fn bandwidth(&self) -> BandwidthEstimate {
        let highest = self
            .renditions
            .iter()
            .map(|rendition| rendition.video_kbps)
            .max()
            .unwrap_or(0);
        let single = highest + self.audio_kbps;
        let single_overhead = (single as f64 * 1.05) / 1000.0;
        let total = single_overhead * (self.audience_max.max(1) as f64);
        let mut warnings = Vec::new();
        if total > 40.0 {
            warnings.push(format!(
                "估算总上传 {total:.2} Mbps 超过 40 Mbps 目标（含 5% 协议开销，不含其他网络业务）"
            ));
        }
        if self.renditions.is_empty() {
            warnings.push("没有视频档位".to_owned());
        }
        BandwidthEstimate {
            highest_video_kbps: highest,
            audio_kbps: self.audio_kbps,
            single_nominal_kbps: single,
            single_overhead_mbps: single_overhead,
            audience_max: self.audience_max,
            estimated_total_mbps: total,
            warnings,
        }
    }
}

#[cfg(test)]
mod line_patch_serialization_tests {
    use super::LinePatch;
    use serde_json::json;

    #[test]
    fn serializes_present_false_zero_and_empty_values() {
        let patch = LinePatch {
            comment: Some(false),
            layer: Some(0),
            text: Some(String::new()),
            ..LinePatch::default()
        };
        assert_eq!(
            serde_json::to_value(&patch).expect("serialize patch"),
            json!({ "comment": false, "layer": 0, "text": "" })
        );
    }

    #[test]
    fn omits_none_fields() {
        assert_eq!(
            serde_json::to_value(LinePatch::default()).expect("serialize patch"),
            json!({})
        );
    }
}
