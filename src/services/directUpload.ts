/**
 * 浏览器 → 对象存储 分片直传（可替换上传器）。
 *
 * 流程：initiate → 分批获取预签名 part URL → 受限并发 PUT 分片（记录 ETag）
 * → complete（携带 part/ETag 与大小）→ 后端校验并入队转码。
 * 支持进度回调、单分片失败重试、取消（中断在途请求并调用 abort）。
 * 不把未完成的上传标记为成功；状态只存在于内存，刷新后不会伪装完成。
 * AccessKey/Secret 绝不出现在这里——只有短时预签名 URL。
 */

export interface MultipartInit {
  uploadId: string;
  /** 服务端生成的对象 key（浏览器不可自选路径） */
  key: string;
  /** 每片字节数（最后一片除外） */
  partSize: number;
}

export interface SignedPart {
  partNumber: number;
  url: string;
  /** URL 过期时间（毫秒时间戳） */
  expiresAt: number;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

/** 签名提供者：由 remote API 或 mock 演示实现 */
export interface UploadSigner {
  initiate(file: { name: string; size: number; type: string }): Promise<MultipartInit>;
  signParts(uploadId: string, partNumbers: number[]): Promise<SignedPart[]>;
  complete(
    uploadId: string,
    parts: CompletedPart[],
    meta: { size: number; sha256?: string },
  ): Promise<void>;
  abort(uploadId: string): Promise<void>;
}

export type UploadPhase =
  | 'idle'
  | 'initiating'
  | 'uploading'
  | 'completing'
  | 'done'
  | 'failed'
  | 'aborted';

export interface UploadState {
  phase: UploadPhase;
  /** 0..1 */
  progress: number;
  uploadedBytes: number;
  totalBytes: number;
  partsDone: number;
  partsTotal: number;
  /** 重试次数累计 */
  retries: number;
  error: string | null;
}

export interface UploaderOptions {
  /** 并行分片上限 */
  concurrency?: number;
  /** 单个分片最大重试次数 */
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  onChange?: (state: UploadState) => void;
}

export class DirectMultipartUploader {
  private state: UploadState = {
    phase: 'idle',
    progress: 0,
    uploadedBytes: 0,
    totalBytes: 0,
    partsDone: 0,
    partsTotal: 0,
    retries: 0,
    error: null,
  };
  private aborted = false;
  private controllers = new Set<AbortController>();
  private readonly concurrency: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private signer: UploadSigner,
    options: UploaderOptions = {},
  ) {
    this.concurrency = Math.max(1, options.concurrency ?? 3);
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.fetchImpl = options.fetchImpl ?? fetch.bind(window);
    this.onChange = options.onChange;
  }

  private onChange?: (state: UploadState) => void;

  getState(): UploadState {
    return { ...this.state };
  }

  private setState(patch: Partial<UploadState>): void {
    this.state = { ...this.state, ...patch };
    this.onChange?.(this.getState());
  }

  /** 取消：中断在途分片并通知服务端 abort。 */
  async cancel(): Promise<void> {
    if (this.state.phase === 'done' || this.state.phase === 'aborted') return;
    this.aborted = true;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    this.setState({ phase: 'aborted', error: null });
    const uploadId = this.uploadId;
    if (uploadId) {
      await this.signer.abort(uploadId).catch(() => {
        /* abort 失败也由服务端生命周期规则兜底清理 */
      });
    }
  }

  private uploadId: string | null = null;

