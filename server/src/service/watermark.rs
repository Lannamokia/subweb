//! Project watermark token issuance and pixel-domain screenshot decoding.

use std::collections::HashMap;

use image::{DynamicImage, RgbImage};
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::Row;

use crate::auth::{CurrentUser, now_ms, token_hash};
use crate::error::AppError;
use crate::state::AppState;

/// Spatial cell size in screenshot device pixels.
pub const CELL: u32 = 16;
/// Number of codeword bits in the repeated sequence.
pub const CODE_BITS: usize = 144;
const CODE_BYTES: usize = 16;
const CODE_WORDS: usize = CODE_BITS.div_ceil(64);

/// Issued watermark token returned to the browser.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedWatermarkToken {
    /// Random opaque token (not logged).
    pub token: String,
    /// Deterministic visible/pattern seed derived from the token.
    pub pattern_seed: String,
    /// 128-bit codeword (32 hex chars) actually painted into pixels.
    pub code: String,
    /// Project id.
    pub project_id: String,
    /// Project name.
    pub project_name: String,
    /// User id.
    pub user_id: String,
    /// Display name.
    pub user_name: String,
    /// Short user id for the visible watermark.
    pub user_short: String,
    /// Session hash prefix for the visible watermark.
    pub session_short: String,
    /// Issued Unix ms.
    pub issued_at: i64,
    /// Expiry Unix ms.
    pub expires_at: i64,
    /// Viewport CSS width.
    pub viewport_width: i64,
    /// Viewport CSS height.
    pub viewport_height: i64,
    /// Device pixel ratio.
    pub dpr: f64,
}

/// One decoded screenshot result.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedWatermark {
    /// Whether a stored token matched the observed codeword bits within the
    /// partial-observation Hamming and correlation thresholds.
    pub success: bool,
    /// 0..1 heuristic confidence.
    pub confidence: f64,
    /// Correlation score for diagnostics.
    pub correlation: f64,
    /// Project id.
    pub project_id: String,
    /// Matched user id.
    pub user_id: Option<String>,
    /// Matched display name.
    pub user_name: Option<String>,
    /// Session hash prefix.
    pub session_short: Option<String>,
    /// Token issue time.
    pub issued_at: Option<i64>,
    /// Token expiry.
    pub expires_at: Option<i64>,
    /// Whether the token has expired.
    pub expired: bool,
    /// Screenshot SHA-256.
    pub image_sha256: String,
    /// Diagnostics for failed/low-confidence cases.
    pub diagnostics: Vec<String>,
}

struct TokenRow {
    mask: Mask,
    user_id: String,
    user_name: String,
    session_hash: String,
    issued_at: i64,
    expires_at: i64,
    viewport_width: i64,
    viewport_height: i64,
    dpr: f64,
}

impl TokenRow {
    fn device_width(&self) -> u32 {
        device_pixels(self.viewport_width, self.dpr)
    }

    fn device_height(&self) -> u32 {
        device_pixels(self.viewport_height, self.dpr)
    }
}

