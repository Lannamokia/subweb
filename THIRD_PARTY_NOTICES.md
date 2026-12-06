# Third-party notices

This project depends on third-party crates and JavaScript packages whose full
license texts are distributed with their source archives. Notable components:

- Rust: Axum, Tokio, Tower/Tower HTTP, SQLx, Serde, Argon2, RustFFT, UUID,
  thiserror, tracing. PNG/JPEG decoding uses the `image` crate (MIT OR
  Apache-2.0). S3 support uses reqwest (MIT OR Apache-2.0), quick-xml (MIT OR
  Apache-2.0), hmac/sha2 (MIT OR Apache-2.0) and aes-gcm (MIT OR Apache-2.0).
  Font ZIP import uses the `zip` crate (MIT).
- Frontend: React, Zustand, Vite, hls.js (Apache-2.0), JASSUB/libass
  (LGPL-2.1-or-later plus bundled library licenses; the package ships libass
  compiled to WebAssembly, worker JavaScript and the Liberation Sans WOFF2).
  The JASSUB worker/WASM/default font are bundled locally in `dist/assets`,
  never fetched from a CDN. JASSUB's license and source are available from
  https://github.com/ThaUnknown/jassub and https://github.com/libass/libass.
- Rust font parsing: ttf-parser (MIT/Apache-2.0), oxifont-webfont
  (Apache-2.0), woff2-patched (Apache-2.0).
- Test font fixtures: `fixtures/fonts/SubwebTestSans-*` and
  `SubwebOtherSans-Regular.ttf` are subsets of DejaVu Sans. See
  `fixtures/fonts/LICENSE-DejaVu.txt` (Bitstream Vera license). The
  `SubwebOTF-Regular.otf` and `SubwebGlyph-Regular.ttf` fixtures are generated
  from simple geometry for this project.
- Runtime: FFmpeg is the pinned Jellyfin FFmpeg 8.1.3-2 bookworm amd64
  package (SHA256 75558a2282c6f6f3ce88dd10e87c4b4d3af4736a1a1c812a57c1c57f849b58f6),
  which bundles NVENC/QSV/VAAPI/libx264 support and iHD/radeonsi drivers.
  Jellyfin's build enables GPL components (including x264), so redistributing
  the image must comply with GPL and the licenses of all bundled libraries.
  NVIDIA user-space drivers are supplied by the host/Container Toolkit and are
  not bundled.

Aegisub behaviour was reimplemented from public documentation and user
interfaces. No Aegisub source code is copied into this repository.
