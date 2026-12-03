// 项目列表：控制台「项目」下拉的来源。每次打开控制台重新算（缓存 1 分钟），新克隆的仓库不用重启就能看到。
//   1. config.repos 里写的：置顶，按写的顺序
//   2. 你最近在电脑上用 agent 干活的仓库：从本机会话索引里取会话的工作目录，归到 git 仓库（工作树归到主仓库）
//   3. 常见目录下扫到的 git 仓库（~/work ~/code ~/projects ~/src ~/github，往下 3 层）
// 2、3 按最近活动排序（最近一次会话 / .git 修改时间），合起来最多 60 个。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const HOME = os.homedir();
const tilde = (p) => (typeof p === 'string' ? p.replace(/^~(?=\/|$)/, HOME) : p);
const execFileP = promisify(execFile);
// 项目 id 跟着路径走（不用下标）：列表刷新了、卡片还是旧的，点下去也不会选错
export const projectId = (p) => crypto.createHash('sha1').update(p).digest('base64url').slice(0, 10);

// 一个目录属于哪个 git 仓库：往上找 .git；工作树（.git 是文件、指向 <主仓库>/.git/worktrees/x）归到主仓库
export function gitRoot(dir) {
  for (let d = dir; d && d !== '/' && d !== HOME; d = path.dirname(d)) {
    const g = path.join(d, '.git');
    let st; try { st = fs.statSync(g); } catch { continue; }
    if (st.isDirectory()) return d;
    try {
      const t = fs.readFileSync(g, 'utf8').trim();
      const m = t.match(/^gitdir:\s*(.+)$/);
      if (m && m[1].includes('/.git/worktrees/')) { const main = m[1].split('/.git/worktrees/')[0]; return fs.existsSync(main) ? main : null; }
      return d;
    } catch { return null; }
  }
  return null;
}

const SKIP = new Set(['node_modules', '.git', 'vendor', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', 'Library']);
function scan(root, depth, out) {
  let ents; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  if (ents.some((e) => e.name === '.git')) { out.push(root); return; } // 仓库里面不再往下找
  if (depth <= 0) return;
  for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)) scan(path.join(root, e.name), depth - 1, out);
}
const gitMtime = (p) => { try { return fs.statSync(path.join(p, '.git')).mtimeMs; } catch { return 0; } };

let cache = null;
// db：本机会话索引（可空）；exclude：不要列出来的目录（larkdesk 自己的工作树、临时目录）
export function listProjects({ repos = [], roots, db, exclude = [], limit = 60 } = {}) {
  if (cache && Date.now() - cache.at < 60_000) return cache.list;
  const skip = (p) => exclude.some((x) => x && `${p}/`.startsWith(`${tilde(x).replace(/\/+$/, '')}/`));
  const pinned = repos.map((r) => (typeof r === 'string' ? { path: tilde(r) } : { ...r, path: tilde(r.path) })).filter((r) => fs.existsSync(r.path));
  const active = new Map(); // path → 最近活动时间
  const bump = (p, t) => { if (p && !skip(p) && (active.get(p) || 0) < t) active.set(p, t); };
  if (db) {
    try {
      for (const r of db.prepare("SELECT cwd, MAX(mtime) AS t FROM docs WHERE messages > 0 AND headless = 0 AND cwd != '' GROUP BY cwd ORDER BY t DESC LIMIT 2000").all()) {
        if (fs.existsSync(r.cwd)) bump(gitRoot(r.cwd), r.t);
      }
    } catch {}
  }
  const found = [];
  for (const root of (roots || ['~/work', '~/code', '~/projects', '~/src', '~/github'])) scan(tilde(root), 3, found);
  for (const p of found) bump(p, gitMtime(p));
  const pinnedSet = new Set(pinned.map((r) => r.path));
  const rest = [...active.entries()].filter(([p]) => !pinnedSet.has(p)).sort((a, b) => b[1] - a[1]).map(([p]) => ({ path: p }));
  const list = [...pinned, ...rest].slice(0, limit).map((r) => ({ id: projectId(r.path), path: r.path, name: r.name || path.basename(r.path) }));
  // 同名的（两个仓库都叫 api）带上上一级目录区分
  const dup = new Map(); for (const r of list) dup.set(r.name, (dup.get(r.name) || 0) + 1);
  for (const r of list) if (dup.get(r.name) > 1) r.name = `${path.basename(path.dirname(r.path))}/${r.name}`;
  cache = { at: Date.now(), list };
  return list;
}
export const resetProjects = () => { cache = null; };

// 控制台里「新项目」那一栏：名字 / git 地址 / 本机路径 → 一个能用的目录
//   git 地址：克隆到 projectsDir 下
//   本机路径：存在就用（不是 git 仓库也行）；不存在就建目录 + git init
//   名字：projectsDir/<名字>，同上
// 返回 { path, created, kind }，kind = clone / existing / new
export async function makeProject(input, { projectsDir }) {
  const s = String(input || '').trim();
  if (!s) throw new Error('没填新项目');
  const isUrl = /^(git@|https?:\/\/|ssh:\/\/)/.test(s) || /\.git$/.test(s);
  if (isUrl) {
    const name = s.replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop();
    const dest = path.join(tilde(projectsDir), name);
    if (fs.existsSync(dest)) { if (gitRoot(dest) === dest) return { path: dest, created: false, kind: 'existing' }; throw new Error(`${dest} 已经有了，又不是 git 仓库`); }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { await execFileP('git', ['clone', s, dest], { timeout: 10 * 60_000 }); } catch (e) { throw new Error(`git clone 失败：${(e.stderr || e.message).trim().slice(-300)}`); }
    return { path: dest, created: true, kind: 'clone' };
  }
  const dest = s.startsWith('/') || s.startsWith('~') ? tilde(s) : path.join(tilde(projectsDir), s.replace(/[^\p{L}\p{N}._-]+/gu, '-'));
  if (fs.existsSync(dest)) {
    if (!fs.statSync(dest).isDirectory()) throw new Error(`${dest} 不是目录`);
    return { path: dest, created: false, kind: 'existing' };
  }
  fs.mkdirSync(dest, { recursive: true });
  await execFileP('git', ['init', '-q'], { cwd: dest });
  // 建一个空提交：之后要在这个项目里开工作树，得先有个分支
  await execFileP('git', ['-c', 'user.name=larkdesk', '-c', 'user.email=larkdesk@localhost', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dest });
  return { path: dest, created: true, kind: 'new' };
}
