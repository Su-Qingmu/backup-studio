import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type Server } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 右栏与分栏的真实布局自动化（Issue #8 / #4）。
 *
 * ## 为什么是 Playwright 而不是断言 CSS
 *
 * 断言样式表文本只能证明「有人没把某条声明删掉」，证明不了：
 *  - 指标网格在给定宽度下到底排了几列；
 *  - 某个元素的右边界是不是真的越出了右栏；
 *  - 最大化→还原之后右栏是不是还在视口里；
 *  - 拖拽分隔条之后两栏宽度是不是还守恒。
 *
 * 这些只有把真实渲染结果量出来才能回答。所以这里起一个 Chromium，
 * 加载真实构建产物，用真实 DOM 几何做断言。
 *
 * ## 浏览器端代码为什么是字符串
 *
 * tsx / esbuild 的 keepNames 会给函数插 __name(...) 辅助调用，
 * 而 page.evaluate(fn) 把函数源码搬进浏览器上下文执行——那里没有 __name。
 * 写成字符串可以原样送进浏览器，不受转译影响。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const distRoot = path.join(repoRoot, 'dist');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log('  PASS  ' + name);
  } catch (err) {
    failed += 1;
    const message = err instanceof Error ? err.message : String(err);
    failures.push(name + '：' + message);
    console.log('  FAIL  ' + name);
    console.log('        ' + message);
  }
}

