/**
 * 内联 SVG 图标（16×16），不依赖外部资源/CDN。
 */
import type { ReactElement } from 'react';

const paths: Record<string, ReactElement> = {
  new: (
    <>
      <path d="M3 1h7l3 3v11H3z" fill="#fff" stroke="#555" />
      <path d="M10 1v3h3" fill="none" stroke="#555" />
      <path d="M5 8h6M5 11h6" stroke="#3b78c3" />
    </>
  ),
  save: (
    <>
      <path d="M2 2h10l2 2v10H2z" fill="#7fb2e5" stroke="#3a6ea8" />
      <path d="M5 2h6v4H5z" fill="#fff" stroke="#3a6ea8" />
      <path d="M4 9h8v5H4z" fill="#fff" stroke="#3a6ea8" />
    </>
  ),
  export: (
    <>
      <path d="M3 1h7l3 3v11H3z" fill="#fff" stroke="#555" />
      <path d="M8 12V5M5.5 8.5 8 11l2.5-2.5" stroke="#15803d" fill="none" strokeWidth="1.4" />
    </>
  ),
  undo: <path d="M6 4 2.5 7.5 6 11M3 7.5h7a4 4 0 0 1 0 8h-2" fill="none" stroke="#555" strokeWidth="1.5" />,
  redo: <path d="M10 4l3.5 3.5L10 11M13 7.5H6a4 4 0 0 0 0 8h2" fill="none" stroke="#555" strokeWidth="1.5" />,
  copy: (
    <>
      <path d="M5 5h8v9H5z" fill="#fff" stroke="#555" />
      <path d="M3 11V2h8" fill="none" stroke="#555" />
    </>
  ),
  paste: (
    <>
      <path d="M4 3h8v12H4z" fill="#fff" stroke="#555" />
      <path d="M6 1h4v4H6z" fill="#d9d9d9" stroke="#555" />
      <path d="M6 8h4M6 11h4" stroke="#3b78c3" />
    </>
  ),
  find: (
    <>
      <circle cx="7" cy="7" r="4.5" fill="none" stroke="#555" strokeWidth="1.5" />
      <path d="m10.5 10.5 4 4" stroke="#555" strokeWidth="1.5" />
    </>
  ),
  replace: (
    <>
      <circle cx="6" cy="6" r="4" fill="none" stroke="#555" strokeWidth="1.4" />
      <path d="m9 9 5 5M11 12h3v-3" fill="none" stroke="#b45309" strokeWidth="1.4" />
    </>
  ),
  insertAfter: (
    <>
      <path d="M2 5h12M2 11h12" stroke="#999" />
      <path d="M8 7v6M5 10l3 3 3-3" stroke="#15803d" fill="none" strokeWidth="1.4" />
    </>
  ),
  insertBefore: (
    <>
      <path d="M2 5h12M2 11h12" stroke="#999" />
      <path d="M8 9V3M5 6l3-3 3 3" stroke="#15803d" fill="none" strokeWidth="1.4" />
    </>
  ),
  duplicate: (
    <>
      <path d="M5 5h8v9H5z" fill="#fff" stroke="#555" />
      <path d="M3 11V2h8" fill="none" stroke="#555" />
      <path d="M9 8v4M7 10h4" stroke="#15803d" strokeWidth="1.3" />
    </>
  ),
  duplicateCN: (
    <>
      <path d="M5 5h8v9H5z" fill="#fff" stroke="#555" />
      <path d="M3 11V2h8" fill="none" stroke="#555" />
      <text x="6" y="12.5" fontSize="7" fill="#c0392b">中</text>
    </>
  ),
  duplicateForeign: (
    <>
      <path d="M5 5h8v9H5z" fill="#fff" stroke="#555" />
      <path d="M3 11V2h8" fill="none" stroke="#555" />
      <text x="6.2" y="12.5" fontSize="7" fill="#1d4ed8">あ</text>
    </>
  ),
  completePairs: (
    <>
      <path d="M2 5h7v8H2z" fill="#fff" stroke="#555" />
      <path d="M7 3h7v8H7z" fill="#fff" stroke="#555" />
      <text x="3" y="12" fontSize="7" fill="#c0392b">中</text>
      <text x="9.2" y="10" fontSize="6.5" fill="#1d4ed8">あ</text>
      <path d="M5.5 10.5h5" stroke="#15803d" strokeWidth="1.1" />
    </>
  ),
  split: (
    <>
      <path d="M2 8h12" stroke="#555" />
      <path d="M8 2v4M8 10v4M6 4l2 2 2-2M6 12l2-2 2 2" stroke="#b45309" fill="none" strokeWidth="1.3" />
    </>
  ),
  join: (
    <>
      <path d="M2 5h12M2 11h12" stroke="#555" />
      <path d="M8 7v2" stroke="#15803d" strokeWidth="1.6" />
    </>
  ),
  delete: (
    <>
      <path d="M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10" fill="none" stroke="#c0392b" strokeWidth="1.3" />
      <path d="M6.5 6.5v5M9.5 6.5v5" stroke="#c0392b" />
    </>
  ),
  play: <path d="M5 3l8 5-8 5z" fill="#15803d" />,
  pause: <path d="M4 3h3v10H4zM9 3h3v10H9z" fill="#b45309" />,
  stop: <path d="M4 4h8v8H4z" fill="#c0392b" />,
  speaker: (
    <>
      <path d="M2 6v4h3l4 3V3L5 6z" fill="#555" />
      <path d="M11 5a4.5 4.5 0 0 1 0 6M12.5 3a7 7 0 0 1 0 10" fill="none" stroke="#555" />
    </>
  ),
  spectrum: (
    <>
      <path d="M2 13V8M5 13V4M8 13V6M11 13V2M14 13V9" stroke="#7c3aed" strokeWidth="1.6" />
    </>
  ),
  history: (
    <>
      <circle cx="8" cy="8" r="6" fill="none" stroke="#555" strokeWidth="1.4" />
      <path d="M8 4.5V8l2.5 2" fill="none" stroke="#555" strokeWidth="1.4" />
    </>
  ),
  keyframe: (
    <>
      <path d="M2 12 8 3l6 9z" fill="none" stroke="#db2777" strokeWidth="1.4" />
    </>
  ),
  help: (
    <>
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="#555" strokeWidth="1.3" />
      <text x="5.6" y="11.5" fontSize="9" fill="#555">?</text>
    </>
  ),
  conflict: (
    <>
      <path d="M8 2 1.5 13.5h13z" fill="#fee2e2" stroke="#dc2626" />
      <path d="M8 6v4M8 11.5v.5" stroke="#dc2626" strokeWidth="1.5" />
    </>
  ),
};

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {paths[name] ?? <rect x="2" y="2" width="12" height="12" fill="none" stroke="#999" />}
    </svg>
  );
}
