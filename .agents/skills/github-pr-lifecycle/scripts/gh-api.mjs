#!/usr/bin/env node
/**
 * Backup Studio — GitHub REST API helper.
 *
 * 本脚本是「本机未安装 `gh` CLI」时的回退路径（装有 `gh` 时优先用 `gh`，见 SKILL.md 0.2）。
 * 它封装了本机
 * 实测可用的调用方式：
 *
 *   * 凭据：Git Credential Manager（`git credential-manager get`），主账号 Su-Qingmu。
 *     凭据只在进程内使用，**不会**打印到 stdout / 报告 / 日志。
 *   * TLS：Node 自带 OpenSSL，不受 Windows schannel 吊销检查
 *     （CRYPT_E_NO_REVOCATION_CHECK）影响，无需额外参数。
 *   * 网络：系统代理 127.0.0.1:3067（Karing）可能处于关闭状态，Node fetch 不走系统代理；
 *     本机直连 api.github.com 可用。git push 的代理写法见 references/merge-policy.md。
 *
 * 用法：
 *   node scripts/gh-api.mjs get  <path> [--fields a,b] [--pretty]
 *   node scripts/gh-api.mjs post <path> --body '<json>'
 *
 * 示例：
 *   node scripts/gh-api.mjs get repos/Su-Qingmu/backup-studio/pulls/16
 *   node scripts/gh-api.mjs get repos/Su-Qingmu/backup-studio/pulls/16 --fields state,merged
 *   node scripts/gh-api.mjs post repos/Su-Qingmu/backup-studio/pulls/16/reviews \
 *        --body '{"event":"COMMENT","body":"..."}'
 *
 * <path> 可写相对仓库的 API 路径（不含前导斜杠），也可写完整 URL；
 * 完整 URL 只允许 https://api.github.com（默认端口、无 userinfo），其余一律拒绝，
 * 且在读取凭据之前拒绝。重定向不自动跟随，避免凭据被带到其他主机。
 *
 * 退出码：0 成功；2 凭据不可用；3 网络失败；4 GitHub 返回错误状态码；5 参数错误。
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const EXIT_OK = 0;
const EXIT_NO_CREDENTIAL = 2;
const EXIT_NETWORK = 3;
const EXIT_HTTP = 4;
const EXIT_USAGE = 5;

const API_HOST = 'api.github.com';

/**
 * 把 <path> 解析成可携带凭据的目标 URL；不合法返回 null。
 * 只允许 HTTPS + api.github.com + 默认端口（或显式 443）+ 无 userinfo。
 * 相对路径拼到 https://api.github.com/ 之下；协议相对写法（//host/...）按完整 URL 校验，
 * 因此会被拒绝。凭据读取必须发生在本校验通过之后。
 */
