# QSV normal / low_power 实测记录

日期：2026-12-04（本机 Asia/Shanghai）。测试片：`fixtures/test-media.mp4`（640×360、25fps、4s、H.264/AAC）。

## 环境

```text
FFmpeg: 8.1.1-mediasrv
VA-API: 1.23 / Intel iHD 26.1.6 (469cbbd)
Devices: /dev/dri/card1, /dev/dri/renderD128
vainfo: VAProfileH264High : VAEntrypointEncSliceLP
ffmpeg -h encoder=h264_qsv: -low_power <boolean> ... (default auto)
```

## 运行方式

同一份 final 代码分别以：

```bash
TRANSCODER_BACKEND=qsv QSV_LOW_POWER=on  ... subweb-server
TRANSCODER_BACKEND=qsv QSV_LOW_POWER=off ... subweb-server
```

上传后走完整 ffprobe → 关键帧 → PCM → RustFFT 频谱 → HLS。实际状态：

```json
{"backend":"qsv","qsvLowPower":"on","qsvLowPowerUsed":true,"renditions":["360p"]}
{"backend":"qsv","qsvLowPower":"off","qsvLowPowerUsed":false,"renditions":["360p"]}
```

两条路径均生成 `ready.json`：

```json
{"backend":"qsv","qsvLowPower":true,"profileName":"1–4 人高清","audioKbps":128,"renditions":["360p"],"segmentSeconds":3}
{"backend":"qsv","qsvLowPower":false,"profileName":"1–4 人高清","audioKbps":128,"renditions":["360p"],"segmentSeconds":3}
```

## 实际 FFmpeg 参数（低功耗模式）

```text
-y -hide_banner -nostdin -loglevel error -i <source.mp4>
-filter_complex [0:v]split=1[v0];[v0]scale=-2:360[vout0]
-map [vout0] -map 0:a:0
-c:v h264_qsv -preset fast -low_power 1
-b:v:0 800k -maxrate:v:0 880k -bufsize:v:0 1600k
-g:v:0 75 -keyint_min:v:0 75 -sc_threshold 0
-c:a aac -b:a 128k -ac 2
-f hls -hls_time 3 -hls_playlist_type vod -hls_segment_type fmp4
-hls_fmp4_init_filename init.mp4 -hls_flags independent_segments
-master_pl_name master.m3u8 -var_stream_map v:0,a:0,name:360p
-hls_segment_filename <out>/%v/seg%05d.m4s <out>/%v/stream.m3u8
```

`QSV_LOW_POWER=off` 时实际命令中没有 `-low_power`。

## ffprobe 输出（两种模式相同）

```text
width=640
height=360
avg_frame_rate=25/1
nb_read_frames=100
duration=4.000000
#EXTINF:3.000000,
#EXTINF:1.000000,
#EXT-X-ENDLIST
```

HLS 切片：`seg00000.m4s` 3s、`seg00001.m4s` 1s，均含 init.mp4 和 ENDLIST。

## 边界

- 未测量 CPU/GPU 封装功耗瓦数，不宣称节电比例；只确认 `-low_power 1` 编码路径实际执行且输出可解码。
- `on` 不支持时任务失败；`auto` 回退普通 QSV；fake-ffmpeg 测试覆盖失败/回退语义。
- NVENC 无本机硬件，仅验证探测失败并明确失败，不伪造通过。

## 容器内固定 Jellyfin FFmpeg 8.1.3 复测

最终镜像 `subweb:local` 使用固定 Jellyfin FFmpeg 8.1.3-2 bookworm deb
（SHA256 `75558a2282c6f6f3ce88dd10e87c4b4d3af4736a1a1c812a57c1c57f849b58f6`），
以非 root 用户 10001 运行。容器需 `--device=/dev/dri` 并加入宿主 `video`/`render`
组（本机 GID 44/105；compose 使用 `group_add: [video, render]`）。实测：

```bash
docker run --rm --device=/dev/dri --group-add 44 --group-add 105 \
  --entrypoint /usr/lib/jellyfin-ffmpeg/ffmpeg subweb:local \
  -hide_banner -v error -f lavfi -i color=c=black:s=320x180:r=2 -frames:v 2 \
  -pix_fmt nv12 -c:v h264_qsv -f null -            # 通过
docker run ... -c:v h264_qsv -low_power 1 ...      # 通过
docker run ... -vaapi_device /dev/dri/renderD128 -vf format=nv12,hwupload \
  -c:v h264_vaapi ...                              # 通过
```

应用 `POST /api/transcoder/probe` 在容器内返回：
`qsv.available=true, qsv.lowPower=true, vaapi.available=true, cpu.available=true`，
NVENC 因无 GPU 返回 `available=false` 与 stderr 诊断。构建阶段同时检查四种编码器与
`h264_qsv` 的 `low_power` 选项存在。


## 硬件解码、fast 与 BT.709（最终链路）

- H.264 输入使用 `-hwaccel qsv -hwaccel_output_format qsv -c:v h264_qsv` 解码，再交给
  `h264_qsv` 编码；`EncodedHls.hardware_decode=true` 与运行日志均确认实际生效。
- VAAPI 使用 `hwaccel=vaapi` + `hwupload`，本机 Intel 设备完整 HLS 实测通过。
- 硬件解码失败且未取消时，自动回退为软件解码 + 硬件编码；CPU 后端不使用硬件参数。
- QSV 与 libx264 的预设均为 `fast`，不再是 `veryfast`。
- 未知 SDR 元数据按 SD=BT.601、HD=BT.709 设置输入假设；HDR10/HLG 使用
  `zscale → linear → tonemap=hable → BT.709`。所有输出显式标记 BT.709 / limited range。
- 真实 HDR10 测试输出经 ffprobe 确认：`color_space=bt709`、`color_transfer=bt709`、
  `color_primaries=bt709`。
