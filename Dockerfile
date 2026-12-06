# syntax=docker/dockerfile:1.7
# Package host-built dist/ and .docker-build/subweb-server; no source builds here.
FROM debian:bookworm-slim AS runtime
ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY
ENV HTTP_PROXY=${HTTP_PROXY} HTTPS_PROXY=${HTTPS_PROXY} NO_PROXY=${NO_PROXY}
# Pinned prebuilt Jellyfin FFmpeg 8.1.3-2 (bookworm amd64). The archive contains
# h264_nvenc, h264_qsv (with low_power), h264_vaapi, libx264 and bundled
# iHD/radeonsi VAAPI drivers + oneVPL runtimes. SHA256 is fixed; the build fails
# if the download changes.
ARG JELLYFIN_FFMPEG_URL=https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/v8.1.3-2/jellyfin-ffmpeg8_8.1.3-2-bookworm_amd64.deb
ARG JELLYFIN_FFMPEG_SHA256=75558a2282c6f6f3ce88dd10e87c4b4d3af4736a1a1c812a57c1c57f849b58f6
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        tini \
    && curl -fsSL "$JELLYFIN_FFMPEG_URL" -o /tmp/jellyfin-ffmpeg.deb \
    && echo "$JELLYFIN_FFMPEG_SHA256  /tmp/jellyfin-ffmpeg.deb" | sha256sum -c - \
    && apt-get install -y --no-install-recommends /tmp/jellyfin-ffmpeg.deb \
    && rm -f /tmp/jellyfin-ffmpeg.deb \
    && rm -rf /var/lib/apt/lists/* \
    && /usr/lib/jellyfin-ffmpeg/ffmpeg -hide_banner -encoders 2>/dev/null | grep -q h264_nvenc \
    && /usr/lib/jellyfin-ffmpeg/ffmpeg -hide_banner -encoders 2>/dev/null | grep -q h264_qsv \
    && /usr/lib/jellyfin-ffmpeg/ffmpeg -hide_banner -encoders 2>/dev/null | grep -q h264_vaapi \
    && /usr/lib/jellyfin-ffmpeg/ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libx264 \
    && /usr/lib/jellyfin-ffmpeg/ffmpeg -hide_banner -h encoder=h264_qsv 2>/dev/null | grep -q low_power
ENV HTTP_PROXY= \
    HTTPS_PROXY= \
    NO_PROXY=
RUN groupadd --gid 10001 subweb \
    && useradd --uid 10001 --gid subweb --create-home --shell /usr/sbin/nologin subweb \
    && mkdir -p /data /app/dist \
    && chown -R subweb:subweb /data /app
COPY .docker-build/subweb-server /usr/local/bin/subweb-server
COPY dist /app/dist
RUN test "$(cat /app/dist/.subweb-api-mode)" = "remote"
ENV DATA_DIR=/data \
    WEB_DIR=/app/dist \
    FFMPEG_PATH=/usr/lib/jellyfin-ffmpeg/ffmpeg \
    FFPROBE_PATH=/usr/lib/jellyfin-ffmpeg/ffprobe \
    PORT=8080 \
    APP_ROLE=all \
    DATABASE_URL=sqlite:////data/app.db \
    TRANSCODER_BACKEND=auto \
    RUST_LOG=info
VOLUME ["/data"]
EXPOSE 8080
USER 10001:10001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-8080}/health/ready" || exit 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/subweb-server"]
