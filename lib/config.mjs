// 配置：$LARKDESK_HOME/config.json（默认 ~/.larkdesk），`larkdesk setup` 生成
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { which } from './harness/index.mjs';

export const homeDir = (env = process.env) => path.resolve(env.LARKDESK_HOME || path.join(os.homedir(), '.larkdesk'));
const tilde = (p) => (typeof p === 'string' ? p.replace(/^~(?=\/|$)/, os.homedir()) : p);

// App Secret：config 里的 app_secret → 环境变量 → lark-channel 的加密库（装过 lark-channel-bridge 的话）
function secretOf(c, env) {
  if (c.app_secret) return c.app_secret;
  if (env.LARKDESK_APP_SECRET) return env.LARKDESK_APP_SECRET;
  const getter = path.join(os.homedir(), '.lark-channel/secrets-getter');
  if (fs.existsSync(getter)) {
    try {
      const out = execFileSync(getter, { input: JSON.stringify({ protocolVersion: 1, provider: 'bridge', ids: [`app-${c.app_id}`] }), stdio: ['pipe', 'pipe', 'ignore'] });
      const v = JSON.parse(out).values?.[`app-${c.app_id}`];
      if (v) return v;
    } catch {}
  }
  return null;
}

// 项目列表：配置里写了就用，没写就扫常见目录下的 git 仓库
function discoverRepos(roots) {
  const out = [];
  for (const root of roots.map(tilde)) {
    let ents = [];
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const p = path.join(root, e.name);
      if (fs.existsSync(path.join(p, '.git'))) out.push(p);
      else { // 再往下一层（~/work/<org>/<repo>）
        let sub = []; try { sub = fs.readdirSync(p, { withFileTypes: true }); } catch {}
        for (const s of sub) if (s.isDirectory() && fs.existsSync(path.join(p, s.name, '.git'))) out.push(path.join(p, s.name));
      }
    }
  }
  return out;
}
const mtime = (p) => { try { return fs.statSync(path.join(p, '.git')).mtimeMs; } catch { return 0; } };

export function loadConfig(env = process.env) {
  const home = homeDir(env), file = path.join(home, 'config.json');
  let c;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`读不了 ${file}（${e.message}）。先跑 larkdesk setup`); }
  for (const k of ['app_id', 'owner_open_id']) if (typeof c[k] !== 'string' || !c[k]) throw new Error(`${file} 缺 ${k}。先跑 larkdesk setup`);
  const secret = secretOf(c, env);
  if (!secret) throw new Error(`找不到 ${c.app_id} 的 App Secret：在 ${file} 里写 app_secret，或设环境变量 LARKDESK_APP_SECRET`);
  const repoPaths = (c.repos?.length ? c.repos.map((r) => tilde(typeof r === 'string' ? r : r.path)) : discoverRepos(c.repo_roots || ['~/work', '~/code', '~/projects', '~/src', '~/github']))
    .filter((p) => fs.existsSync(p));
  const repos = [...new Set(repoPaths)].sort((a, b) => mtime(b) - mtime(a)).slice(0, 80)
    .map((p, i) => ({ id: `r${i}`, path: p, name: (c.repos || []).find((r) => tilde(r.path) === p)?.name || path.basename(p) }));
  const cfg = {
    home, file, appId: c.app_id, secret, owner: c.owner_open_id,
    larkCli: tilde(c.lark_cli) || which('lark-cli'),
    larkCliConfigDir: tilde(c.lark_cli_config_dir) || path.join(home, 'lark-cli'),
    repos, worktreeRoot: tilde(c.worktree_root) || path.join(home, 'worktrees'),
    scratchDir: tilde(c.scratch_dir) || path.join(home, 'scratch'),
    harnesses: c.harnesses || {}, // { claude: { models: [{ id, label, env }], env, bin, disabled }, ... }
    defaults: c.defaults || {},
    docUrl: c.doc_url || null,
    turnTimeoutMin: c.turn_timeout_minutes || 60,
    assistant: c.assistant?.enabled ? { ...c.assistant, home: tilde(c.assistant.home) || path.join(home, 'assistant') } : null,
    search: { days: c.search?.days || 120, exclude: (c.search?.exclude || []).map(tilde) },
  };
  if (!cfg.larkCli) throw new Error('找不到 lark-cli：npm i -g @larksuite/cli，或在 config.json 里写 lark_cli');
  return cfg;
}

// 环境变量值里的 $VAR 展开（key 不落盘：配置里写 "$MY_GATEWAY_KEY"，运行时从环境里取）
export function expandEnv(obj = {}, env = process.env) {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, String(v).replace(/\$\{?(\w+)\}?/g, (_, n) => env[n] ?? '')]));
}