/** 起一个零依赖静态服务器，伺服 dist/。 */
async function startStaticServer(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const raw = (req.url ?? '/').split('?')[0];
    const rel = decodeURIComponent(raw === '/' ? '/index.html' : raw);
    const file = path.join(distRoot, rel);
    if (!file.startsWith(distRoot)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    void stat(file)
      .then((info) => {
        if (!info.isFile()) {
          res.writeHead(404).end('not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        void readFile(file).then((buf) => res.end(buf));
      })
      .catch(() => res.writeHead(404).end('not found'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, url: 'http://127.0.0.1:' + port + '/index.html' };
}

interface LayoutFacts {
  viewportWidth: number;
  viewportHeight: number;
  bodyScrollWidth: number;
  documentScrollWidth: number;
  appWidth: number;
  workspaceColumns: string;
  leftPane: { left: number; right: number; width: number } | null;
  rightPane: { left: number; right: number; width: number } | null;
  splitter: { left: number; right: number; width: number } | null;
  metrics: Array<{ label: string; left: number; right: number; width: number; top: number; visible: boolean }>;
  metricGridColumns: string;
  metricGridWidth: number;
  banners: Array<{ text: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
  diagnosticsButtons: Array<{ text: string; left: number; right: number; visible: boolean }>;
  overflowing: Array<{ selector: string; scrollWidth: number; clientWidth: number }>;
}


/** Browser-side measurement function, sent as a string so it runs untransformed in the page. */
const MEASURE_FN = String.raw`
(() => {
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, width: r.width };
  };
  const metrics = Array.from(document.querySelectorAll('.metric')).map((el) => {
    const r = el.getBoundingClientRect();
    const label = el.querySelector('.metric-label');
    const style = getComputedStyle(el);
    const visible = r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.01;
    return { label: label ? label.textContent.trim() : '', left: r.left, right: r.right, width: r.width, top: r.top, visible: visible };
  });
  const banners = Array.from(document.querySelectorAll('.banner-text')).map((el) => {
    const r = el.getBoundingClientRect();
    return { text: (el.textContent || '').trim().slice(0, 40), left: r.left, right: r.right, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
  });
  const diagnosticsButtons = Array.from(document.querySelectorAll('.media-diagnostics-actions .btn')).map((el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return { text: (el.textContent || '').trim().slice(0, 30), left: r.left, right: r.right, visible: r.width > 0 && r.height > 0 && style.visibility !== 'hidden' };
  });
  const overflowing = [];
  const candidates = document.querySelectorAll('.app, .workspace, .pane, .pane-body, .metric-grid, .metric, .banner, .media-diagnostics');
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i];
    if (el.scrollWidth > el.clientWidth + 1) {
      overflowing.push({ selector: el.className || el.tagName.toLowerCase(), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
    }
  }
  const grid = document.querySelector('.metric-grid');
  const ws = document.querySelector('.workspace');
  const appEl = document.querySelector('.app');
  return {
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    bodyScrollWidth: document.body.scrollWidth,
    documentScrollWidth: document.documentElement.scrollWidth,
    appWidth: box(appEl) ? box(appEl).width : -1,
    workspaceColumns: ws ? getComputedStyle(ws).gridTemplateColumns : '',
    leftPane: box(document.querySelector('.pane-left')),
    rightPane: box(document.querySelector('.pane-right')),
    splitter: box(document.querySelector('.splitter')),
    metrics: metrics,
    metricGridColumns: grid ? getComputedStyle(grid).gridTemplateColumns : '',
    metricGridWidth: grid ? grid.getBoundingClientRect().width : -1,
    banners: banners,
    diagnosticsButtons: diagnosticsButtons,
    overflowing: overflowing
  };
})()
`;

async function measure(page: Page): Promise<LayoutFacts> {
  return (await page.evaluate(MEASURE_FN)) as LayoutFacts;
}

/** Drive the UI into the state where progress metrics are rendered. */
async function driveToPlan(page: Page): Promise<void> {
  const browseButtons = page.locator('.path-field-row button, .path-field-row .btn');
  const count = await browseButtons.count();
  for (let i = 0; i < count; i += 1) {
    await browseButtons.nth(i).click();
    await page.waitForTimeout(700);
  }
  await page
    .waitForFunction(
      "() => document.querySelectorAll('.metric').length > 0",
      undefined,
      { timeout: 20000 },
    )
    .catch(() => {
      /* continue even without metrics; later assertions report what is missing */
    });
}

async function main(): Promise<void> {
  console.log('右栏与分栏真实布局自动化（#8 / #4）');

  const { server, url } = await startStaticServer();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1320, height: 860 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.app', { timeout: 20000 });
    await page.waitForTimeout(500);

    await test('应用加载：无脚本错误，启动骨架已移除', async () => {
      assert.deepEqual(pageErrors, [], '页面不应有未捕获的脚本错误');
      assert.equal(await page.locator('#boot').count(), 0, '启动骨架必须被移除');
    });

    await test('宽视口：分栏三列成立，右栏完整落在视口内', async () => {
      const facts = await measure(page);
      assert.ok(facts.workspaceColumns.length > 0, '必须拿到 .workspace 的实际列宽');
      const cols = facts.workspaceColumns.split(' ').filter(Boolean);
      assert.equal(cols.length, 3, '分栏必须是三列，实际 ' + facts.workspaceColumns);
      assert.ok(facts.rightPane, '必须存在右栏');
      assert.ok(
        facts.rightPane.right <= facts.viewportWidth + 1,
        '右栏右边界 ' + facts.rightPane.right + ' 超出视口 ' + facts.viewportWidth,
      );
      assert.ok(facts.rightPane.width > 0, '右栏宽度必须为正（不得被排到视口外）');
    });

    await test('宽视口：页面没有横向溢出', async () => {
      const facts = await measure(page);
      assert.ok(
        facts.documentScrollWidth <= facts.viewportWidth + 1,
        '文档横向滚动宽度 ' + facts.documentScrollWidth + ' 超过视口 ' + facts.viewportWidth,
      );
      assert.deepEqual(
        facts.overflowing.map((o) => o.selector),
        [],
        '存在横向溢出的元素：' + JSON.stringify(facts.overflowing),
      );
    });

    await test('窄视口：指标网格重排，所有指标都在右栏可视范围内', async () => {
      await page.setViewportSize({ width: 620, height: 700 });
      await page.waitForTimeout(400);
      await driveToPlan(page);
      const facts = await measure(page);
      if (facts.metrics.length === 0) {
        throw new Error('未渲染出任何 .metric 指标，无法验证窄栏重排');
      }
      for (const metric of facts.metrics) {
        assert.ok(metric.visible, '指标「' + metric.label + '」不可见');
        assert.ok(
          metric.right <= facts.viewportWidth + 1,
          '指标「' + metric.label + '」右边界 ' + metric.right + ' 超出视口 ' + facts.viewportWidth,
        );
        assert.ok(metric.left >= -1, '指标「' + metric.label + '」左边界 ' + metric.left + ' 越出视口');
      }
      if (facts.rightPane) {
        for (const metric of facts.metrics) {
          assert.ok(
            metric.right <= facts.rightPane.right + 1,
            '指标「' + metric.label + '」越出右栏（右边界 ' + metric.right + ' > 右栏 ' + facts.rightPane.right + '）',
          );
        }
      }
    });

    await test('窄视口：指标网格列宽随容器收缩，无横向溢出', async () => {
      const facts = await measure(page);
      const cols = facts.metricGridColumns.split(' ').filter(Boolean);
      assert.ok(cols.length > 0, '必须拿到指标网格的实际列宽');
      for (const col of cols) {
        const px = Number.parseFloat(col);
        assert.ok(Number.isFinite(px), '无法解析列宽：' + col);
        assert.ok(px <= facts.metricGridWidth + 1, '列宽 ' + px + ' 超过网格宽 ' + facts.metricGridWidth);
      }
      const overflowInGrid = facts.overflowing.filter((o) => o.selector.includes('metric'));
      assert.deepEqual(overflowInGrid, [], '指标区域存在横向溢出：' + JSON.stringify(overflowInGrid));
    });

    await test('窄视口：横幅正文可换行，不被裁切', async () => {
      const facts = await measure(page);
      for (const banner of facts.banners) {
        assert.ok(
          banner.scrollWidth <= banner.clientWidth + 1,
          '横幅「' + banner.text + '」内容宽 ' + banner.scrollWidth + ' 超过可视宽 ' + banner.clientWidth,
        );
        assert.ok(
          banner.right <= facts.viewportWidth + 1,
          '横幅「' + banner.text + '」右边界 ' + banner.right + ' 超出视口',
        );
      }
    });

    await test('窄视口：诊断按钮完整换行，全部落在视口内', async () => {
      const facts = await measure(page);
      for (const button of facts.diagnosticsButtons) {
        assert.ok(button.visible, '诊断按钮「' + button.text + '」不可见');
        assert.ok(
          button.right <= facts.viewportWidth + 1,
          '诊断按钮「' + button.text + '」右边界 ' + button.right + ' 超出视口 ' + facts.viewportWidth,
        );
        assert.ok(button.left >= -1, '诊断按钮「' + button.text + '」左边界越出视口');
      }
    });

    await test('最大化后还原：右栏与分隔条仍然可见且不越界', async () => {
      await page.setViewportSize({ width: 1320, height: 860 });
      await page.waitForTimeout(200);
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.waitForTimeout(300);
      await page.setViewportSize({ width: 1320, height: 860 });
      await page.waitForTimeout(400);
      const facts = await measure(page);
      assert.ok(facts.rightPane, '还原后必须仍有右栏');
      assert.ok(
        facts.rightPane.width > 0 && facts.rightPane.right <= facts.viewportWidth + 1,
        '还原后右栏异常：' + JSON.stringify(facts.rightPane) + '，视口 ' + facts.viewportWidth,
      );
      assert.ok(facts.splitter, '还原后必须仍有分隔条');
      assert.ok(
        facts.splitter.width > 0 && facts.splitter.right <= facts.viewportWidth + 1,
        '还原后分隔条异常：' + JSON.stringify(facts.splitter),
      );
      assert.ok(
        facts.documentScrollWidth <= facts.viewportWidth + 1,
        '还原后出现横向溢出：文档宽 ' + facts.documentScrollWidth + ' > 视口 ' + facts.viewportWidth,
      );
    });

    await test('拖拽分隔条后两栏宽度守恒，右栏不被推出视口', async () => {
      const splitter = page.locator('.splitter');
      const box = await splitter.boundingBox();
      assert.ok(box, '必须拿到分隔条位置');
      const before = await measure(page);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + 120, box.y + box.height / 2, { steps: 12 });
      await page.mouse.up();
      await page.waitForTimeout(400);
      const after = await measure(page);
      assert.ok(after.leftPane && after.rightPane, '拖拽后两栏都必须存在');
      assert.ok(
        after.rightPane.right <= after.viewportWidth + 1,
        '拖拽后右栏越界：' + JSON.stringify(after.rightPane) + '，视口 ' + after.viewportWidth,
      );
      assert.ok(
        after.leftPane.width > 0 && after.rightPane.width > 0,
        '拖拽后栏宽必须为正：' + JSON.stringify(after.leftPane) + ' / ' + JSON.stringify(after.rightPane),
      );
      assert.ok(
        Math.abs(after.leftPane.width - (before.leftPane?.width ?? 0)) > 1,
        '拖拽必须真的改变左栏宽度（否则测试没有触达交互）',
      );
    });

    await test('收起右栏后仍留有可见的展开入口', async () => {
      const splitter = page.locator('.splitter');
      const box = await splitter.boundingBox();
      assert.ok(box, '必须拿到分隔条位置');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + 700, box.y + box.height / 2, { steps: 16 });
      await page.mouse.up();
      await page.waitForTimeout(500);
      const expand = page.locator('.splitter-expand');
      const expandCount = await expand.count();
      if (expandCount === 0) {
        const facts = await measure(page);
        const ratio =
          facts.leftPane && facts.rightPane
            ? facts.leftPane.width / (facts.leftPane.width + facts.rightPane.width)
            : 0;
        throw new Error(
          '拖拽后左栏占比 ' + ratio.toFixed(3) + ' 未越过收起阈值，右栏未进入收起态（未出现展开入口）',
        );
      }
      assert.equal(expandCount, 1, '收起态必须渲染展开入口');
      assert.ok(await expand.isVisible(), '收起态的展开入口必须可见');
    });
  } finally {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('\n通过 ' + passed + '，失败 ' + failed);
  if (failed > 0) {
    console.log('失败明细：');
    for (const line of failures) console.log('  - ' + line);
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});