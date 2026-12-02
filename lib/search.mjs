// 本机 agent 会话检索：把各家 harness 的会话记录（Claude Code / Codex / Qwen / Gemini / Kimi / DeepSeek Harness …）
// 抽出用户和模型说的话，进一个 node:sqlite FTS5 索引；中文切成二字词。按文件 mtime/size 增量刷新。
// 回复助手起草前用它找「我以前在哪个会话里聊过这件事」；也可以直接 `larkdesk search 关键词`。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const HOME = os.homedir();
const CJK = '\\u3400-\\u9fff\\uf900-\\ufaff';
const RUN = new RegExp(`[${CJK}]+|[^\\s${CJK}]+`, 'g');
const IS_CJK = new RegExp(`^[${CJK}]`);
const VERSION = 5;
const BODY_MAX = 80_000; // 每个会话最多索引这么多字（开头一半、结尾一半）

export function bigrams(text) {
  const out = [];
  for (const run of String(text).toLowerCase().match(RUN) || []) {
    if (!IS_CJK.test(run) || run.length === 1) out.push(run.replace(/[^\p{L}\p{N}_-]/gu, ''));
    else for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out.filter(Boolean).join(' ');
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.type === 'text' || x?.type === 'input_text' || x?.type === 'output_text' ? x.text : '')).join('\n') : '');
const noise = (t) => !t || /^<(system-reminder|command-|local-command|task-notification|environment_context|user_instructions|permissions|turn_aborted|INSTRUCTIONS)/.test(t.trim()) || /^(Caveat:|# AGENTS\.md instructions|<user_shell_command>)/.test(t.trim());

// 每种会话记录：在哪、怎么从一行里拿出 { role, text, cwd, title, id }
const SOURCES = [
  {
    agent: 'claude', root: '~/.claude/projects', match: /\.jsonl$/,
    line(d, m) {
      if (d.cwd && !m.cwd) m.cwd = d.cwd;
      if (d.sessionId && !m.id) m.id = d.sessionId;
      if (d.entrypoint && !m.entry) m.entry = d.entrypoint; // sdk-cli = claude -p（程序跑的）
      if (d.type === 'ai-title' || d.type === 'custom-title') m.title = d.aiTitle || d.customTitle || d.title || m.title;
      if (d.type === 'summary' && d.summary && !m.title) m.title = d.summary;
      if (d.isSidechain || d.isMeta) return null;
      if (d.type === 'user' || d.type === 'assistant') return { role: d.type, text: textOf(d.message?.content), ts: d.timestamp };
      return null;
    },
  },
  {
    agent: 'codex', root: '~/.codex/sessions', match: /rollout-.*\.jsonl(\.zst)?$/,
    line(d, m) {
      const p = d.payload || {};
      if (d.type === 'session_meta') { m.id = p.id; m.cwd = p.cwd; m.entry = p.source?.subagent || p.parent_thread_id ? 'subagent' : p.originator || p.source; } // codex_exec = codex exec；subagent = 自动审核等子会话
      if (d.type === 'response_item' && p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) return { role: p.role, text: textOf(p.content), ts: d.timestamp };
      if (d.type === 'event_msg' && p.type === 'thread_name_updated') m.title = p.thread_name || m.title;
      return null;
    },
  },
  {
    agent: 'qwen', root: '~/.qwen/projects', match: /\.jsonl$/,
    line(d, m) {
      if (d.cwd && !m.cwd) m.cwd = d.cwd;
      if (d.sessionId && !m.id) m.id = d.sessionId;
      if (d.type === 'user' || d.type === 'assistant') return { role: d.type, text: textOf(d.message?.content ?? d.message?.parts?.map((x) => x.text).join('')), ts: d.timestamp };
      return null;
    },
  },
  {
    agent: 'gemini', root: '~/.gemini/tmp', match: /chats\/session-.*\.jsonl?$/,
    line(d, m) {
      if (d.sessionId && !m.id) m.id = d.sessionId;
      const role = d.type === 'user' ? 'user' : d.type === 'gemini' || d.role === 'model' ? 'assistant' : null;
      return role ? { role, text: textOf(d.content) || (d.parts || []).map((x) => x.text || '').join(''), ts: d.timestamp } : null;
    },
  },
  {
    agent: 'kimi', root: '~/.kimi-code/sessions', match: /\.jsonl$/,
    line(d, m) {
      const msg = d.message || d;
      if (msg.role === 'user' || msg.role === 'assistant') return { role: msg.role, text: textOf(msg.content) };
      return null;
    },
  },
  {
    agent: 'dsh', root: '~/.dsh/sessions', match: /\.jsonl$/,
    line(d) {
      const msg = d.message || d;
      if (msg.role === 'user' || msg.role === 'assistant') return { role: msg.role, text: textOf(msg.content) };
      return null;
    },
  },
];

function* walk(dir, depth = 0) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 6 && e.name !== 'subagents' && e.name !== 'tool-results') yield* walk(p, depth + 1); }
    else yield p;
  }
}