fn random_token() -> String {
    use argon2::password_hash::rand_core::{OsRng, RngCore};
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let mut bytes = [0_u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Issue a project watermark token.
///
/// # Errors
///
/// Returns conflict when watermarking is disabled and invalid for bad viewport.
pub async fn issue_token(
    state: &AppState,
    user: &CurrentUser,
    project_id: &str,
    viewport_width: i64,
    viewport_height: i64,
    dpr: f64,
) -> Result<IssuedWatermarkToken, AppError> {
    if !(320..=10000).contains(&viewport_width) || !(200..=10000).contains(&viewport_height) {
        return Err(AppError::Invalid(
            "viewport size is out of range".to_owned(),
        ));
    }
    if !dpr.is_finite() || !(0.5..=4.0).contains(&dpr) {
        return Err(AppError::Invalid(
            "dpr must be between 0.5 and 4".to_owned(),
        ));
    }
    #[expect(
        clippy::cast_precision_loss,
        reason = "viewport dimensions are validated to at most 10000 CSS pixels"
    )]
    let device_pixels = (viewport_width as f64 * dpr) * (viewport_height as f64 * dpr);
    #[expect(
        clippy::cast_precision_loss,
        reason = "the configured pixel limit is far below f64 integer precision limits"
    )]
    let pixel_limit = state.config.max_screenshot_pixels as f64;
    if device_pixels > pixel_limit {
        return Err(AppError::Invalid(
            "viewport device pixels exceed MAX_SCREENSHOT_PIXELS".to_owned(),
        ));
    }
    let row = crate::db_query!("SELECT name, watermark_enabled FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(&state.db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("project".to_owned()))?;
    if row.try_get::<i64, _>("watermark_enabled")? == 0 {
        return Err(AppError::Conflict(
            "project watermark is disabled".to_owned(),
        ));
    }
    let project_name = crate::service::text_field(&row, "name")?;
    let token = random_token();
    let pattern_seed = hex::encode(Sha256::digest(token.as_bytes()));
    let code_hex = pattern_seed[..32].to_owned();
    let hash = token_hash(&state.config.secret_key, &token);
    let now = now_ms();
    let expires_at = now + state.config.watermark_token_ttl_secs * 1000;
    crate::db_query!(
        "DELETE FROM watermark_tokens WHERE expires_at < ? OR (project_id = ? AND user_id = ? AND issued_at < ?)",
    )
    .bind(now)
    .bind(project_id)
    .bind(&user.id)
    .bind(now - 7 * 24 * 3600 * 1000)
    .execute(&state.db.pool)
    .await?;
    crate::db_query!(
        "INSERT INTO watermark_tokens (token_hash, pattern_seed, code_hex, project_id, user_id, \
         session_hash, issued_at, expires_at, viewport_width, viewport_height, dpr, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&hash)
    .bind(&pattern_seed)
    .bind(&code_hex)
    .bind(project_id)
    .bind(&user.id)
    .bind(&user.session_hash)
    .bind(now)
    .bind(expires_at)
    .bind(viewport_width)
    .bind(viewport_height)
    .bind(dpr)
    .bind(now)
    .execute(&state.db.pool)
    .await?;
    Ok(IssuedWatermarkToken {
        token,
        pattern_seed,
        code: code_hex,
        project_id: project_id.to_owned(),
        project_name,
        user_id: user.id.clone(),
        user_name: user.display_name.clone(),
        user_short: user.id.chars().take(8).collect(),
        session_short: user.session_hash.chars().take(12).collect(),
        issued_at: now,
        expires_at,
        viewport_width,
        viewport_height,
        dpr,
    })
}

fn crc16(bytes: &[u8]) -> u16 {
    let mut crc = 0xFFFF_u16;
    for byte in bytes {
        crc ^= u16::from(*byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

fn resize_to(image: &DynamicImage, width: u32, height: u32) -> RgbImage {
    let rgb = image.to_rgb8();
    if rgb.width() == width && rgb.height() == height {
        rgb
    } else {
        image::imageops::resize(&rgb, width, height, image::imageops::FilterType::Triangle)
    }
}

fn device_pixels(css: i64, dpr: f64) -> u32 {
    #[expect(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "validated viewport width/height and dpr produce small positive pixel sizes"
    )]
    let value = (css as f64 * dpr).round() as u32;
    value.max(1)
}

fn code_bits(code_hex: &str) -> [bool; CODE_BITS] {
    let mut bytes = [0_u8; CODE_BYTES];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = code_hex
            .get(index * 2..index * 2 + 2)
            .and_then(|part| u8::from_str_radix(part, 16).ok())
            .unwrap_or(0);
    }
    let crc = crc16(&bytes);
    let mut bits = [false; CODE_BITS];
    for index in 0..CODE_BITS {
        let byte = if index < 128 {
            bytes[index / 8]
        } else {
            let crc_index = index - 128;
            if crc_index < 8 {
                u8::try_from(crc >> 8).unwrap_or(0)
            } else {
                u8::try_from(crc & 0xff).unwrap_or(0)
            }
        };
        bits[index] = ((byte >> (7 - (index % 8))) & 1) == 1;
    }
    bits
}

fn mask_from_bits(bits: &[bool; CODE_BITS]) -> Mask {
    let mut mask = Mask::default();
    for (index, bit) in bits.iter().enumerate() {
        if *bit {
            mask.set(index);
        }
    }
    mask
}

/// A 144-bit set packed into three `u64` words. Bit `n` lives in word
/// `n / 64`, least-significant bit first. Hamming distances over partial
/// observations are a handful of XOR/popcount operations.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Mask([u64; CODE_WORDS]);

impl Mask {
    fn set(&mut self, index: usize) {
        self.0[index / 64] |= 1_u64 << (index % 64);
    }

    fn get(self, index: usize) -> bool {
        (self.0[index / 64] >> (index % 64)) & 1 == 1
    }

    fn count_ones(self) -> usize {
        self.0.iter().map(|word| word.count_ones() as usize).sum()
    }

    fn mismatches(self, other: Self, keep: Self) -> usize {
        let mut total = 0_usize;
        for word in 0..CODE_WORDS {
            total += ((self.0[word] ^ other.0[word]) & keep.0[word]).count_ones() as usize;
        }
        total
    }
}

/// How the 144 bits are laid across the viewport.
///
/// * `Raster` is the original layout: `(row * stride + column) % 144`, where
///   `stride` is the full-window cell count. A crop keeps this stride, only the
///   starting phase changes.
/// * `Supercell` repeats a 12×12 cell block, so every 192×192 device-pixel
///   region carries all 144 bits and smaller regions carry a contiguous
///   sub-block.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Layout {
    Raster,
    Supercell,
}

