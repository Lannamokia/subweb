import { useMemo, useState } from 'react';
import type { RemoteProject } from '../services/remote/remoteBackend';
import { BrandMark } from './BrandMark';
import { CoverDialog } from './CoverDialog';

const ROLE_LABELS = { owner: '所有者', editor: '编辑', viewer: '只读' } as const;

export function ProjectGallery({
  projects,
  onSelect,
  onDelete,
  onCreate,
  onRefresh,
}: {
  projects: RemoteProject[];
  onSelect: (id: string) => void;
  onDelete: (id: string) => Promise<void>;
  onCreate: () => void;
  onRefresh: () => Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [coverProject, setCoverProject] = useState<RemoteProject | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return normalized
      ? projects.filter((project) => project.name.toLowerCase().includes(normalized))
      : projects;
  }, [projects, query]);

  return (
    <div className="project-gallery-page" data-testid="project-choose">
      <header className="gallery-header">
        <div className="auth-brand">
          <BrandMark size={42} />
          <div>
            <h1>项目画廊</h1>
            <p className="auth-subtitle">选择一张海报，进入你的听译工作区</p>
          </div>
        </div>
        <button type="button" className="btn primary gallery-new" onClick={onCreate}>
          ＋ 新建项目
        </button>
      </header>
      <div className="gallery-toolbar">
        <span>{projects.length} 个项目</span>
        <input
          type="search"
          className="project-search gallery-search"
          placeholder="搜索项目…"
          aria-label="搜索项目"
          data-testid="project-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      <div className="project-gallery-grid" data-testid="project-gallery">
        {filtered.map((project) => (
          <article className="project-poster-card" key={project.id}>
            <button
              type="button"
              className="project-item project-poster-select"
              aria-label={`进入项目 ${project.name}`}
              data-project-id={project.id}
              disabled={busyId === project.id}
              onClick={() => onSelect(project.id)}
            >
              <span className="project-poster-media">
                {project.coverVersion ? (
                  <img
                    src={`/api/projects/${project.id}/cover?v=${project.coverVersion}`}
                    alt={`${project.name} 封面`}
                    loading="lazy"
                  />
                ) : (
                  <span className="project-poster-placeholder" aria-hidden="true">
                    <span>{project.name.trim().slice(0, 1) || 'S'}</span>
                    <small>SUBWEB PROJECT</small>
                  </span>
                )}
                <span className="poster-enter">进入项目 →</span>
              </span>
              <span className="project-poster-info">
                <strong>{project.name}</strong>
                <span>
                  {project.lineCount} 行 · {ROLE_LABELS[project.role]}
                </span>
                <time dateTime={new Date(project.updatedAt).toISOString()}>
                  更新于 {new Intl.DateTimeFormat('zh-CN', {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  }).format(project.updatedAt)}
                </time>
              </span>
            </button>
            <div className="project-poster-actions">
              {project.role === 'owner' && (
                <button type="button" className="btn" onClick={() => setCoverProject(project)}>
                  设置封面
                </button>
              )}
              {project.role === 'owner' && (
                <button
                  type="button"
                  className="btn danger"
                  aria-label={`删除项目 ${project.name}`}
                  data-testid={`delete-project-${project.id}`}
                  disabled={busyId === project.id}
                  onClick={() => {
                    if (!window.confirm(`确定永久删除项目「${project.name}」及其字幕、字体和媒体吗？`)) return;
                    setBusyId(project.id);
                    setError('');
                    void onDelete(project.id)
                      .catch((reason: unknown) =>
                        setError(reason instanceof Error ? reason.message : '删除项目失败'),
                      )
                      .finally(() => setBusyId(null));
                  }}
                >
                  删除
                </button>
              )}
            </div>
          </article>
        ))}
        {projects.length === 0 && (
          <button type="button" className="gallery-empty" onClick={onCreate}>
            <span>＋</span>
            <strong>创建第一个项目</strong>
            <small>导入已经打好时间轴的 ASS 工作稿</small>
          </button>
        )}
        {projects.length > 0 && filtered.length === 0 && (
          <p className="hint">没有匹配「{query}」的项目。</p>
        )}
      </div>
      {coverProject && (
        <CoverDialog
          project={coverProject}
          onClose={() => setCoverProject(null)}
          onSaved={onRefresh}
        />
      )}
    </div>
  );
}
