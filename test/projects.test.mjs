// 项目列表和新建项目
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitRoot, listProjects, makeProject, projectId, resetProjects } from '../lib/projects.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ld-proj-'));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });

test('gitRoot：子目录归到仓库，工作树归到主仓库', () => {
  const d = tmp(), repo = path.join(d, 'api');
  fs.mkdirSync(path.join(repo, 'src/x'), { recursive: true });
  git(repo, 'init', '-q'); git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i');
  assert.equal(gitRoot(path.join(repo, 'src/x')), repo);
  const wt = path.join(d, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'b1', wt);
  assert.equal(gitRoot(wt), fs.realpathSync(repo));
});

test('listProjects：扫目录（3 层内），排除目录，id 跟着路径走', () => {
  const d = tmp();
  for (const p of ['org/a', 'org/team/b', 'skip/c']) { fs.mkdirSync(path.join(d, p), { recursive: true }); git(path.join(d, p), 'init', '-q'); }
  resetProjects();
  const list = listProjects({ roots: [d], exclude: [path.join(d, 'skip')] });
  assert.deepEqual(list.map((r) => r.name).sort(), ['a', 'b']);
  assert.equal(list[0].id, projectId(list[0].path));
});

test('makeProject：名字 → 新建目录 + git init + 空提交；已有目录直接用', async () => {
  const d = tmp();
  const r = await makeProject('my new app', { projectsDir: d });
  assert.equal(r.kind, 'new');
  assert.equal(r.path, path.join(d, 'my-new-app'));
  assert.ok(fs.existsSync(path.join(r.path, '.git')));
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.path }); // 有提交，能开工作树
  assert.equal((await makeProject(r.path, { projectsDir: d })).kind, 'existing');
});
