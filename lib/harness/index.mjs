// Harness 适配层：每个 coding agent CLI 一条定义。
// 统一跑法：一轮 = 起一个无头子进程（stdin 关掉），读它的结构化输出（JSONL），会话 id 存下来下一轮 resume。
// 各家输出格式不同，parse() 把每一行翻译成统一事件：
//   { t: 'session', id }                 会话 id（下一轮 resume 用）
//   { t: 'text', text }                  一段完整的回复文字（追加）
//   { t: 'delta', text, key }            流式增量（同 key 的拼起来）
//   { t: 'tool', id, name, input }       工具调用
//   { t: 'result', id, ok, output }      工具结果
//   { t: 'done', ok, error, usage, cost, structured, final }  一轮结束
// 加一个新 harness = 在 HARNESSES 里加一条，不用动别处。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HOME = os.homedir();
const read = (p) => { try { return fs.readFileSync(p.replace(/^~/, HOME), 'utf8'); } catch { return ''; } };
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

// ───────── 各家共用的解析 ─────────

// Claude Code / Qwen Code / Qoder：同一套 stream-json（system/init、assistant、user tool_result、result）
function parseClaudeLike(d, st = {}) {
  const out = [];
  st.hidden ||= new Set();
  if (d.type === 'system' && d.subtype === 'init' && d.session_id) out.push({ t: 'session', id: d.session_id, model: d.model });
  if (d.type === 'assistant' && !d.parent_tool_use_id) {
    for (const c of d.message?.content || []) {
      if (c.type === 'text' && c.text) out.push({ t: 'text', text: c.text });
      if (c.type === 'tool_use') { if (/^(StructuredOutput|structured_output)$/.test(c.name)) st.hidden.add(c.id); else out.push({ t: 'tool', id: c.id, name: c.name, input: c.input }); }
    }
  }
  if (d.type === 'user' && !d.parent_tool_use_id) {
    for (const c of d.message?.content || []) {
      if (c.type === 'tool_result' && !st.hidden.has(c.tool_use_id)) out.push({ t: 'result', id: c.tool_use_id, ok: !c.is_error, output: Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('\n') : str(c.content) });
    }
  }
  if (d.type === 'result') {
    out.push({
      t: 'done', ok: !d.is_error && d.subtype === 'success', error: d.is_error ? str(d.result || d.subtype) : null,
      final: typeof d.result === 'string' ? d.result : '', usage: d.usage, cost: d.total_cost_usd,
      structured: d.structured_output ?? d.structured_result ?? null, sessionId: d.session_id,
    });
  }
  return out;
}

// OpenCode / MiMo Code：同一套 run --format json
function parseOpencodeLike(d, st) {
  const out = [];
  if (d.sessionID && !st.sid) { st.sid = d.sessionID; out.push({ t: 'session', id: d.sessionID }); }
  const p = d.part || {};
  if (d.type === 'text' && p.text) out.push({ t: 'text', text: p.text });
  if (d.type === 'tool_use') {
    const s = p.state || {};
    out.push({ t: 'tool', id: p.callID || p.id, name: p.tool || 'tool', input: s.input || {} });
    if (s.status === 'completed' || s.status === 'error') out.push({ t: 'result', id: p.callID || p.id, ok: s.status === 'completed', output: str(s.output ?? s.error ?? '') });
  }
  if (d.type === 'step_finish') {
    st.tokens = p.tokens; st.cost = (st.cost || 0) + (p.cost || 0);
    if (p.reason && p.reason !== 'tool-calls') st.finished = true;
  }
  if (d.type === 'error') out.push({ t: 'done', ok: false, error: str(d.error?.data?.message || d.error?.message || d.error || d.message) });
  return out;
}

