// 会话检索：中文二字切词、抽取、命中片段
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bigrams, openIndex, refresh, search } from '../lib/search.mjs';
import { stripThink, splitText } from '../lib/render.mjs';

test('bigrams：中文切二字，英文整词', () => {
  assert.equal(bigrams('模型网关 gateway'), '模型 型网 网关 gateway');
});

test('建索引、搜中文、排除目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-search-'));
  const root = path.join(dir, 'proj');
  fs.mkdirSync(root, { recursive: true });
  const line = (o) => JSON.stringify(o);
  fs.writeFileSync(path.join(root, 'a.jsonl'), [
    line({ type: 'user', cwd: '/work/a', sessionId: 'A', message: { content: '帮我看看套餐发放的审批' } }),
    line({ type: 'assistant', cwd: '/work/a', sessionId: 'A', message: { content: [{ type: 'text', text: '套餐已经发放完成' }] } }),
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'b.jsonl'), line({ type: 'user', cwd: '/noisy/b', sessionId: 'B', message: { content: '套餐发放' } }));
  const src = { agent: 'claude', root, match: /\.jsonl$/, line: (d, m) => { m.cwd ||= d.cwd; m.id ||= d.sessionId; return { role: d.type, text: typeof d.message.content === 'string' ? d.message.content : d.message.content[0].text }; } };
  const db = openIndex(path.join(dir, 'i.sqlite'));
  const r = refresh(db, { sources: [src] });
  assert.equal(r.changed, 2);
  const hits = search(db, '套餐发放', { limit: 5 });
  assert.deepEqual(hits.map((h) => h.sessionId).sort(), ['A', 'B']);
  assert.ok(hits.find((h) => h.sessionId === 'A').evidence.snippet.includes('套餐'));
  assert.deepEqual(search(db, '套餐发放', { exclude: ['/noisy'] }).map((h) => h.sessionId), ['A']);
  assert.equal(refresh(db, { sources: [src] }).changed, 0, '没变的文件不重读');
});

test('stripThink：推理过程不给人看', () => {
  assert.equal(stripThink('<think>想一想</think>\n答案是 9'), '答案是 9');
  assert.equal(stripThink('<think>还没想完'), '');
});

test('splitText：代码块切开时两边补围栏', () => {
  const parts = splitText('```\n' + 'x\n'.repeat(50) + '```', 60, 20);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.equal((p.match(/```/g) || []).length % 2, 0);
});
