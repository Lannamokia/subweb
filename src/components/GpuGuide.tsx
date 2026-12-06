/**
 * Docker GPU 配置指导：NVIDIA / Intel QSV / AMD VAAPI 三家分栏，
 * 内容完整（驱动、容器运行时、设备透传、组权限、验证命令），
 * 代码块带复制按钮；不依赖外部链接也能照做。
 */
import { useState } from 'react';

type GpuTab = 'nvidia' | 'intel' | 'amd';

function CopyBlock({ label, code }: { label?: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const done = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(code).then(done).catch(() => fallbackCopy(code, done));
    } else {
      fallbackCopy(code, done);
    }
  };
  return (
    <div className="copy-block">
      <div className="copy-block-head">
        <span>{label ?? '命令'}</span>
        <button type="button" className="copy-btn" onClick={copy} data-testid="copy-block-btn">
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function fallbackCopy(text: string, done: () => void): void {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand('copy');
    done();
  } catch {
    /* 复制失败时用户可手动选择文本 */
  }
  document.body.removeChild(area);
}

function NvidiaGuide() {
  return (
    <div className="gpu-guide-body" data-testid="gpu-guide-nvidia">
      <ol className="gpu-steps">
        <li>
          <strong>宿主安装 NVIDIA 驱动</strong>：确认 <code>nvidia-smi</code> 在宿主机可用，
          驱动版本需支持你的 GPU 与 CUDA 运行时。
        </li>
        <li>
          <strong>安装 NVIDIA Container Toolkit</strong>（把 GPU 透传进容器的官方组件）：
        </li>
      </ol>
      <CopyBlock
        label="安装并配置 NVIDIA Container Toolkit（Debian/Ubuntu）"
        code={`curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \\
  | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \\
  | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \\
  | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
sudo apt-get update && sudo apt-get install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker`}
      />
      <ol className="gpu-steps" start={3}>
        <li>
          <strong>以 GPU 透传启动容器</strong>：所有 GPU 用 <code>--gpus all</code>
          ，或只透传指定卡 <code>--gpus device=0</code>：
        </li>
      </ol>
      <CopyBlock
        label="docker run（NVIDIA）"
        code={`docker run -d --name subweb -p 8080:8080 \\
  --gpus all \\
  -v subweb-data:/data \\
  -e SECRET_KEY="$(openssl rand -hex 32)" \\
  -e ADMIN_PASSWORD='change-me' \\
  -e TRANSCODER_BACKEND=auto \\
  subweb:local`}
      />
      <CopyBlock
        label="或 docker compose（本项目自带 override）"
        code={`docker compose -f compose.yaml -f compose.nvidia.yaml up -d --build`}
      />
      <ol className="gpu-steps" start={4}>
        <li>
          <strong>验证容器内可见 GPU 与编码器</strong>：
        </li>
      </ol>
      <CopyBlock
        label="容器内验证"
        code={`docker exec subweb nvidia-smi
docker exec subweb ffmpeg -hide_banner -encoders | grep nvenc`}
      />
      <p className="hint">
        <code>TRANSCODER_BACKEND=auto</code> 会用真实编码一帧来探测{' '}
        <code>h264_nvenc</code>；显式设置 <code>nvenc</code> 但探测失败时任务会失败并给出原因，
        不会静默回退 CPU。
      </p>
    </div>
  );
}

function IntelGuide() {
  return (
    <div className="gpu-guide-body" data-testid="gpu-guide-intel">
      <ol className="gpu-steps">
        <li>
          <strong>宿主确认 DRI 设备</strong>：Intel 核显/独显应暴露{' '}
          <code>/dev/dri/renderD128</code>（渲染节点）与 <code>/dev/dri/card*</code>：
        </li>
      </ol>
      <CopyBlock label="检查 DRI 设备" code={`ls -l /dev/dri`} />
      <ol className="gpu-steps" start={2}>
        <li>
          <strong>宿主安装 Intel 媒体驱动（iHD）</strong> 并用 <code>vainfo</code> 确认 H.264
          编码入口；QSV 低功耗模式需要 <code>VAEntrypointEncSliceLP</code>：
        </li>
      </ol>
      <CopyBlock
        label="安装驱动并检查编码能力（Debian/Ubuntu）"
        code={`sudo apt-get install -y intel-media-va-driver vainfo
vainfo | grep -i encslice`}
      />
      <ol className="gpu-steps" start={3}>
        <li>
          <strong>透传 DRI 设备并授予组权限</strong>：容器进程需要访问 render
          节点，通常要把宿主的 <code>video</code>/<code>render</code> 组加入容器：
        </li>
      </ol>
      <CopyBlock
        label="docker run（Intel QSV / VAAPI）"
        code={`# 查询宿主组 ID（不同发行版可能不同）
getent group video render

docker run -d --name subweb -p 8080:8080 \\
  --device=/dev/dri:/dev/dri \\
  --group-add $(getent group video | cut -d: -f3) \\
  --group-add $(getent group render | cut -d: -f3) \\
  -v subweb-data:/data \\
  -e SECRET_KEY="$(openssl rand -hex 32)" \\
  -e ADMIN_PASSWORD='change-me' \\
  -e TRANSCODER_BACKEND=qsv \\
  -e QSV_LOW_POWER=auto \\
  subweb:local`}
      />
      <CopyBlock
        label="或 docker compose（本项目自带 override）"
        code={`docker compose -f compose.yaml -f compose.dri.yaml up -d --build`}
      />
      <ol className="gpu-steps" start={4}>
        <li>
          <strong>QSV 低功耗（low_power）</strong>：<code>QSV_LOW_POWER=auto</code> 会先真实探测{' '}
          <code>h264_qsv -low_power 1</code>，不支持时回退普通 QSV；<code>on</code> 要求必须支持，
          否则任务失败；<code>off</code> 禁用。实际是否启用写入任务状态（
          <code>qsvLowPowerUsed</code>），状态栏可见。
        </li>
        <li>
          <strong>验证容器内 QSV 可用</strong>：
        </li>
      </ol>
      <CopyBlock
        label="容器内验证"
        code={`docker exec subweb ffmpeg -hide_banner -encoders | grep -E 'qsv|vaapi'
docker exec subweb ffmpeg -hide_banner -init_hw_device qsv=qs -f null -`}
      />
    </div>
  );
}

