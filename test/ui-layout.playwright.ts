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
 * ## 断言分两层
 *
 * 几何层：元素边界、实际列宽、自身内容宽 vs 可视宽——回答「有没有被裁掉」。
 * 语义层：标签文本、指标数量契约、可见性、列数区间、内容可达——
 * 回答「排得对不对」。只有几何层的话，隐藏指标或列数不合理但仍不越界都会蒙混过关。
 *
 * ## 浏览器端代码为什么是字符串
 *
 * tsx / esbuild 的 keepNames 会给函数插 __name(...) 辅助调用，
 * 而 page.evaluate(fn) 把函数源码搬进浏览器上下文执行——那里没有 __name。
 * 写成字符串可以原样送进浏览器，不受转译影响。
 * 同样的理由：仓库的 test tsconfig 不带 DOM lib，函数形式里的 document 也会报 TS2584。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const distRoot = path.join(repoRoot, 'dist');

/**
 * mock 后端（src/lib/mock.ts）约定的固定契约。
 * 语义断言锚定这些值，而不是随手写死一个数字。
 */
const MOCK_SOURCE_ROOT = 'D:\\资料库\\主目录';
const MOCK_TARGET_ROOT = 'E:\\备份仓\\每日快照';

/** 进度面板渲染的指标标签，顺序与 ProgressPanel.tsx 一致。 */
const EXPECTED_METRIC_LABELS = [
  '文件总数',
  '需写入',
  '待删除',
  '已传输',
  '写入速度',
  '已用时',
  '预计剩余',
];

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
  metrics: Array<{
    label: string;
    text: string;
    left: number;
    right: number;
    width: number;
    top: number;
    visible: boolean;
    hiddenByCss: boolean;
  }>;
  metricGridColumns: string;
  metricGridWidth: number;
  metricGridLeft: number;
  metricGridRight: number;
  banners: Array<{ text: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
  diagnosticsButtons: Array<{
    text: string;
    left: number;
    right: number;
    visible: boolean;
    disabled: boolean;
    hiddenByCss: boolean;
  }>;
  overflowing: Array<{ selector: string; scrollWidth: number; clientWidth: number }>;
  planTitleVisible: boolean;
  planGroupCount: number;
  sourcePath: string;
  targetPath: string;
}

/** Browser-side measurement, sent as a string so it runs untransformed in the page. */
const MEASURE_FN = String.raw`
(() => {
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, width: r.width };
  };
  const isHidden = (el) => {
    const style = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) <= 0.01 || r.width <= 0 || r.height <= 0;
  };
  const metrics = Array.from(document.querySelectorAll('.metric')).map((el) => {
    const r = el.getBoundingClientRect();
    const labelEl = el.querySelector('.metric-label');
    const hidden = isHidden(el);
    return {
      label: labelEl ? labelEl.textContent.trim() : '',
      text: (el.textContent || '').trim(),
      left: r.left, right: r.right, width: r.width, top: r.top,
      visible: !hidden,
      hiddenByCss: hidden
    };
  });
  const banners = Array.from(document.querySelectorAll('.banner-text')).map((el) => {
    const r = el.getBoundingClientRect();
    return { text: (el.textContent || '').trim().slice(0, 40), left: r.left, right: r.right, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
  });
  const diagnosticsButtons = Array.from(document.querySelectorAll('.media-diagnostics-actions .btn')).map((el) => {
    const r = el.getBoundingClientRect();
    const hidden = isHidden(el);
    return {
      text: (el.textContent || '').trim().slice(0, 30),
      left: r.left, right: r.right,
      visible: !hidden,
      disabled: el.disabled === true,
      hiddenByCss: hidden
    };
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
  const gridBox = grid ? grid.getBoundingClientRect() : null;
  const titles = Array.from(document.querySelectorAll('.section-title'));
  const planTitle = titles.find((n) => n.textContent.trim() === '备份计划');
  const fields = Array.from(document.querySelectorAll('.path-field'));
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
    metricGridWidth: gridBox ? gridBox.width : -1,
    metricGridLeft: gridBox ? gridBox.left : -1,
    metricGridRight: gridBox ? gridBox.right : -1,
    banners: banners,
    diagnosticsButtons: diagnosticsButtons,
    overflowing: overflowing,
    planTitleVisible: !!planTitle && !isHidden(planTitle),
    planGroupCount: document.querySelectorAll('.plan-group').length,
    sourcePath: fields.length > 0 ? fields[0].value : '',
    targetPath: fields.length > 1 ? fields[1].value : ''
  };
})()
`;

