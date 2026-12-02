// 工作树：git worktree 的薄封装。不再依赖任何桌面 App。
import fs from 'node:fs';
import path from 'node:path';
import { run } from './run.mjs';
import { slug } from './util.mjs';

const git = (repoPath, args, opts) => run('git', ['-C', repoPath, ...args], opts);

export async function isRepo(dir) {
  const r = await git(dir, ['rev-parse', '--git-dir'], { timeout: 10_000 });
  return r.code === 0;
}

// 从哪个分支开：main → master → 当前分支
export async function baseBranch(repoPath) {
  const has = async (b) => (await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], { timeout: 10_000 })).code === 0;
  for (const b of ['main', 'master', 'dev']) if (await has(b)) return b;
  const cur = await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 10_000 });
  return cur.out.trim() || 'HEAD';
}

// 建工作树：<root>/<repo>/<name>，分支 larkdesk/<name>
export async function createWorktree({ repoPath, name, root, base }) {
  const repo = path.basename(repoPath);
  const slugName = slug(name);
  const from = base || (await baseBranch(repoPath));
  const taken = async (b) => (await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], { timeout: 10_000 })).code === 0;

  // 名字撞了就 -2、-3：分支和目录一起变，不要覆盖已有的工作树
  let branch = `larkdesk/${slugName}`, dir = path.join(root, repo, slugName);
  for (let i = 2; (await taken(branch)) || fs.existsSync(dir); i++) {
    branch = `larkdesk/${slugName}-${i}`;
    dir = path.join(root, repo, `${slugName}-${i}`);
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });

  const r = await git(repoPath, ['worktree', 'add', '-b', branch, dir, from], { timeout: 60_000 });
  if (r.code !== 0) throw new Error(`git worktree add 失败：${(r.err || r.out).trim().slice(0, 500)}`);
  return { name: slugName, path: dir, branch, base: from, repoPath, repo };
}

export async function removeWorktree({ repoPath, path: dir }) {
  const r = await git(repoPath, ['worktree', 'remove', '--force', dir], { timeout: 60_000 });
  if (r.code !== 0) throw new Error(`git worktree remove 失败：${(r.err || r.out).trim().slice(0, 500)}`);
  await git(repoPath, ['worktree', 'prune'], { timeout: 30_000 });
}

export async function currentBranch(dir) {
  const r = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 10_000 });
  return r.out.trim();
}

export async function dirtyCount(dir) {
  const r = await git(dir, ['status', '--porcelain'], { timeout: 15_000 });
  return r.out.split('\n').filter(Boolean).length;
}

export { git };