impl Layout {
    fn label(self) -> &'static str {
        match self {
            Self::Raster => "raster",
            Self::Supercell => "supercell",
        }
    }
}

/// One 144-entry observation profile in codeword order.
struct Profile {
    values: [f32; CODE_BITS],
    bits: Mask,
    observed: Mask,
}

/// Prefix sums of red-minus-blue, so a 16×16 cell mean is an O(1) rectangle
/// query for every pixel offset.
struct Integral {
    stride: usize,
    data: Vec<i64>,
}

impl Integral {
    fn new(rgb: &RgbImage) -> Self {
        let width = rgb.width();
        let height = rgb.height();
        let stride = usize::try_from(width).unwrap_or(0) + 1;
        let mut data = vec![0_i64; stride * (usize::try_from(height).unwrap_or(0) + 1)];
        for y in 0..height {
            let mut row = 0_i64;
            for x in 0..width {
                let pixel = rgb.get_pixel(x, y);
                row += i64::from(pixel[0]) - i64::from(pixel[2]);
                let index = (usize::try_from(y).unwrap_or(0) + 1) * stride
                    + usize::try_from(x).unwrap_or(0)
                    + 1;
                data[index] = data[index - stride] + row;
            }
        }
        Self { stride, data }
    }

    fn rect(&self, x0: u32, y0: u32, x1: u32, y1: u32) -> i64 {
        let x0 = usize::try_from(x0).unwrap_or(0);
        let y0 = usize::try_from(y0).unwrap_or(0);
        let x1 = usize::try_from(x1).unwrap_or(0);
        let y1 = usize::try_from(y1).unwrap_or(0);
        self.data[y1 * self.stride + x1]
            - self.data[y0 * self.stride + x1]
            - self.data[y1 * self.stride + x0]
            + self.data[y0 * self.stride + x0]
    }
}

/// Per-cell scores are clamped before voting so residual UI edges cannot dominate
/// the low-amplitude watermark signal (expected ±4 red-minus-blue levels).
const SCORE_CLAMP: f32 = 8.0;

/// Maximum number of bit differences tolerated for a complete 144-bit match.
/// With ≤200 tokens and 2^144 possible codewords this leaves an astronomically
/// small false-positive chance while absorbing JPEG/scaling noise.
const MAX_BIT_ERRORS: usize = 12;

/// Minimum number of distinct codeword bits that must be observed before a
/// partial match is considered. A four-row supercell strip nominally carries
/// 48 bits; accepting 44 absorbs up to four cells whose 5×5 neighbourhood is
/// locally flat. Below this the chance of a random token collision in a
/// 200-token project becomes too high to call the result evidence, so smaller
/// fragments intentionally fail instead of guessing.
const MIN_OBSERVED_BITS: usize = 44;

/// A cell only votes when its local red-minus-blue residual reaches this level.
/// It suppresses flat/solid regions and JPEG ringing without discarding the
/// roughly ±2-level watermark signal.
const MIN_CELL_SIGNAL: f32 = 0.25;

const MIN_CORRELATION: f32 = 0.20;

/// Two different tokens whose confidences are closer than this are treated as
/// an ambiguous result rather than naming one of them.
const AMBIGUITY_MARGIN: f64 = 0.04;

const SUPERCELL_SIDE: usize = 12;