async function measure(page: Page): Promise<LayoutFacts> {
  return (await page.evaluate(MEASURE_FN)) as LayoutFacts;
}

/**
 * 浏览器端检查表达式。
 *
 * 写成 String.raw 模板而不是函数：仓库的 test tsconfig 不带 DOM lib，
 * 函数形式里的 document 会直接报 TS2584。
 *
 * 也不能直接当 page.evaluate / page.waitForFunction 的函数参数传：
 * Playwright 对字符串按「表达式」求值，箭头函数表达式求值结果是函数对象，
 * 永远为真，于是立刻返回——等于没等。
 * 所以下面这些只是「源代码」，由 waitUntil 用 new Function 现场构造真正的函数。
 */
const CHECK_SOURCE_PATH = String.raw`
(expected) => {
  const fields = document.querySelectorAll('.path-field');
  return fields.length > 0 && fields[0].value === expected;
}`;

const CHECK_TARGET_PATH = String.raw`
(expected) => {
  const fields = document.querySelectorAll('.path-field');
  return fields.length > 1 && fields[1].value === expected;
}`;

const CHECK_PLAN = String.raw`
() => {
  const titles = Array.from(document.querySelectorAll('.section-title'));
  const plan = titles.some((n) => n.textContent.trim() === '备份计划');
  return plan && document.querySelectorAll('.metric').length > 0;
}`;

/** 启动骨架已被 React 挂载后移除 */
const CHECK_BOOT_REMOVED = String.raw`
() => !document.getElementById('boot')`;

/**
 * 轮询等待某个浏览器端条件成立。
 *
 * 用 page.evaluate 反复求值，而不是 waitForFunction：
 * waitForFunction 收字符串时按表达式求值，箭头函数表达式永远为真，会假通过。
 * 页面端的函数用 new Function 从字符串现场构造——这样既能传参，
 * 又不必让 TypeScript 看到 document（test tsconfig 不带 DOM lib）。
 * 超时直接抛错：前置条件不满足时继续跑后续断言，
 * 只会把「驱动失败」伪装成「布局有问题」。
 */
async function waitUntil(
  page: Page,
  expression: string,
  arg: unknown,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = (await page.evaluate(
      ({ source, value }: { source: string; value: unknown }) => {
        const fn = new Function('return ' + source.trim())() as (v: unknown) => boolean;
        return fn(value);
      },
      { source: expression, value: arg },
    )) as boolean;
    if (ok) return;
    if (Date.now() > deadline) {
      throw new Error('等待超时（' + timeoutMs + 'ms）：' + description);
    }
    await page.waitForTimeout(50);
  }
}

/**
 * 把界面驱动到「已生成备份计划、进度指标已渲染」的状态。
 *
 * 关键：等可观测状态，不用固定睡眠。
 *  - 选完目录后，路径输入框的值必须等于 mock 后端返回的路径；
 *  - 计划生成后，「备份计划」标题与指标网格必须出现。
 */