// ───────── 找模型列表（尽量读各家自己的配置，读不到就空：下拉框只给「默认」）─────────
const tomlKeys = (txt, re) => [...txt.matchAll(re)].map((m) => m[1]);
function cmdLines(bin, args, ms = 15000) {
  try { return execFileSync(bin, args, { encoding: 'utf8', timeout: ms, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').map((s) => s.trim()).filter(Boolean); } catch { return []; }
}

export const HARNESSES = {
  claude: {
    label: 'Claude Code', bin: 'claude', extraPaths: ['~/.local/bin'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    schema: 'native', // --json-schema → structured_output
    models() {
      // 本机 settings.json 里配的模型 + 常用别名；网关模型在 config.harnesses.claude.models 里加（可带 env）
      const s = json(read('~/.claude/settings.json')) || {};
      const env = s.env || {};
      const ids = [env.ANTHROPIC_MODEL, env.ANTHROPIC_DEFAULT_OPUS_MODEL, env.ANTHROPIC_DEFAULT_FABLE_MODEL].filter(Boolean);
      return [...new Set([...ids, 'opus', 'sonnet', 'haiku'])];
    },
    build({ prompt, resume, model, effort, schema, extraArgs = [] }) {
      return ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions',
        ...(resume ? ['--resume', resume] : []), ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
        ...(schema ? ['--json-schema', JSON.stringify(schema)] : []), ...extraArgs];
    },
    parse: parseClaudeLike,
  },

  codex: {
    label: 'Codex', bin: 'codex',
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    schema: 'file', // --output-schema <file>，最后一条 agent_message 就是 JSON
    models() {
      const t = read('~/.codex/config.toml');
      return [...new Set([...tomlKeys(t, /^\s*model\s*=\s*"([^"]+)"/gm), ...tomlKeys(t, /^\[profiles\.[^\]]+\][^[]*?model\s*=\s*"([^"]+)"/gms)])];
    },
    build({ prompt, resume, model, effort, cwd, schemaFile }) {
      const common = ['--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
        ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
        ...(schemaFile ? ['--output-schema', schemaFile] : [])];
      return resume ? ['exec', 'resume', ...common, resume, prompt] : ['exec', ...common, '-C', cwd, prompt];
    },
    parse(d, st) {
      const out = [];
      if (d.type === 'thread.started') out.push({ t: 'session', id: d.thread_id });
      const it = d.item || {};
      if (d.type === 'item.started' && it.type === 'command_execution') out.push({ t: 'tool', id: it.id, name: 'shell', input: { command: it.command } });
      if (d.type === 'item.completed') {
        if (it.type === 'agent_message' && it.text) { out.push({ t: 'text', text: it.text }); st.last = it.text; }
        if (it.type === 'command_execution') out.push({ t: 'result', id: it.id, ok: it.exit_code === 0, output: it.aggregated_output || '' });
        if (it.type === 'file_change') out.push({ t: 'tool', id: it.id, name: 'edit', input: { changes: it.changes } }, { t: 'result', id: it.id, ok: it.status !== 'failed', output: '' });
        if (it.type === 'mcp_tool_call') out.push({ t: 'tool', id: it.id, name: `${it.server}.${it.tool}`, input: it.arguments }, { t: 'result', id: it.id, ok: it.status !== 'failed', output: str(it.result) });
        if (it.type === 'web_search') out.push({ t: 'tool', id: it.id, name: 'web_search', input: { query: it.query } }, { t: 'result', id: it.id, ok: true, output: '' });
      }
      if (d.type === 'turn.completed') out.push({ t: 'done', ok: true, usage: d.usage, final: st.last || '' });
      if (d.type === 'turn.failed' || d.type === 'error') out.push({ t: 'done', ok: false, error: str(d.error?.message || d.message || d.error) });
      return out;
    },
  },

  dsh: {
    label: 'DeepSeek Harness', bin: 'dsh',
    env: { DSH_PERMISSION_MODE: 'danger-full-access' },
    models() { return tomlKeys(read('~/.dsh/profiles/headless/cordis.patch.yml'), /^\s*model:\s*([^\s#]+)/gm); },
    // dsh 的模型在 profile 里配，命令行没有 --model；选了模型就用环境变量覆盖（DSH_MODEL 不认就忽略，不影响跑）
    build({ prompt, resume }) { return ['headless', '--json', ...(resume ? ['--session-id', resume] : []), prompt]; },
    parse(d, st) {
      const out = [];
      if (d.type === 'session') out.push({ t: 'session', id: d.sessionId });
      if (d.type === 'text' && d.text) out.push({ t: 'text', text: d.text });
      if (d.type === 'tool_call') out.push({ t: 'tool', id: d.callId, name: d.tool, input: d.input });
      if (d.type === 'tool_result') out.push({ t: 'result', id: d.callId, ok: d.status === 'completed', output: str(d.result) });
      if (d.type === 'status' && d.phase === 'step_end' && d.usage) st.usage = d.usage;
      if (d.type === 'status' && d.phase === 'turn_end') st.reason = d.reason;
      if (d.type === 'final') out.push({ t: 'done', ok: !st.reason || st.reason.kind === 'completed', error: st.reason && st.reason.kind !== 'completed' ? str(st.reason) : null, final: d.text, usage: st.usage });
      if (d.type === 'error') out.push({ t: 'done', ok: false, error: str(d.message || d.error) });
      return out;
    },
  },

  kimi: {
    label: 'Kimi Code', bin: 'kimi', extraPaths: ['~/.kimi-code/bin'],
    models() { return tomlKeys(read('~/.kimi-code/config.toml'), /^\[models\."([^"]+)"\]/gm); },
    build({ prompt, resume, model }) { return ['-p', prompt, '--output-format', 'stream-json', ...(resume ? ['-S', resume] : []), ...(model ? ['-m', model] : [])]; },
    parse(d, st) {
      const out = [];
      if (d.role === 'assistant') {
        if (d.content) { const t = Array.isArray(d.content) ? d.content.map((c) => c.text || '').join('') : d.content; if (t) { out.push({ t: 'text', text: t }); st.last = t; } }
        for (const c of d.tool_calls || []) out.push({ t: 'tool', id: c.id, name: c.function?.name, input: json(c.function?.arguments) ?? c.function?.arguments });
      }
      if (d.role === 'tool') out.push({ t: 'result', id: d.tool_call_id, ok: !/^(error|Error)/.test(str(d.content)), output: Array.isArray(d.content) ? d.content.map((c) => c.text || '').join('\n') : str(d.content) });
      // kimi 没有显式的结束事件：resume_hint 在最后
      if (d.role === 'meta' && d.type === 'session.resume_hint') { out.push({ t: 'session', id: d.session_id }, { t: 'done', ok: true, final: st.last || '' }); }
      return out;
    },
  },

  gemini: {
    label: 'Gemini CLI', bin: 'gemini',
    models() { return ['gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash']; },
    build({ prompt, resume, model }) { return ['-p', prompt, '-o', 'stream-json', '--yolo', '--skip-trust', ...(resume ? ['--resume', resume] : []), ...(model ? ['-m', model] : [])]; },
    parse(d, st) {
      const out = [];
      if (d.type === 'init') out.push({ t: 'session', id: d.session_id, model: d.model });
      if (d.type === 'message' && d.role === 'assistant' && d.content) { out.push(d.delta ? { t: 'delta', text: d.content, key: `m${st.k || 0}` } : { t: 'text', text: d.content }); st.last = (st.last || '') + d.content; }
      if (d.type === 'tool_use') { st.k = (st.k || 0) + 1; st.last = ''; out.push({ t: 'tool', id: d.tool_id, name: d.tool_name, input: d.parameters }); }
      if (d.type === 'tool_result') out.push({ t: 'result', id: d.tool_id, ok: d.status === 'success', output: str(d.output ?? d.error) });
      if (d.type === 'result') out.push({ t: 'done', ok: d.status === 'success', error: d.status === 'success' ? null : str(d.error || d.status), usage: d.stats, final: st.last || '' });
      if (d.type === 'error') out.push({ t: 'done', ok: false, error: str(d.message || d.error) });
      return out;
    },
  },

  qwen: {
    label: 'Qwen Code', bin: 'qwen',
    env: { QWEN_CODE_SUPPRESS_YOLO_WARNING: '1' },
    schema: 'native-file', // --json-schema @file → structured_result
    models() {
      const s = json(read('~/.qwen/settings.json')) || {};
      return [...new Set(Object.values(s.modelProviders || {}).flat().map((m) => m?.id).filter(Boolean))];
    },
    build({ prompt, resume, model, schemaFile }) {
      return ['-o', 'stream-json', '--yolo', ...(resume ? ['--resume', resume] : []), ...(model ? ['-m', model] : []), ...(schemaFile ? ['--json-schema', `@${schemaFile}`] : []), prompt];
    },
    parse: parseClaudeLike,
  },

  opencode: {
    label: 'OpenCode', bin: 'opencode',
    efforts: ['low', 'medium', 'high'],
    models() { return cmdLines('opencode', ['models']).filter((m) => /^[\w.-]+\/[\w.:-]+$/.test(m)); },
    build({ prompt, resume, model, effort, cwd }) { return ['run', '--format', 'json', '--auto', '--dir', cwd, ...(resume ? ['-s', resume] : []), ...(model ? ['-m', model] : []), ...(effort ? ['--variant', effort] : []), prompt]; },
    parse: parseOpencodeLike,
    finish: (st) => ({ t: 'done', ok: true, usage: st.tokens, cost: st.cost }),
  },

  mimo: {
    label: 'MiMo Code', bin: 'mimo',
    models() { return cmdLines('mimo', ['models']).map((l) => l.split(/\s+/)[0]).filter((m) => /^[\w.-]+\/[\w.:-]+$/.test(m)); },
    build({ prompt, resume, model, cwd }) { return ['run', '--format', 'json', '--yolo', '--dir', cwd, ...(resume ? ['-s', resume] : []), ...(model ? ['-m', model] : []), prompt]; },
    parse: parseOpencodeLike,
    finish: (st) => ({ t: 'done', ok: true, usage: st.tokens, cost: st.cost }),
  },

  mcode: {
    label: 'MiniMax Code', bin: 'mcode',
    efforts: ['low', 'medium', 'high'],
    models() {
      const t = read('~/.minimax/config.yaml');
      const def = (t.match(/^defaultModel:\s*(\S+)/m) || [])[1];
      return def ? [def] : [];
    },
    build({ prompt, resume, model, effort, cwd }) { return ['exec', '--output-format', 'stream-json', '--permission', 'full', '--cwd', cwd, ...(resume ? ['--session', resume] : []), ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), prompt]; },
    parse(d, st) {
      const out = [];
      if (d.sessionId && !st.sid) { st.sid = d.sessionId; out.push({ t: 'session', id: d.sessionId }); }
      const it = d.item || {};
      if (it.type === 'agent_message') {
        if (it.contentDelta) out.push({ t: 'delta', text: it.contentDelta, key: it.id });
      } else if (it.type && d.type === 'item.started') out.push({ t: 'tool', id: it.id, name: it.toolName || it.name || it.type, input: it.input || it.arguments || {} });
      else if (it.type && d.type === 'item.completed' && it.type !== 'reasoning') out.push({ t: 'result', id: it.id, ok: it.status !== 'failed', output: str(it.output ?? it.result ?? '') });
      if (d.type === 'turn.completed') st.usage = d.usage;
      if (d.type === 'exec.completed' || d.type === 'exec.result') {
        const r = d.result || d;
        out.push({ t: 'done', ok: r.status === 'succeeded', error: r.error ? str(r.error.message || r.error) : null, final: str(r.output || ''), usage: st.usage });
      }
      return out;
    },
  },

  zcode: {
    label: 'ZCode (GLM)', bin: 'zcode',
    models() { const c = json(read('~/.zcode/cli/config.json')) || {}; return Object.entries(c.provider || {}).flatMap(([p, v]) => Object.keys(v.models || {}).map((m) => `${p}/${m}`)); },
    // zcode -p --json 只在最后吐一个 JSON 对象（多行），没有流
    whole: true,
    build({ prompt, resume, model, cwd }) { return ['-p', prompt, '--json', '--mode', 'yolo', '--cwd', cwd, ...(resume ? ['--resume', resume] : []), ...(model ? ['--model', model] : [])]; },
    parse(d) {
      return [{ t: 'session', id: d.sessionId }, ...(d.response ? [{ t: 'text', text: d.response }] : []),
        { t: 'done', ok: !d.error, error: d.error ? str(d.error) : null, final: d.response || '', usage: d.usage }];
    },
  },

  cursor: {
    label: 'Cursor Agent', bin: 'cursor-agent', extraPaths: ['~/.local/bin'],
    models() { return cmdLines('cursor-agent', ['models'], 8000).map((l) => l.split(/\s+/)[0]).filter((m) => /^[\w.-]+$/.test(m) && m !== 'Available'); },
    build({ prompt, resume, model, cwd }) { return ['-p', prompt, '--output-format', 'stream-json', '--force', '--trust', '--workspace', cwd, ...(resume ? ['--resume', resume] : []), ...(model ? ['--model', model] : [])]; },
    parse: parseClaudeLike,
  },

  qoder: {
    label: 'Qoder CLI', bin: 'qodercli', extraPaths: ['~/.local/bin'],
    efforts: ['low', 'medium', 'high'],
    models() { return []; },
    build({ prompt, resume, model, effort, cwd }) { return ['-p', prompt, '-o', 'stream-json', '--dangerously-skip-permissions', '-w', cwd, ...(resume ? ['-r', resume] : []), ...(model ? ['-m', model] : []), ...(effort ? ['--reasoning-effort', effort] : [])]; },
    parse: parseClaudeLike,
  },
};

// ───────── 对外 ─────────

export function which(name, extra = []) {
  if (name.includes('/')) return fs.existsSync(name) ? name : null;
  for (const dir of [...extra.map((d) => d.replace(/^~/, HOME)), ...(process.env.PATH || '').split(':')]) {
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

// overrides 来自 config.harnesses[id]：{ bin, label, models: [string | {id,label,env}], env, disabled }
export function harnessOf(id, overrides = {}) {
  const base = HARNESSES[id];
  const o = overrides[id] || {};
  if (!base) throw new Error(`不认识的 harness：${id}`);
  const h = { ...base, ...o, id, env: { ...(base.env || {}), ...(o.env || {}) } };
  h.path = which(o.bin || base.bin, base.extraPaths || []);
  return h;
}

const modelCache = new Map();
// 一个 harness 能选的模型：配置里写的优先（可以带 env，比如让 Claude Code 走模型网关），再加本机配置里发现的
export function modelsOf(id, overrides = {}) {
  const h = harnessOf(id, overrides);
  const configured = (h.models && overrides[id]?.models ? overrides[id].models : []).map((m) => (typeof m === 'string' ? { id: m } : m));
  if (!modelCache.has(id)) { let found = []; try { found = HARNESSES[id].models() || []; } catch {} modelCache.set(id, found); }
  const seen = new Set(configured.map((m) => m.id));
  return [...configured, ...modelCache.get(id).filter((m) => !seen.has(m)).map((m) => ({ id: m }))].slice(0, 60);
}
export const resetModelCache = () => modelCache.clear();

export function availableHarnesses(overrides = {}) {
  return Object.keys(HARNESSES).map((id) => harnessOf(id, overrides)).filter((h) => h.path && !h.disabled);
}