fn cell_scores(rgb: &RgbImage, integral: &Integral, ox: u32, oy: u32) -> (Vec<f32>, u32, u32) {
    let cols = rgb.width().saturating_sub(ox) / CELL;
    let rows = rgb.height().saturating_sub(oy) / CELL;
    if cols == 0 || rows == 0 {
        return (Vec::new(), 0, 0);
    }
    let cols_usize = usize::try_from(cols).unwrap_or(0);
    let rows_usize = usize::try_from(rows).unwrap_or(0);
    let mut means = vec![0.0_f32; cols_usize * rows_usize];
    for cy in 0..rows {
        for cx in 0..cols {
            let x0 = ox + cx * CELL;
            let y0 = oy + cy * CELL;
            let sum = integral.rect(x0, y0, x0 + CELL, y0 + CELL);
            #[expect(
                clippy::cast_precision_loss,
                reason = "a 16×16 red-minus-blue sum is bounded by 65_280"
            )]
            let mean = sum as f32 / f32::from(u16::try_from(CELL * CELL).unwrap_or(u16::MAX));
            means[usize::try_from(cy * cols + cx).unwrap_or(0)] = mean;
        }
    }
    let mut scores = vec![0.0_f32; means.len()];
    for cy in 0..rows_usize {
        for cx in 0..cols_usize {
            let mut neighbour = 0.0_f32;
            let mut count = 0_u32;
            // A 5×5 baseline rather than 3×3: the 16×16 cells carry a random
            // ±2-level code, so a cell whose immediate 3×3 neighbourhood happens
            // to be uniform still has contrast against cells two positions away.
            // This keeps single bits from dropping out of narrow crop strips.
            for dy in -2_i32..=2 {
                for dx in -2_i32..=2 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = i32::try_from(cx).unwrap_or(i32::MAX) + dx;
                    let ny = i32::try_from(cy).unwrap_or(i32::MAX) + dy;
                    if nx >= 0
                        && ny >= 0
                        && nx < i32::try_from(cols).unwrap_or(i32::MAX)
                        && ny < i32::try_from(rows).unwrap_or(i32::MAX)
                    {
                        let nx = usize::try_from(nx).unwrap_or(0);
                        let ny = usize::try_from(ny).unwrap_or(0);
                        neighbour += means[ny * cols_usize + nx];
                        count += 1;
                    }
                }
            }
            if count > 0 {
                #[expect(
                    clippy::cast_precision_loss,
                    reason = "neighbour counts are at most twenty-four"
                )]
                let count = count as f32;
                scores[cy * cols_usize + cx] = means[cy * cols_usize + cx] - neighbour / count;
            }
        }
    }
    (scores, cols, rows)
}

#[expect(
    clippy::cast_precision_loss,
    reason = "cell counts and residual sums are far below f32's exact integer range for valid screenshots"
)]
fn build_profile(scores: &[f32], cols: u32, rows: u32, layout: Layout, stride: u32) -> Profile {
    let mut sums = [0.0_f32; CODE_BITS];
    let mut counts = [0_u32; CODE_BITS];
    let cols_usize = usize::try_from(cols).unwrap_or(0);
    let rows_usize = usize::try_from(rows).unwrap_or(0);
    let stride_usize = usize::try_from(stride).unwrap_or(0);
    for cy in 0..rows_usize {
        for cx in 0..cols_usize {
            let index = match layout {
                Layout::Raster => (cy * stride_usize + cx) % CODE_BITS,
                Layout::Supercell => (cy % SUPERCELL_SIDE) * SUPERCELL_SIDE + (cx % SUPERCELL_SIDE),
            };
            let score = scores[cy * cols_usize + cx].clamp(-SCORE_CLAMP, SCORE_CLAMP);
            sums[index] += score;
            counts[index] += 1;
        }
    }
    let mut values = [0.0_f32; CODE_BITS];
    let mut bits = Mask::default();
    let mut observed = Mask::default();
    for index in 0..CODE_BITS {
        if counts[index] == 0 {
            continue;
        }
        let mean = sums[index] / counts[index] as f32;
        if mean.abs() >= MIN_CELL_SIGNAL {
            observed.set(index);
            values[index] = mean.clamp(-SCORE_CLAMP, SCORE_CLAMP);
            if mean > 0.0 {
                bits.set(index);
            }
        }
    }
    Profile {
        values,
        bits,
        observed,
    }
}