async function driveToPlan(page: Page): Promise<void> {
  const browseButtons = page.locator('.path-field-row button, .path-field-row .btn');
  const count = await browseButtons.count();
  if (count < 2) {
    throw new Error('目录选择按钮数量异常，期望至少 2 个，实际 ' + count);
  }

  await browseButtons.nth(0).click();
  await waitUntil(page, CHECK_SOURCE_PATH, MOCK_SOURCE_ROOT, 15000, '源目录输入框未出现 mock 返回的路径');

  await browseButtons.nth(1).click();
  await waitUntil(page, CHECK_TARGET_PATH, MOCK_TARGET_ROOT, 15000, '目标目录输入框未出现 mock 返回的路径');

  await waitUntil(page, CHECK_PLAN, undefined, 20000, '「备份计划」标题与进度指标未出现');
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

    await test('应用加载：无脚本错误，启动骨架已移除', async () => {
      assert.deepEqual(pageErrors, [], '页面不应有未捕获的脚本错误');
      // 骨架由 React 挂载后异步移除：等可观测状态，别用「刚好已经移除」赌时序。
      await waitUntil(page, CHECK_BOOT_REMOVED, undefined, 15000, '启动骨架未被移除');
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

    await test('语义层：指标标签齐全、数量符合契约、且未被 CSS 隐藏绕过', async () => {
      const facts = await measure(page);
      assert.equal(
        facts.metrics.length,
        EXPECTED_METRIC_LABELS.length,
        '指标数量应与面板契约一致，期望 ' + EXPECTED_METRIC_LABELS.length + ' 个，实际 ' + facts.metrics.length + ' 个',
      );
      const labels = facts.metrics.map((m) => m.label);
      for (const expected of EXPECTED_METRIC_LABELS) {
        assert.ok(labels.includes(expected), '缺少指标「' + expected + '」，实际有：' + labels.join('、'));
      }
      for (const metric of facts.metrics) {
        assert.ok(
          !metric.hiddenByCss,
          '指标「' + metric.label + '」被 CSS 隐藏（display:none / visibility:hidden / opacity:0 / 零尺寸），不得靠藏起来规避边界检查',
        );
        assert.ok(metric.text.length > 0, '指标「' + metric.label + '」没有可见文本');
      }
    });

    await test('语义层：指标网格列数在合理区间，且每列不超网格宽', async () => {
      const facts = await measure(page);
      const cols = facts.metricGridColumns.split(' ').filter(Boolean);
      assert.ok(cols.length > 0, '必须拿到指标网格的实际列宽');
      assert.ok(
        cols.length <= EXPECTED_METRIC_LABELS.length,
        '指标网格列数 ' + cols.length + ' 超过指标总数 ' + EXPECTED_METRIC_LABELS.length + '（不应出现空列）',
      );
      for (const col of cols) {
        const px = Number.parseFloat(col);
        assert.ok(Number.isFinite(px), '无法解析列宽：' + col);
        assert.ok(px <= facts.metricGridWidth + 1, '列宽 ' + px + ' 超过网格宽 ' + facts.metricGridWidth);
        assert.ok(px > 0, '列宽必须为正：' + col);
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
      assert.ok(facts.diagnosticsButtons.length > 0, '未找到诊断操作按钮，无法验证换行');
      for (const button of facts.diagnosticsButtons) {
        assert.ok(button.visible, '诊断按钮「' + button.text + '」不可见');
        assert.ok(
          !button.hiddenByCss,
          '诊断按钮「' + button.text + '」被 CSS 隐藏，不得靠藏起来规避边界检查',
        );
        assert.ok(
          button.right <= facts.viewportWidth + 1,
          '诊断按钮「' + button.text + '」右边界 ' + button.right + ' 超出视口 ' + facts.viewportWidth,
        );
        assert.ok(button.left >= -1, '诊断按钮「' + button.text + '」左边界越出视口');
      }
    });

    await test('语义层：计划已生成，路径与 mock 契约一致', async () => {
      const facts = await measure(page);
      assert.ok(facts.planTitleVisible, '「备份计划」标题未出现，计划尚未生成');
      assert.ok(facts.planGroupCount > 0, '计划分组数量为 0，视为未生成计划');
      assert.equal(facts.sourcePath, MOCK_SOURCE_ROOT, '源目录显示值与 mock 返回值不一致');
      assert.equal(facts.targetPath, MOCK_TARGET_ROOT, '目标目录显示值与 mock 返回值不一致');
    });

    await test('最大化后还原：右栏与分隔条仍然可见且不越界', async () => {
      await page.setViewportSize({ width: 1320, height: 860 });
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.setViewportSize({ width: 1320, height: 860 });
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
