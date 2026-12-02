import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createRunner } from './harness';

const runner = createRunner({ label: '右栏窄栏适配契约', indent: '', stack: true, errorStream: true });

const repoFile = (...parts: string[]) => path.join(process.cwd(), ...parts);

/**
 * 取出样式表里某个选择器的规则体。
 *
 * 只认「选择器后面紧跟 {」的那一处，因此 .metric 不会命中 .metric-value，
 * .media-diagnostics 也不会命中 .media-diagnostics-actions。
 */
function cssBlock(css: string, selector: string): string {
  let from = 0;
  for (;;) {
    const idx = css.indexOf(selector, from);
    if (idx < 0) throw new Error('样式表里找不到规则：' + selector);
    let cursor = idx + selector.length;
    while (cursor < css.length && /\s/.test(css[cursor])) cursor += 1;
    if (css[cursor] === '{') {
      const end = css.indexOf('}', cursor);
      if (end < 0) throw new Error('规则没有闭合：' + selector);
      return css.slice(cursor + 1, end);
    }
    from = idx + 1;
  }
}

async function readCss(...parts: string[]): Promise<string> {
  return fs.readFile(repoFile(...parts), 'utf8');
}

async function main(): Promise<void> {
  console.log('右栏窄栏适配契约（#8）');

  const appCss = await readCss('src', 'styles', 'app.css');
  const diagCss = await readCss('src', 'styles', 'media-diagnostics.css');
  const appTsx = await fs.readFile(repoFile('src', 'App.tsx'), 'utf8');

  await runner.test('指标网格：列宽下限必须随容器收缩，不得回退成固定像素', async () => {
    const body = cssBlock(appCss, '.metric-grid');
    assert.ok(
      /minmax\(min\(100%/.test(body),
      '指标网格必须用 minmax(min(100%, …), 1fr)：固定像素下限在窄栏下会撑出横向裁切',
    );
    assert.ok(
      !/minmax\(\s*\d+px/.test(body),
      '指标网格的列宽下限不得是固定像素（曾为 minmax(104px, 1fr)）',
    );
    const recover = cssBlock(appCss, '.recover-card-grid');
    assert.ok(
      /minmax\(min\(100%/.test(recover),
      '完成摘要卡片的网格同样必须允许收缩',
    );
  });

  await runner.test('指标值与标签：必须能换行，不得再靠 nowrap + ellipsis 截断', async () => {
    const metric = cssBlock(appCss, '.metric');
    assert.ok(/min-width:\s*0/.test(metric), '指标容器必须锁住内容基线（min-width: 0）');
    assert.ok(
      /overflow-wrap:\s*anywhere/.test(metric),
      '指标容器必须允许长内容换行',
    );
    for (const selector of ['.metric-value', '.metric-label']) {
      const body = cssBlock(appCss, selector);
      assert.ok(
        !/text-overflow:\s*ellipsis/.test(body),
        selector + ' 不得再使用 text-overflow: ellipsis',
      );
      assert.ok(
        !/white-space:\s*nowrap/.test(body),
        selector + ' 不得再使用 white-space: nowrap',
      );
    }
  });

  await runner.test('横幅正文：必须可收缩并换行', async () => {
    const body = cssBlock(appCss, '.banner-text');
    assert.ok(/flex:\s*1 1 auto/.test(body), '横幅正文必须参与收缩（flex: 1 1 auto）');
    assert.ok(/min-width:\s*0/.test(body), '横幅正文必须允许收缩（min-width: 0）');
    assert.ok(
      /overflow-wrap:\s*anywhere/.test(body),
      '横幅正文必须允许换行（overflow-wrap: anywhere）',
    );
  });

  await runner.test('介质诊断区：栅格与按钮组必须能在窄栏下重排', async () => {
    const panel = cssBlock(diagCss, '.media-diagnostics');
    assert.ok(
      /grid-template-columns:\s*minmax\(0,\s*1fr\)/.test(panel),
      '诊断区栅格必须锁住内容基线（minmax(0, 1fr)）',
    );
    const actions = cssBlock(diagCss, '.media-diagnostics-actions');
    assert.ok(/flex-wrap:\s*wrap/.test(actions), '诊断操作按钮组必须允许换行');
    const button = cssBlock(diagCss, '.media-diagnostics .btn');
    assert.ok(/min-inline-size:\s*0/.test(button), '诊断按钮不得有最小宽度');
    assert.ok(
      /max-inline-size:\s*100%/.test(button),
      '诊断按钮宽度不得超过容器（max-inline-size: 100%）',
    );
    assert.ok(
      /white-space:\s*normal/.test(button),
      '诊断按钮文字必须允许换行',
    );
  });

  await runner.test('能力矩阵：列多时靠自身滚动访问，不得撑宽右栏', async () => {
    const table = cssBlock(diagCss, '.media-capability-table');
    assert.ok(/max-inline-size:\s*100%/.test(table), '能力矩阵宽度不得超过容器');
    assert.ok(/overflow:\s*auto/.test(table), '能力矩阵必须能自身滚动');
  });

  await runner.test('右栏正文：必须存在纵向滚动入口，overflow:hidden 才不会吃掉内容', async () => {
    const scroll = cssBlock(appCss, '.pane-body-scroll');
    assert.ok(/overflow-y:\s*auto/.test(scroll), '滚动容器必须可纵向滚动');
    const pane = cssBlock(appCss, '.pane');
    assert.ok(/min-width:\s*0/.test(pane), '右栏面板必须锁住内容基线（min-width: 0）');
    assert.ok(
      appTsx.includes('pane pane-right'),
      '右栏容器必须仍然是 pane pane-right',
    );
    assert.ok(
      /pane pane-right[\s\S]{0,400}pane-body-scroll/.test(appTsx),
      '右栏正文必须挂上 pane-body-scroll，否则 overflow: hidden 会让底部内容不可达',
    );
  });

  console.log(runner.summary());
  if (runner.failed > 0) process.exitCode = 1;
}

void main();