/// Map a codeword bit to the profile entry it came from for a candidate
/// alignment. Raster shifts cyclically; supercell rotates the two 12-cell axes.
fn source_index(layout: Layout, alignment: usize, bit: usize) -> usize {
    match layout {
        Layout::Raster => (bit + CODE_BITS - alignment) % CODE_BITS,
        Layout::Supercell => {
            let row = bit / SUPERCELL_SIDE;
            let col = bit % SUPERCELL_SIDE;
            let shift_row = alignment / SUPERCELL_SIDE;
            let shift_col = alignment % SUPERCELL_SIDE;
            (row + SUPERCELL_SIDE - shift_row) % SUPERCELL_SIDE * SUPERCELL_SIDE
                + (col + SUPERCELL_SIDE - shift_col) % SUPERCELL_SIDE
        }
    }
}

fn build_rotations(profile: &Profile, layout: Layout) -> Vec<(Mask, Mask, usize)> {
    let mut rotations = Vec::with_capacity(CODE_BITS);
    for alignment in 0..CODE_BITS {
        let mut bits = Mask::default();
        let mut observed = Mask::default();
        for bit in 0..CODE_BITS {
            let source = source_index(layout, alignment, bit);
            if profile.observed.get(source) {
                observed.set(bit);
            }
            if profile.bits.get(source) {
                bits.set(bit);
            }
        }
        let count = observed.count_ones();
        rotations.push((bits, observed, count));
    }
    rotations
}

/// Hamming budget for a partial observation. The values are chosen so that a
/// random 144-bit token has well below a 1e-4 chance of passing anywhere in a
/// 200-token project across every offset/alignment hypothesis. Short fragments
/// are deliberately strict; long fragments allow the same 12-bit-error budget
/// as the original full-codeword decoder.
fn allowed_errors(observed: usize) -> Option<usize> {
    match observed {
        0..=43 => None,
        44..=47 => Some(1),
        48..=55 => Some(2),
        56..=59 => Some(4),
        60..=63 => Some(5),
        64..=79 => Some(6),
        80..=95 => Some(8),
        96..=111 => Some(10),
        112..=CODE_BITS => Some(MAX_BIT_ERRORS),
        _ => None,
    }
}

fn correlation_for(
    profile: &Profile,
    layout: Layout,
    alignment: usize,
    token: Mask,
    observed: Mask,
) -> f32 {
    let mut dot = 0.0_f32;
    let mut square = 0.0_f32;
    let mut count = 0_u32;
    for bit in 0..CODE_BITS {
        if !observed.get(bit) {
            continue;
        }
        let value = profile.values[source_index(layout, alignment, bit)];
        dot += if token.get(bit) { value } else { -value };
        square += value * value;
        count += 1;
    }
    if square <= 0.0 || count == 0 {
        return 0.0;
    }
    dot / (square.sqrt() * f32::from(u16::try_from(count).unwrap_or(u16::MAX)).sqrt())
}

fn confidence_for(observed: usize, errors: usize, correlation: f32) -> f64 {
    let observed = f64::from(u32::try_from(observed).unwrap_or(u32::MAX));
    let errors = f64::from(u32::try_from(errors).unwrap_or(u32::MAX));
    let coverage = observed / f64::from(u32::try_from(CODE_BITS).unwrap_or(u32::MAX));
    let error_rate = errors / observed.max(1.0);
    let base = f64::from(correlation.clamp(0.0, 1.0));
    (base * (0.35 + 0.65 * coverage) + 0.25 * coverage - 1.5 * error_rate).clamp(0.05, 1.0)
}

/// Segment diagnostics: the 144-bit codeword is split into twelve 12-bit
/// segments. A segment is "reliable" when at least 8 of its bits are observed
/// and it carries at most 2 disagreements. This is reported and used for
/// diagnostics only; the hard acceptance gate is the global Hamming budget
/// above, because 12-bit segments on their own are far too easy to collide.
fn segment_stats(
    profile: &Profile,
    layout: Layout,
    alignment: usize,
    token: Mask,
    observed: Mask,
) -> (usize, usize) {
    let mut reliable = [false; 12];
    for (segment, flag) in reliable.iter_mut().enumerate() {
        let mut seen = 0_usize;
        let mut errors = 0_usize;
        for offset in 0..12 {
            let bit = segment * 12 + offset;
            if !observed.get(bit) {
                continue;
            }
            seen += 1;
            if profile.bits.get(source_index(layout, alignment, bit)) != token.get(bit) {
                errors += 1;
            }
        }
        *flag = seen >= 8 && errors <= 2;
    }
    let count = reliable.iter().filter(|value| **value).count();
    let mut longest = 0_usize;
    for start in 0..12 {
        let mut run = 0_usize;
        while run < 12 && reliable[(start + run) % 12] {
            run += 1;
        }
        longest = longest.max(run);
    }
    (count, longest)
}

