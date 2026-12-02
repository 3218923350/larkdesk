// 各家 harness 的输出解析：用实测录下来的输出（test/fixtures/*.jsonl）回放，检查统一事件
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARNESSES } from '../lib/harness/index.mjs';
import { parseLoose } from '../lib/harness/run.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

function replay(id) {
  const h = HARNESSES[id];
  const raw = fs.readFileSync(path.join(FIX, `${id}.jsonl`), 'utf8');
  const st = {};
  const evs = [];
  if (h.whole) evs.push(...h.parse(JSON.parse(raw), st));
  else for (const line of raw.split('\n')) { if (line.trim().startsWith('{')) evs.push(...(h.parse(JSON.parse(line), st) || [])); }
  if (!evs.some((e) => e.t === 'done') && h.finish) evs.push(h.finish(st));
  return evs;
}

for (const id of ['claude', 'codex', 'dsh', 'kimi', 'gemini', 'qwen', 'opencode', 'mimo', 'mcode', 'zcode']) {
  test(`${id}：会话 id、正文、结束`, () => {
    const evs = replay(id);
    const sid = evs.find((e) => e.t === 'session');
    assert.ok(sid?.id, '有会话 id');
    const text = evs.filter((e) => e.t === 'text' || e.t === 'delta').map((e) => e.text).join('');
    const done = evs.find((e) => e.t === 'done');
    assert.ok(done, '有结束事件');
    assert.equal(done.ok, true);
    assert.ok(text.length || done.final, '有回复');
  });
}

test('工具调用和结果按 id 配上', () => {
  for (const id of ['claude', 'codex', 'dsh', 'kimi', 'gemini', 'qwen']) {
    const evs = replay(id);
    const tools = evs.filter((e) => e.t === 'tool');
    const results = evs.filter((e) => e.t === 'result');
    assert.ok(tools.length >= 1, `${id} 有工具调用`);
    for (const r of results) assert.ok(tools.some((t) => t.id === r.id), `${id} 结果 ${r.id} 对得上调用`);
  }
});

test('Claude 的 StructuredOutput 不算工具调用，结构化结果在 done 里', () => {
  const evs = replay('claude');
  assert.ok(!evs.some((e) => e.t === 'tool' && e.name === 'StructuredOutput'));
  assert.deepEqual(evs.find((e) => e.t === 'done').structured, { reply: 'hi', should_reply: true });
});

test('parseLoose：代码块、前后有话都能抠出 JSON', () => {
  assert.deepEqual(parseLoose('{"a":1}'), { a: 1 });
  assert.deepEqual(parseLoose('好的：\n```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseLoose('结果是 {"a":3} 。'), { a: 3 });
  assert.equal(parseLoose('没有 json'), null);
});

test('build：续会话、模型、思考强度都进了命令行', () => {
  const a = HARNESSES.claude.build({ prompt: 'hi', resume: 'S1', model: 'opus', effort: 'high' });
  assert.ok(a.includes('--resume') && a.includes('S1') && a.includes('--model') && a.includes('opus') && a.includes('--effort'));
  const c = HARNESSES.codex.build({ prompt: 'hi', resume: 'T1', model: 'm', effort: 'low', cwd: '/tmp' });
  assert.deepEqual(c.slice(0, 2), ['exec', 'resume']);
  assert.ok(c.includes('T1') && c.at(-1) === 'hi' && c.includes('model_reasoning_effort=low'));
  const k = HARNESSES.kimi.build({ prompt: 'hi', resume: 'K1' });
  assert.ok(k.includes('-S') && k.includes('K1'));
  const o = HARNESSES.opencode.build({ prompt: 'hi', resume: 'ses_1', cwd: '/tmp' });
  assert.ok(o.includes('-s') && o.includes('--dir'));
});