export function resolveTargetUrl(pathArg) {
  if (typeof pathArg !== 'string' || pathArg.length === 0) return null;
  let url;
  try {
    url = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(pathArg) || pathArg.startsWith('//')
      ? new URL(pathArg.startsWith('//') ? `https:${pathArg}` : pathArg)
      : new URL(`https://${API_HOST}/${pathArg.replace(/^\/+/, '')}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.hostname !== API_HOST) return null;
  if (url.port !== '' && url.port !== '443') return null;
  if (url.username !== '' || url.password !== '') return null;
  return url.toString();
}

/** 从 Git Credential Manager 取 GitHub token；失败返回 null（绝不打印凭据值）。 */
function readToken() {
  try {
    const out = execFileSync('git', ['credential-manager', 'get'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const match = out.match(/password=(.+)/);
    const token = match ? match[1].trim() : '';
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * 释放 undici 的 keep-alive 连接，避免进程退出阶段残留句柄。
 * 注意：不要用 process.exit() 强制结束——Node 24 在 Windows 上于显式退出、
 * 且仍有 async handle 存活时会触发 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`。
 */
async function closeHttp() {
  try {
    const sym = Object.getOwnPropertySymbols(globalThis).find(
      (s) => s.description === 'undici.globalDispatcher.1'
    );
    if (sym) await globalThis[sym].close();
  } catch {
    /* 关闭失败不影响本次请求结果 */
  }
}

export async function run(argv, deps = {}) {
  const readTokenFn = deps.readToken ?? readToken;
  const fetchFn = deps.fetch ?? fetch;
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;

  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    log(
      'Usage: node gh-api.mjs <get|post|put|patch|delete> <path> [--fields a,b] [--pretty] [--body <json>]'
    );
    return argv.length === 0 ? EXIT_USAGE : EXIT_OK;
  }

  const [methodRaw, pathArg, ...rest] = argv;
  const method = methodRaw.toLowerCase();
  if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
    error(`[gh-api] 不支持的 method: ${methodRaw}`);
    return EXIT_USAGE;
  }
  if (!pathArg) {
    error('[gh-api] 缺少 <path> 参数');
    return EXIT_USAGE;
  }

  let fields = '';
  let body = null;
  let pretty = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--fields') {
      fields = rest[i + 1] ?? '';
      i += 1;
    } else if (arg === '--pretty') {
      pretty = true;
    } else if (arg === '--body') {
      body = rest[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--fields=')) {
      fields = arg.slice('--fields='.length);
    } else if (arg.startsWith('--body=')) {
      body = arg.slice('--body='.length);
    } else {
      error(`[gh-api] 未知参数: ${arg}`);
      return EXIT_USAGE;
    }
  }

  const url = resolveTargetUrl(pathArg);
  if (url === null) {
    error('[gh-api] 目标 URL 不合法：只允许 https://api.github.com（默认端口、无 userinfo）。未读取凭据，未发出请求。');
    return EXIT_USAGE;
  }

  const token = readTokenFn();
  if (!token) {
    error('[gh-api] 无法从 Git Credential Manager 取得 GitHub 凭据，未发出任何请求。');
    error(
      '[gh-api] 请确认 `git credential-manager get` 可用（输入 protocol=https / host=github.com）。'
    );
    return EXIT_NO_CREDENTIAL;
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'backup-studio-agent',
  };
  if (body !== null) headers['Content-Type'] = 'application/json';

  let response;
  try {
    response = await fetchFn(url, {
      method: method.toUpperCase(),
      headers,
      body: body === null ? undefined : body,
      // 不自动跟随重定向：3xx 若指向其他主机，跟随会把 Authorization 带出 api.github.com。
      redirect: 'manual',
    });
  } catch (err) {
    error(`[gh-api] 网络请求失败：${err?.message ?? err}`);
    return EXIT_NETWORK;
  }

  const text = await response.text();

  if (response.status >= 300 && response.status < 400) {
    error(
      `[gh-api] GitHub 返回重定向 HTTP ${response.status}，按策略不自动跟随（避免凭据越界）。` +
        '请改用重定向后的 api.github.com 路径重试。'
    );
    return EXIT_HTTP;
  }

  if (!response.ok) {
    error(
      `[gh-api] GitHub 返回 HTTP ${response.status} ${response.statusText}。目标操作未完成。`
    );
    if (text) error(text);
    return EXIT_HTTP;
  }

  let payload = text;
  try {
    payload = JSON.parse(text);
  } catch {
    /* 非 JSON 响应按原样输出 */
  }

  if (fields) {
    for (const key of fields.split(',').map((s) => s.trim()).filter(Boolean)) {
      const value = key.includes('.')
        ? key.split('.').reduce((acc, part) => (acc == null ? acc : acc[part]), payload)
        : payload?.[key];
      log(
        `${key}=${
          value === undefined
            ? '<null>'
            : typeof value === 'object'
              ? JSON.stringify(value)
              : value
        }`
      );
    }
  } else if (pretty) {
    log(JSON.stringify(payload, null, 2));
  } else {
    log(typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  return EXIT_OK;
}

const invokedAsScript =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  process.exitCode = await run(process.argv.slice(2));
  await closeHttp();
}