#[derive(Clone)]
struct Candidate {
    token_index: usize,
    layout: Layout,
    observed: usize,
    errors: usize,
    correlation: f32,
    confidence: f64,
    offset_x: u32,
    offset_y: u32,
    alignment: usize,
    stride: u32,
    reliable_segments: usize,
    longest_segment_run: usize,
}

fn evaluate_profile(
    profile: &Profile,
    layout: Layout,
    stride: u32,
    offset: (u32, u32),
    tokens: &[TokenRow],
    indexes: &[usize],
    best_by_token: &mut [Option<Candidate>],
) {
    let rotations = build_rotations(profile, layout);
    for (alignment, (bits, observed, count)) in rotations.iter().enumerate() {
        let Some(limit) = allowed_errors(*count) else {
            continue;
        };
        for &index in indexes {
            let token = &tokens[index];
            let errors = bits.mismatches(token.mask, *observed);
            if errors > limit {
                continue;
            }
            let correlation = correlation_for(profile, layout, alignment, token.mask, *observed);
            if correlation < MIN_CORRELATION {
                continue;
            }
            let confidence = confidence_for(*count, errors, correlation);
            let (reliable_segments, longest_segment_run) =
                segment_stats(profile, layout, alignment, token.mask, *observed);
            let candidate = Candidate {
                token_index: index,
                layout,
                observed: *count,
                errors,
                correlation,
                confidence,
                offset_x: offset.0,
                offset_y: offset.1,
                alignment,
                stride,
                reliable_segments,
                longest_segment_run,
            };
            let better = best_by_token[index].as_ref().is_none_or(|current| {
                let ordering = candidate.confidence.total_cmp(&current.confidence);
                ordering.is_gt() || (ordering.is_eq() && candidate.errors < current.errors)
            });
            if better {
                best_by_token[index] = Some(candidate);
            }
        }
    }
}

fn decode_native(rgb: &RgbImage, tokens: &[TokenRow], best_by_token: &mut [Option<Candidate>]) {
    let integral = Integral::new(rgb);
    let mut raster_groups: HashMap<u32, Vec<usize>> = HashMap::new();
    let mut all = Vec::with_capacity(tokens.len());
    for (index, token) in tokens.iter().enumerate() {
        all.push(index);
        let stride = token.device_width() / CELL;
        if stride > 0 {
            raster_groups.entry(stride).or_default().push(index);
        }
    }
    for oy in 0..CELL {
        for ox in 0..CELL {
            let (scores, cols, rows) = cell_scores(rgb, &integral, ox, oy);
            if cols == 0 || rows == 0 {
                continue;
            }
            let profile = build_profile(&scores, cols, rows, Layout::Supercell, 0);
            evaluate_profile(
                &profile,
                Layout::Supercell,
                0,
                (ox, oy),
                tokens,
                &all,
                best_by_token,
            );
            for (&stride, indexes) in &raster_groups {
                let profile = build_profile(&scores, cols, rows, Layout::Raster, stride);
                evaluate_profile(
                    &profile,
                    Layout::Raster,
                    stride,
                    (ox, oy),
                    tokens,
                    indexes,
                    best_by_token,
                );
            }
        }
    }
}

/// Whether the uploaded image could plausibly be a whole-window screenshot
/// that was captured at a different scale. Crops have a different aspect ratio
/// or a much smaller area; resizing them to a token's full device size would be
/// both useless and expensive.
fn plausible_whole_window(image: (u32, u32), device: (u32, u32)) -> bool {
    let (image_width, image_height) = image;
    let (device_width, device_height) = device;
    if image_width == 0 || image_height == 0 || device_width == 0 || device_height == 0 {
        return false;
    }
    let image_aspect = f64::from(image_width) / f64::from(image_height);
    let device_aspect = f64::from(device_width) / f64::from(device_height);
    let aspect_close = (image_aspect - device_aspect).abs() <= 0.08 * device_aspect;
    let image_area = f64::from(image_width) * f64::from(image_height);
    let device_area = f64::from(device_width) * f64::from(device_height);
    aspect_close && image_area >= 0.15 * device_area
}

