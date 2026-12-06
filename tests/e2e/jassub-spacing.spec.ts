import { expect, test, type Page } from '@playwright/test';
import { defaultStyleTemplate } from '../../src/utils/assColor';
import type { AssStyle, ProjectMeta, SubtitleLine } from '../../src/types';

const meta: ProjectMeta = {
  id: 'spacing-test',
  name: 'spacing-test',
  chineseStyle: 'Default',
  foreignStyle: 'Default',
  scriptInfo: { PlayResX: '1920', PlayResY: '1080', WrapStyle: '2' },
  extraSections: [],
  createdBy: 'test',
};

const line: SubtitleLine = {
  id: 'line-1',
  comment: false,
  layer: 0,
  startMs: 0,
  endMs: 10_000,
  style: 'Default',
  actor: '',
  marginL: 0,
  marginR: 0,
  marginV: 0,
  effect: '',
  text: '{\\an7\\pos(100,100)}HHHHHHHH',
  version: 1,
  updatedBy: 'test',
  updatedAt: 0,
};

async function renderedWidth(page: Page, spacing: number): Promise<number> {
  const style = {
    ...defaultStyleTemplate('Default'),
    fontsize: 100,
    outline: 0,
    spacing,
  };
  await page.evaluate(
    (project) =>
      (
        window as unknown as {
          __subwebJassub: {
            setProject(
              meta: ProjectMeta,
              styles: AssStyle[],
              lines: SubtitleLine[],
            ): Promise<void>;
          };
        }
      ).__subwebJassub.setProject(project.meta, project.styles, project.lines),
    { meta, styles: [style], lines: [line] },
  );
  const white = await page.evaluate(async () => {
    const result = await (
      window as unknown as {
        __subwebJassub: {
          measure(timeMs: number): Promise<{ white: { x0: number; x1: number } }>;
        };
      }
    ).__subwebJassub.measure(0);
    return result.white;
  });
  return white.x1 - white.x0 + 1;
}

test('样式负字距通过 libass 实际缩小渲染宽度，正值保持生效', async ({ page }) => {
  await page.goto('/?jassub-test=1', { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => (window as unknown as { __subwebJassub?: { ready: boolean } }).__subwebJassub?.ready,
    { timeout: 30_000 },
  );

  const normal = await renderedWidth(page, 0);
  const tight = await renderedWidth(page, -10);
  const tighter = await renderedWidth(page, -40);
  const loose = await renderedWidth(page, 10);

  expect(tight).toBeLessThan(normal - 15);
  expect(tighter).toBeLessThan(tight - 50);
  expect(loose).toBeGreaterThan(normal + 15);
});