function AmdGuide() {
  return (
    <div className="gpu-guide-body" data-testid="gpu-guide-amd">
      <ol className="gpu-steps">
        <li>
          <strong>宿主确认 DRI 设备</strong>：AMD GPU 同样通过 <code>/dev/dri</code>{' '}
          暴露渲染节点：
        </li>
      </ol>
      <CopyBlock label="检查 DRI 设备" code={`ls -l /dev/dri`} />
      <ol className="gpu-steps" start={2}>
        <li>
          <strong>宿主安装 Mesa VAAPI 驱动</strong> 并用 <code>vainfo</code> 确认 H.264 编码
          profile：
        </li>
      </ol>
      <CopyBlock
        label="安装 Mesa VAAPI 驱动（Debian/Ubuntu）"
        code={`sudo apt-get install -y mesa-va-drivers vainfo
vainfo`}
      />
      <ol className="gpu-steps" start={3}>
        <li>
          <strong>透传 DRI 设备并授予组权限</strong>（与 Intel 相同，容器需要{' '}
          <code>video</code>/<code>render</code> 组）：
        </li>
      </ol>
      <CopyBlock
        label="docker run（AMD VAAPI）"
        code={`docker run -d --name subweb -p 8080:8080 \\
  --device=/dev/dri:/dev/dri \\
  --group-add $(getent group video | cut -d: -f3) \\
  --group-add $(getent group render | cut -d: -f3) \\
  -v subweb-data:/data \\
  -e SECRET_KEY="$(openssl rand -hex 32)" \\
  -e ADMIN_PASSWORD='change-me' \\
  -e TRANSCODER_BACKEND=vaapi \\
  subweb:local`}
      />
      <CopyBlock
        label="或 docker compose（本项目自带 override）"
        code={`docker compose -f compose.yaml -f compose.dri.yaml up -d --build`}
      />
      <ol className="gpu-steps" start={4}>
        <li>
          <strong>说明</strong>：VAAPI 编码需要把帧上传到 GPU（<code>hwupload</code>{' '}
          滤镜链），后端会按所选后端自动构造，无需手工干预；AMD 没有与 QSV low_power
          对应的开关，该选项仅对 Intel QSV 生效。
        </li>
        <li>
          <strong>验证容器内 VAAPI 可用</strong>：
        </li>
      </ol>
      <CopyBlock
        label="容器内验证"
        code={`docker exec subweb ffmpeg -hide_banner -encoders | grep vaapi
docker exec subweb vainfo --display drm --device /dev/dri/renderD128`}
      />
    </div>
  );
}

const TABS: { id: GpuTab; label: string }[] = [
  { id: 'nvidia', label: 'NVIDIA（NVENC）' },
  { id: 'intel', label: 'Intel（QSV）' },
  { id: 'amd', label: 'AMD（VAAPI）' },
];

export function GpuGuide() {
  const [tab, setTab] = useState<GpuTab>('nvidia');
  return (
    <section className="gpu-guide" data-testid="gpu-guide">
      <div className="gpu-tabs" role="tablist" aria-label="GPU 厂商">
        {TABS.map((item) => (
          <button
            key={item.id}
            role="tab"
            aria-selected={tab === item.id}
            className={`gpu-tab${tab === item.id ? ' active' : ''}`}
            data-testid={`gpu-tab-${item.id}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {tab === 'nvidia' && <NvidiaGuide />}
      {tab === 'intel' && <IntelGuide />}
      {tab === 'amd' && <AmdGuide />}
    </section>
  );
}
