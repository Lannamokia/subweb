/**
 * 编辑框与格式按钮之间的桥：B/I/U/S/颜色/字体按钮操作 override tags。
 */
export interface EditBoxApi {
  /** 用 override block 包裹当前选区，如 {\b1}…{\b0} */
  wrapSelection(open: string, close: string): void;
  /** 在光标处插入文本（如原文） */
  insertAtCursor(text: string): void;
  focus(): void;
}

let api: EditBoxApi | null = null;

export function registerEditBoxApi(a: EditBoxApi | null): void {
  api = a;
}

export function getEditBoxApi(): EditBoxApi | null {
  return api;
}
