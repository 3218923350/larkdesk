// 跑一轮：起 harness 子进程，逐行解析成统一事件，回调给上层；能中断、有超时。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function runTurn(h, { prompt, cwd, resume, model, effort, env = {}, schema, timeoutMs = 60 * 60_000, onEvent = () => {}, extraArgs }) {
  let schemaFile = null;
  if (schema && h.schema !== 'native') {
    schemaFile = path.join(os.tmpdir(), `larkdesk-schema-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(schemaFile, JSON.stringify(schema));
  }
  // 原生不支持 schema 的：在提示词里要求只输出 JSON，回来再解析
  const p = schema && !h.schema ? `${prompt}\n\n最后只输出一个 JSON 对象（不要代码块、不要别的文字），符合这个 JSON Schema：\n${JSON.stringify(schema)}` : prompt;
  const argv = h.build({ prompt: p, resume, model, effort, cwd, schema: h.schema === 'native' ? schema : null, schemaFile, extraArgs });
  const child = spawn(h.path, argv, {
    cwd, env: { ...process.env, ...h.env, ...env, LARKDESK: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  const st = {};
  let lastKey = null;
  const res = { sessionId: resume || null, text: '', done: null, stderr: '', pid: child.pid, argv: [h.path, ...argv] };
  const emit = (e) => {
    if (e.t === 'session' && e.id) res.sessionId = e.id;
    if (e.t === 'text') { res.text += (res.text ? '\n\n' : '') + e.text; lastKey = null; }
    if (e.t === 'delta') { res.text += (lastKey !== e.key && res.text ? '\n\n' : '') + e.text; lastKey = e.key; }
    if (e.t === 'done' && !res.done) res.done = e;
    try { onEvent(e); } catch {}
  };
  let buf = '', whole = '';
  child.stdout.on('data', (d) => {
    if (h.whole) { whole += d; return; }
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      let d2; try { d2 = JSON.parse(line); } catch { continue; }
      for (const e of h.parse(d2, st) || []) emit(e);
    }
  });
  child.stderr.on('data', (d) => { res.stderr = (res.stderr + d).slice(-4000); });
  let killed = null;
  const kill = (why) => {
    if (child.exitCode !== null || killed) return;
    killed = why;
    try { process.kill(-child.pid, 'SIGINT'); } catch {}
    setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, 3000);
    setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 8000);
  };
  const timer = setTimeout(() => kill('timeout'), timeoutMs);
  const promise = new Promise((resolve) => {
    child.on('error', (e) => { res.stderr += e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (schemaFile) fs.rm(schemaFile, () => {});
      if (h.whole) { const d2 = parseLoose(whole); if (d2) for (const e of h.parse(d2, st) || []) emit(e); }
      else if (buf.trim().startsWith('{')) { try { for (const e of h.parse(JSON.parse(buf), st) || []) emit(e); } catch {} }
      if (!res.done && h.finish && code === 0 && !killed) emit(h.finish(st));
      if (!res.done) emit({ t: 'done', ok: false, error: killed === 'interrupt' ? '已中断' : killed === 'timeout' ? '超时' : (res.stderr.trim().split('\n').slice(-3).join('\n') || `退出码 ${code}`) });
      res.code = code; res.killed = killed;
      if (schema) res.structured = res.done.structured ?? parseLoose(res.done.final || res.text);
      resolve(res);
    });
  });
  return { promise, interrupt: () => kill('interrupt'), pid: child.pid, argv: res.argv };
}

// 从一段文字里抠出 JSON 对象（模型有时包代码块、有时前面带一句话）
export function parseLoose(s) {
  if (!s) return null;
  if (typeof s === 'object') return s;
  const t = String(s).trim();
  try { return JSON.parse(t); } catch {}
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  return null;
}