  /** 执行完整直传流程；resolve 表示服务端已确认 complete。 */
  async start(file: File): Promise<void> {
    if (this.state.phase !== 'idle') throw new Error('上传器只能使用一次');
    this.setState({ phase: 'initiating', totalBytes: file.size, error: null });
    try {
      const init = await this.signer.initiate({
        name: file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
      });
      if (this.aborted) return;
      this.uploadId = init.uploadId;
      const partSize = Math.max(1, init.partSize);
      const partsTotal = Math.max(1, Math.ceil(file.size / partSize));
      this.setState({ phase: 'uploading', partsTotal, partsDone: 0, progress: 0 });

      const completed: CompletedPart[] = [];
      const partNumbers = Array.from({ length: partsTotal }, (_, i) => i + 1);
      // 预签名 URL 短时有效：每片在上传前即时签名，不提前过量签发
      let cursor = 0;
      const uploadOne = async (partNumber: number): Promise<void> => {
        const start = (partNumber - 1) * partSize;
        const blob = file.slice(start, Math.min(file.size, start + partSize));
        let attempt = 0;
        for (;;) {
          if (this.aborted) throw new Error('aborted');
          const [signed] = await this.signer.signParts(init.uploadId, [partNumber]);
          if (!signed) throw new Error(`分片 ${partNumber} 未获得预签名 URL`);
          const controller = new AbortController();
          this.controllers.add(controller);
          try {
            const response = await this.fetchImpl(signed.url, {
              method: 'PUT',
              body: blob,
              signal: controller.signal,
            });
            if (!response.ok) throw new Error(`分片 ${partNumber} PUT 失败（HTTP ${response.status}）`);
            const etag = response.headers.get('ETag') ?? response.headers.get('etag');
            if (!etag) throw new Error(`分片 ${partNumber} 响应缺少 ETag（检查 bucket CORS ExposeHeaders）`);
            completed.push({ partNumber, etag });
            const uploadedBytes = Math.min(
              file.size,
              this.state.uploadedBytes + blob.size,
            );
            this.setState({
              uploadedBytes,
              partsDone: this.state.partsDone + 1,
              progress: file.size ? uploadedBytes / file.size : 1,
            });
            return;
          } catch (err) {
            if (this.aborted) throw new Error('aborted');
            attempt += 1;
            this.setState({ retries: this.state.retries + 1 });
            if (attempt > this.maxRetries) {
              throw err instanceof Error ? err : new Error('分片上传失败');
            }
          } finally {
            this.controllers.delete(controller);
          }
        }
      };

      // 受限并发执行
      const workers = Array.from({ length: this.concurrency }, async () => {
        while (cursor < partNumbers.length) {
          const partNumber = partNumbers[cursor];
          cursor += 1;
          await uploadOne(partNumber);
        }
      });
      await Promise.all(workers);
      if (this.aborted) return;

      this.setState({ phase: 'completing', progress: 1 });
      completed.sort((a, b) => a.partNumber - b.partNumber);
      await this.signer.complete(init.uploadId, completed, { size: file.size });
      this.setState({ phase: 'done', progress: 1 });
    } catch (err) {
      if (this.aborted) return;
      const message = err instanceof Error ? err.message : '上传失败';
      if (message === 'aborted') return;
      // 失败时尽力 abort，避免对象存储残留分片
      if (this.uploadId) await this.signer.abort(this.uploadId).catch(() => {});
      this.setState({ phase: 'failed', error: message });
      throw err instanceof Error ? err : new Error(message);
    }
  }
}

/** mock 演示签名器：完整走状态机，但不连接任何真实 S3。 */
export function createMockSigner(): UploadSigner {
  return {
    async initiate(file) {
      await new Promise((r) => setTimeout(r, 120));
      return {
        uploadId: `mock-upload-${Date.now()}`,
        key: `demo/${file.name}`,
        partSize: 2 * 1024 * 1024,
      };
    },
    async signParts(_uploadId, partNumbers) {
      await new Promise((r) => setTimeout(r, 30));
      return partNumbers.map((partNumber) => ({
        partNumber,
        url: `mock://part/${partNumber}`,
        expiresAt: Date.now() + 60_000,
      }));
    },
    async complete() {
      await new Promise((r) => setTimeout(r, 100));
    },
    async abort() {
      await new Promise((r) => setTimeout(r, 20));
    },
  };
}

/** mock 演示 PUT：模拟网络延迟并返回假 ETag。 */
export function createMockFetch(): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    await new Promise((r) => setTimeout(r, 80 + Math.random() * 120));
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return new Response(null, { status: 200, headers: { ETag: `"mock-${Date.now()}"` } });
  }) as typeof fetch;
}