fn decode_scaled(
    image: &DynamicImage,
    tokens: &[TokenRow],
    best_by_token: &mut [Option<Candidate>],
) {
    let mut by_size: HashMap<(u32, u32), Vec<usize>> = HashMap::new();
    for (index, token) in tokens.iter().enumerate() {
        by_size
            .entry((token.device_width(), token.device_height()))
            .or_default()
            .push(index);
    }
    let image_size = (image.width(), image.height());
    for ((width, height), indexes) in by_size {
        if !plausible_whole_window(image_size, (width, height)) {
            continue;
        }
        let rgb = resize_to(image, width, height);
        let integral = Integral::new(&rgb);
        let stride = width / CELL;
        for oy in 0..CELL {
            for ox in 0..CELL {
                let (scores, cols, rows) = cell_scores(&rgb, &integral, ox, oy);
                if cols == 0 || rows == 0 {
                    continue;
                }
                let profile = build_profile(&scores, cols, rows, Layout::Raster, stride);
                evaluate_profile(
                    &profile,
                    Layout::Raster,
                    stride,
                    (ox, oy),
                    tokens,
                    &indexes,
                    best_by_token,
                );
                let profile = build_profile(&scores, cols, rows, Layout::Supercell, 0);
                evaluate_profile(
                    &profile,
                    Layout::Supercell,
                    0,
                    (ox, oy),
                    tokens,
                    &indexes,
                    best_by_token,
                );
            }
        }
    }
}

fn failure(hash: String, diagnostics: Vec<String>) -> DecodedWatermark {
    DecodedWatermark {
        success: false,
        confidence: 0.0,
        correlation: 0.0,
        project_id: String::new(),
        user_id: None,
        user_name: None,
        session_short: None,
        issued_at: None,
        expires_at: None,
        expired: false,
        image_sha256: hash,
        diagnostics,
    }
}

fn decode_image(
    tokens: &[TokenRow],
    bytes: &[u8],
    max_pixels: usize,
) -> Result<DecodedWatermark, AppError> {
    let format = image::guess_format(bytes)
        .map_err(|_| AppError::Invalid("截图必须是 PNG 或 JPEG".to_owned()))?;
    if !matches!(format, image::ImageFormat::Png | image::ImageFormat::Jpeg) {
        return Err(AppError::Invalid("截图必须是 PNG 或 JPEG".to_owned()));
    }
    let reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), format);
    let (raw_width, raw_height) = reader
        .into_dimensions()
        .map_err(|err| AppError::Invalid(format!("无法读取截图尺寸：{err}")))?;
    let raw_pixels = u64::from(raw_width) * u64::from(raw_height);
    if raw_pixels > u64::try_from(max_pixels).unwrap_or(u64::MAX) {
        return Err(AppError::PayloadTooLarge);
    }
    let image = image::load_from_memory_with_format(bytes, format)
        .map_err(|err| AppError::Invalid(format!("无法解码截图：{err}")))?;
    let image_hash = hex::encode(Sha256::digest(bytes));

    let rgb = image.to_rgb8();
    let mut best_by_token = vec![None; tokens.len()];
    decode_native(&rgb, tokens, &mut best_by_token);
    // The resize channel only helps whole-window screenshots captured at CSS
    // resolution (or otherwise scaled). A native crop already produced a
    // candidate, and shrinking/stretching it further would only destroy the
    // global pixel grid.
    if best_by_token.iter().all(Option::is_none) {
        decode_scaled(&image, tokens, &mut best_by_token);
    }

    let mut candidates = best_by_token.iter().flatten().cloned().collect::<Vec<_>>();
    candidates.sort_by(|left, right| {
        right
            .confidence
            .total_cmp(&left.confidence)
            .then_with(|| left.errors.cmp(&right.errors))
            .then_with(|| right.observed.cmp(&left.observed))
    });

    let mut diagnostics = vec![format!(
        "screenshot {raw_width}×{raw_height}; {} token(s); native cell {CELL}px",
        tokens.len()
    )];
    if let Some(best) = candidates.first() {
        let ambiguous = candidates
            .get(1)
            .is_some_and(|second| second.confidence >= best.confidence - AMBIGUITY_MARGIN);
        if ambiguous {
            diagnostics.push(format!(
                "多个 token 的置信度过于接近（{:.3} vs {:.3}），拒绝判定",
                best.confidence, candidates[1].confidence
            ));
            return Ok(failure(image_hash, diagnostics));
        }
        let token = &tokens[best.token_index];
        diagnostics.push(format!(
            "matched {} at offset ({},{}), alignment {}, stride {}: {}/{} bits observed, {} error(s), corr {:.3}, reliable segments {}/12, longest run {}",
            best.layout.label(),
            best.offset_x,
            best.offset_y,
            best.alignment,
            best.stride,
            best.observed,
            CODE_BITS,
            best.errors,
            best.correlation,
            best.reliable_segments,
            best.longest_segment_run
        ));
        return Ok(DecodedWatermark {
            success: true,
            confidence: best.confidence,
            correlation: f64::from(best.correlation),
            project_id: String::new(),
            user_id: Some(token.user_id.clone()),
            user_name: Some(token.user_name.clone()),
            session_short: Some(token.session_hash.chars().take(12).collect()),
            issued_at: Some(token.issued_at),
            expires_at: Some(token.expires_at),
            expired: token.expires_at < now_ms(),
            image_sha256: image_hash,
            diagnostics,
        });
    }
    diagnostics.push(format!(
        "未找到至少 {MIN_OBSERVED_BITS} 个可观测码字 bit 且全局一致的隐写水印"
    ));
    Ok(failure(image_hash, diagnostics))
}