function readLines(file) {
  if (file.endsWith('.zst')) {
    try { return execFileSync('zstd', ['-dcq', file], { maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').split('\n'); } catch { return []; }
  }
  try { return fs.readFileSync(file, 'utf8').split('\n'); } catch { return []; }
}

// 一个会话文件 → 一条索引
export function extract(src, file) {
  const m = { id: null, cwd: null, title: null };
  const parts = [];
  let first = null, last = null, n = 0, size = 0;
  for (const line of readLines(file)) {
    if (!line || line[0] !== '{') continue;
    if (src.agent === 'claude' && !/"type":"(user|assistant|ai-title|custom-title|summary)"/.test(line) && m.cwd) continue; // 大文件先按字面筛
    let d; try { d = JSON.parse(line); } catch { continue; }
    const r = src.line(d, m);
    if (!r || noise(r.text)) continue;
    const t = r.text.trim().slice(0, 4000);
    if (r.role === 'user' && !first) first = t;
    if (r.ts) last = r.ts;
    n++;
    parts.push(`${r.role === 'user' ? '问' : '答'}：${t}`);
    size += t.length;
  }
  if (!parts.length) return null;
  let body = parts.join('\n');
  if (body.length > BODY_MAX) body = `${body.slice(0, BODY_MAX / 2)}\n…\n${body.slice(-BODY_MAX / 2)}`;
  const id = m.id || path.basename(file).replace(/\.jsonl(\.zst)?$/, '').replace(/^rollout-[\dT-]+-/, '');
  return { agent: src.agent, id, cwd: m.cwd || '', headless: /^(sdk-cli|codex_exec|exec|subagent)$/.test(m.entry || '') ? 1 : 0, title: (m.title || first || '').replace(/\s+/g, ' ').slice(0, 120), body, messages: n, updated: last };
}

export function openIndex(dbPath = defaultIndexPath()) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: 15_000 });
  try { db.exec('PRAGMA journal_mode = WAL'); } catch {}
  db.exec('PRAGMA synchronous = NORMAL');
  const v = (() => { try { return db.prepare("SELECT v FROM meta WHERE k = 'version'").get()?.v; } catch { return null; } })();
  if (Number(v) !== VERSION) {
    db.exec('DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS fts; DROP TABLE IF EXISTS meta;');
    db.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE docs (rowid INTEGER PRIMARY KEY, path TEXT UNIQUE, agent TEXT, session_id TEXT, cwd TEXT, title TEXT, body TEXT, messages INTEGER, updated TEXT, mtime REAL, size INTEGER, headless INTEGER DEFAULT 0);
      CREATE VIRTUAL TABLE fts USING fts5(title, body, tokenize = 'unicode61');`);
    db.prepare("INSERT INTO meta VALUES ('version', ?)").run(String(VERSION));
  }
  return db;
}
export const defaultIndexPath = () => path.join(process.env.LARKDESK_HOME || path.join(HOME, '.larkdesk'), 'sessions.sqlite');

// 增量刷新：新文件、变了的文件重新抽；删掉的文件从索引里去掉。days：只看最近这么多天改过的（第一次建索引别把几年的都读一遍）
export function refresh(db, { days = 120, budgetMs = Infinity, onProgress, sources = SOURCES } = {}) {
  const since = Date.now() - days * 86400_000;
  const known = new Map(db.prepare('SELECT path, mtime, size, rowid FROM docs').all().map((r) => [r.path, r]));
  const seen = new Set();
  const del = db.prepare('DELETE FROM docs WHERE rowid = ?'), delF = db.prepare('DELETE FROM fts WHERE rowid = ?');
  const ins = db.prepare('INSERT INTO docs (path, agent, session_id, cwd, title, body, messages, updated, mtime, size, headless) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insF = db.prepare('INSERT INTO fts (rowid, title, body) VALUES (?, ?, ?)');
  const t0 = Date.now();
  let changed = 0, scanned = 0, done = true;
  for (const src of sources) {
    for (const file of walk(src.root.replace(/^~/, HOME))) {
      if (!src.match.test(file)) continue;
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.mtimeMs < since) continue;
      seen.add(file); scanned++;
      const k = known.get(file);
      if (k && k.mtime === st.mtimeMs && k.size === st.size) continue;
      if (Date.now() - t0 > budgetMs) { done = false; continue; }
      const doc = extract(src, file);
      db.exec('BEGIN');
      try {
        if (k) { del.run(k.rowid); delF.run(k.rowid); }
        if (doc) {
          const r = ins.run(file, doc.agent, doc.id, doc.cwd, doc.title, doc.body, doc.messages, doc.updated || new Date(st.mtimeMs).toISOString(), st.mtimeMs, st.size, doc.headless);
          insF.run(r.lastInsertRowid, bigrams(doc.title), bigrams(doc.body));
        } else {
          // 空会话也记一笔，下次不用再读
          const r = ins.run(file, src.agent, '', '', '', '', 0, new Date(st.mtimeMs).toISOString(), st.mtimeMs, st.size, 0);
          insF.run(r.lastInsertRowid, '', '');
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      changed++;
      if (onProgress && changed % 200 === 0) onProgress({ changed, scanned });
    }
  }
  if (done) for (const [p, k] of known) if (!seen.has(p)) { del.run(k.rowid); delF.run(k.rowid); }
  return { changed, scanned, done, ms: Date.now() - t0 };
}

const STOP = /是不是|看一下|看看|一下|这个|那个|可以|我们|你们|他们|什么|怎么|帮忙|麻烦|谢谢|好的|现在|还是|就是|然后|没有|如果|因为|所以|已经|还有|一个|这边|那边|帮我|给我|继续/g;

export function search(db, q, { limit = 6, agent, cwd, exclude = [], interactive = false } = {}) {
  const terms = [...new Set(bigrams(String(q).replace(STOP, ' ')).split(' ').filter((t) => t.length > 1 || /[\p{L}\p{N}]/u.test(t)))].slice(0, 40);
  if (!terms.length) return [];
  const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
  const where = [agent && 'd.agent = :agent', cwd && 'd.cwd LIKE :cwd', interactive && 'd.headless = 0'].filter(Boolean).join(' AND ');
  const rows = db.prepare(`SELECT d.*, bm25(fts, 3.0, 1.0) AS score FROM fts JOIN docs d ON d.rowid = fts.rowid
    WHERE fts MATCH :match AND d.messages > 0 ${where ? `AND ${where}` : ''} ORDER BY score LIMIT :n`)
    .all({ match, n: limit * 3 + (exclude.length ? 60 : 0), ...(agent ? { agent } : {}), ...(cwd ? { cwd: `${cwd}%` } : {}) });
  // 同一个会话只留一条（codex 的会话可能被拆成好几个文件）
  const seen = new Set();
  return rows.filter((r) => !exclude.some((x) => x && `${r.cwd}/`.startsWith(`${x.replace(/\/+$/, '')}/`))).filter((r) => !seen.has(`${r.agent}:${r.session_id}`) && seen.add(`${r.agent}:${r.session_id}`)).slice(0, limit).map((r) => ({
    agent: r.agent, sessionId: r.session_id, title: r.title, cwd: r.cwd, updatedAt: r.updated, messageCount: r.messages, score: -r.score,
    evidence: { snippet: snippet(r.body, terms) }, source: { filePath: r.path }, resumeCommand: resumeCommand(r),
  }));
}

function snippet(body, terms) {
  const lower = body.toLowerCase();
  let best = -1, bestHits = 0;
  // 找命中词最密的那一段
  for (const t of terms.slice(0, 12)) {
    for (let i = lower.indexOf(t); i >= 0 && i < lower.length; i = lower.indexOf(t, i + 200)) {
      const win = lower.slice(Math.max(0, i - 60), i + 140);
      const hits = terms.reduce((n, x) => n + (win.includes(x) ? 1 : 0), 0);
      if (hits > bestHits) { bestHits = hits; best = i; }
      if (bestHits >= terms.length) break;
    }
  }
  if (best < 0) return body.slice(0, 160).replace(/\s+/g, ' ');
  return `…${body.slice(Math.max(0, best - 60), best + 140).replace(/\s+/g, ' ')}…`;
}

const RESUME = { claude: 'claude --resume', codex: 'codex resume', qwen: 'qwen --resume', gemini: 'gemini --resume', kimi: 'kimi -S', dsh: 'dsh --session-id' };
const resumeCommand = (r) => (r.cwd && RESUME[r.agent] ? `cd '${r.cwd}' && ${RESUME[r.agent]} '${r.session_id}'` : '');
