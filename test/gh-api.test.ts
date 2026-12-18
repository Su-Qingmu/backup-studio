import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRunner } from './harness';

const runner = createRunner({ label: '结果' });

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  await runner.test(name, fn);
}

interface GhApiModule {
  resolveTargetUrl(pathArg: string): string | null;
  run(
    argv: string[],
    deps: {
      readToken: () => string | null;
      fetch: (url: string, options: Record<string, unknown>) => Promise<unknown>;
      log: (message: string) => void;
      error: (message: string) => void;
    }
  ): Promise<number>;
}

async function loadGhApi(): Promise<GhApiModule> {
  const script = path.resolve(
    __dirname,
    '..',
    '.agents/skills/github-pr-lifecycle/scripts/gh-api.mjs'
  );
  return (await import(pathToFileURL(script).href)) as GhApiModule;
}

const FAKE_TOKEN = 'fake-token-for-test';

function makeDeps(responseStatus = 200) {
  const calls = { readToken: 0, fetch: [] as Array<{ url: string; options: Record<string, unknown> }> };
  const deps = {
    readToken: () => {
      calls.readToken += 1;
      return FAKE_TOKEN;
    },
    fetch: async (url: string, options: Record<string, unknown>) => {
      calls.fetch.push({ url, options });
      return {
        ok: responseStatus >= 200 && responseStatus < 300,
        status: responseStatus,
        statusText: '',
        text: async () => '{"ok":true}',
      };
    },
    log: () => undefined,
    error: () => undefined,
  };
  return { calls, deps };
}

async function main() {
  const ghApi = await loadGhApi();

  await test('相对路径拼到 api.github.com', () => {
    assert.equal(
      ghApi.resolveTargetUrl('repos/Su-Qingmu/backup-studio/pulls/16'),
      'https://api.github.com/repos/Su-Qingmu/backup-studio/pulls/16'
    );
    assert.equal(
      ghApi.resolveTargetUrl('/repos/Su-Qingmu/backup-studio'),
      'https://api.github.com/repos/Su-Qingmu/backup-studio'
    );
  });

  await test('合法完整 URL 放行（含显式 443）', () => {
    assert.equal(
      ghApi.resolveTargetUrl('https://api.github.com/repos/a/b'),
      'https://api.github.com/repos/a/b'
    );
    assert.equal(
      ghApi.resolveTargetUrl('https://api.github.com:443/repos/a/b'),
      'https://api.github.com/repos/a/b'
    );
  });

  await test('非法目标一律拒绝：HTTP、其他主机、子域伪装、非默认端口、userinfo、协议相对', () => {
    for (const bad of [
      'http://api.github.com/repos/a/b',
      'http://untrusted.invalid/collect',
      'https://untrusted.invalid/collect',
      'https://api.github.com.untrusted.invalid/collect',
      'https://github.com/repos/a/b',
      'https://api.github.com:8443/repos/a/b',
      'https://user:pass@api.github.com/repos/a/b',
      '//untrusted.invalid/collect',
      'ftp://api.github.com/repos/a/b',
    ]) {
      assert.equal(ghApi.resolveTargetUrl(bad), null, bad);
    }
  });

  await test('非法 URL 在读凭据前拒绝：不读凭据、不 fetch、退出码 5', async () => {
    const { calls, deps } = makeDeps();
    const code = await ghApi.run(['get', 'http://untrusted.invalid/collect'], deps);
    assert.equal(code, 5);
    assert.equal(calls.readToken, 0);
    assert.equal(calls.fetch.length, 0);
  });

  await test('合法请求携带假令牌且不跟随重定向', async () => {
    const { calls, deps } = makeDeps();
    const code = await ghApi.run(['get', 'repos/Su-Qingmu/backup-studio'], deps);
    assert.equal(code, 0);
    assert.equal(calls.readToken, 1);
    assert.equal(calls.fetch.length, 1);
    assert.equal(calls.fetch[0].url, 'https://api.github.com/repos/Su-Qingmu/backup-studio');
    assert.equal(calls.fetch[0].options.redirect, 'manual');
    const headers = calls.fetch[0].options.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  });

  await test('重定向响应不跟随，返回 HTTP 错误码 4', async () => {
    const { calls, deps } = makeDeps(302);
    const code = await ghApi.run(['get', 'repos/old/name'], deps);
    assert.equal(code, 4);
    assert.equal(calls.fetch.length, 1);
  });

  console.log(runner.summary());
  if (runner.failed > 0) process.exitCode = 1;
}

void main();