/// Decode a screenshot against all tokens of one project.
///
/// # Errors
///
/// Returns invalid for unsupported/broken images and payload-too-large for
/// excessive image dimensions.
pub async fn decode_screenshot(
    state: &AppState,
    project_id: &str,
    bytes: Vec<u8>,
) -> Result<DecodedWatermark, AppError> {
    let rows = crate::db_query!(
        "SELECT w.code_hex, w.user_id, u.display_name AS user_name, w.session_hash, \
         w.issued_at, w.expires_at, w.viewport_width, w.viewport_height, w.dpr \
         FROM watermark_tokens w JOIN users u ON u.id = w.user_id \
         WHERE w.project_id = ? ORDER BY w.issued_at DESC LIMIT 200",
    )
    .bind(project_id)
    .fetch_all(&state.db.pool)
    .await?;
    let tokens = rows
        .iter()
        .map(|row| {
            let code_hex = crate::service::text_field(row, "code_hex")?;
            let mask = mask_from_bits(&code_bits(&code_hex));
            Ok(TokenRow {
                mask,
                user_id: row.try_get("user_id")?,
                user_name: crate::service::text_field(row, "user_name")?,
                session_hash: crate::service::text_field(row, "session_hash")?,
                issued_at: row.try_get("issued_at")?,
                expires_at: row.try_get("expires_at")?,
                viewport_width: row.try_get("viewport_width")?,
                viewport_height: row.try_get("viewport_height")?,
                dpr: row.try_get("dpr")?,
            })
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    if tokens.is_empty() {
        return Ok(DecodedWatermark {
            success: false,
            confidence: 0.0,
            correlation: 0.0,
            project_id: project_id.to_owned(),
            user_id: None,
            user_name: None,
            session_short: None,
            issued_at: None,
            expires_at: None,
            expired: false,
            image_sha256: hex::encode(Sha256::digest(&bytes)),
            diagnostics: vec!["项目尚未签发水印 token".to_owned()],
        });
    }
    let max_pixels = state.config.max_screenshot_pixels;
    let mut decoded =
        tokio::task::spawn_blocking(move || decode_image(&tokens, &bytes, max_pixels))
            .await
            .map_err(|err| AppError::internal(format!("watermark decode task failed: {err}")))??;
    project_id.clone_into(&mut decoded.project_id);
    Ok(decoded)
}

/// Remove expired watermark tokens for one project.
///
/// # Errors
///
/// Returns an error when the delete fails.
pub async fn purge_expired(state: &AppState, project_id: &str) -> Result<u64, AppError> {
    let result =
        crate::db_query!("DELETE FROM watermark_tokens WHERE project_id = ? AND expires_at < ?",)
            .bind(project_id)
            .bind(now_ms())
            .execute(&state.db.pool)
            .await?;
    Ok(result.rows_affected())
}

/// Build a project font-style code for external tests.
#[must_use]
pub fn code_from_seed(seed: &str) -> String {
    seed.chars()
        .take(32)
        .collect::<String>()
        .to_ascii_lowercase()
}
