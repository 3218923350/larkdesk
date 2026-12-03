// larkdesk 主进程：收飞书消息和卡片回调 → 建会话群 → 每轮起一个 harness 子进程 → 结果实时画在卡片上。
// 可选：带起回复助手子进程（别人找你 → 起草 → 草稿卡），它点「开群跟进」时通过 requests/ 目录交给这里建群。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { feishu, sleep } from './feishu.mjs';
import { loadConfig, expandEnv } from './config.mjs';
import { consume } from './inbound.mjs';
import { store } from './store.mjs';
import { isPassive, toPrompt } from './message.mjs';
import { units, fit, turnCard, pingText } from './render.mjs';
import { DEFAULT, NO_REPO, EFFORT_LABEL, chatLink, consoleCard, createdCard, creatingCard, failedCard, heldCard, helpText, listCard, localCard, modelLabel, noticeCard, sessionCard } from './cards.mjs';
import { availableHarnesses, harnessOf, modelsOf, HARNESSES } from './harness/index.mjs';
import { runTurn } from './harness/run.mjs';
import { createWorktree, removeWorktree } from './workspace.mjs';
import { openIndex, search as searchIndex } from './search.mjs';
import { slug } from './util.mjs';
import { listProjects, makeProject, resetProjects, gitRoot } from './projects.mjs';

// launchd 下没有登录 shell 的环境（模型网关的 key 之类在 ~/.zshrc 里）：启动时从登录 shell 拿一份
function loadShellEnv() {
  if (process.env.LARKDESK_SHELL_ENV === '0') return;
  try {
    const sh = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(sh, ['-ilc', 'env -0'], { timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    for (const kv of out.split('\0')) { const i = kv.indexOf('='); if (i > 0) { const k = kv.slice(0, i); if (!(k in process.env) || k === 'PATH') process.env[k] = kv.slice(i + 1); } }
  } catch {}
  // 登录 shell 的 PATH 可能把别的 node 排在前面（比如 Homebrew 的坏了）：子进程统一用跑我们的这个 node
  process.env.PATH = `${path.dirname(process.execPath)}:${process.env.PATH}`;
}
loadShellEnv();

const CFG = loadConfig();
const DIR = CFG.home;
fs.mkdirSync(DIR, { recursive: true });
const LARK_ENV = { ...process.env, LARKSUITE_CLI_CONFIG_DIR: CFG.larkCliConfigDir };
const f = feishu({ appId: CFG.appId, secret: CFG.secret });
const st = store(path.join(DIR, 'state.json'), { sessions: {}, seen: {}, cards: {}, last: {}, consoles: {} });
const S = st.data.sessions;
const LOG = path.join(DIR, 'larkdesk.log');
function log(...a) {
  const line = `${new Date().toISOString()} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG, `${line}\n`); } catch {}
}
const rt = new Map(); // chatId → { chain, buf, bufTimer, run }
const R = (chatId) => { if (!rt.has(chatId)) rt.set(chatId, { chain: Promise.resolve(), buf: [], bufTimer: null, run: null }); return rt.get(chatId); };
const serial = (chatId, fn) => { const r = R(chatId); const p = r.chain.then(fn).catch((e) => log('ERR', chatId, e.stack || e.message)); r.chain = p; return p; };

const harnesses = () => availableHarnesses(CFG.harnesses);
const projects = () => listProjects({ repos: CFG.repos, roots: CFG.repoRoots, db: index(), exclude: [CFG.worktreeRoot, CFG.scratchDir, DIR] });
const modelsFor = (id) => modelsOf(id, CFG.harnesses);
const hLabel = (id) => HARNESSES[id] ? harnessOf(id, CFG.harnesses).label : id;

// ───────────── 卡片（CardKit 卡片实体：建一次，按 card_id 整卡更新，sequence 递增）─────────────
async function newCard(chatId, card, replyTo) {
  const cardId = await f.createCard(card);
  const messageId = replyTo ? await f.replyCardId(replyTo, cardId).catch(() => f.sendCardId(chatId, cardId)) : await f.sendCardId(chatId, cardId);
  st.data.cards[messageId] = { cardId, seq: 1, at: Date.now() };
  st.save();
  return { cardId, messageId };
}
const cardChains = new Map();
function setCard(ref, card) {
  const c = st.data.cards[ref.messageId];
  const id = ref.cardId || c?.cardId;
  if (!id || !c) return Promise.resolve();
  const p = (cardChains.get(id) || Promise.resolve()).then(async () => {
    for (let i = 0; ; i++) {
      c.seq = (c.seq || 1) + (i ? 20 : 1);
      try { await f.updateCard(id, card, c.seq); break; } catch (e) { if (e.code !== 300317 || i) throw e; } // sequence 冲突：跳一大步再试
    }
    st.save();
  });
  cardChains.set(id, p.catch(() => {}));
  return p;
}
const cardRef = (messageId) => (st.data.cards[messageId] ? { messageId, cardId: st.data.cards[messageId].cardId } : null);
const notice = (chatId, text, replyTo) => newCard(chatId, noticeCard(text), replyTo).catch((e) => log('ERR notice', e.message));

// ───────────── 控制台 ─────────────
function consoleOf(harness) {
  const hs = harnesses();
  const h = hs.find((x) => x.id === harness) || hs.find((x) => x.id === (st.data.last.harness || CFG.defaults.harness)) || hs[0];
  return consoleCard({ harnesses: hs, harness: h.id, models: modelsFor(h.id), repos: projects(), last: st.data.last, docUrl: CFG.docUrl, projectsDir: CFG.projectsDir });
}
const sendConsole = (chatId, harness) => newCard(chatId, consoleOf(harness));

async function create(chatId, messageId, harness, form) {
  const h = harnessOf(harness, CFG.harnesses);
  if (!h.path) return notice(chatId, `没找到 \`${h.bin}\`，先装好它`);
  const model = form.model && form.model !== DEFAULT ? form.model : '';
  const effort = form.effort && form.effort !== DEFAULT ? form.effort : '';
  let repo = projects().find((r) => r.id === form.repo);
  const first = String(form.first || '').trim();
  const fresh = String(form.repo_new || '').trim();
  const name = slug(String(form.name || '').trim() || first.slice(0, 30));
  const mInfo = modelsFor(harness).find((m) => m.id === model);
  const desc = `${h.label} · ${mInfo ? modelLabel(mInfo) : model || '默认模型'}${effort ? ` · 思考${EFFORT_LABEL[effort] || effort}` : ''}`;
  const ref = cardRef(messageId);
  let title = `${fresh ? fresh.replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop() : repo?.name || '临时目录'}/${name}`;
  if (ref) await setCard(ref, creatingCard({ title, detail: desc })).catch(() => {});
  st.data.last = { harness, model, effort, repo: form.repo, mode: form.mode };

  let cwd, worktree = null, branch = null;
  try {
    if (fresh) { // 填了新项目：名字 / git 地址 / 本机路径
      if (ref) await setCard(ref, creatingCard({ title: fresh, detail: `${desc}\n${/^(git@|https?:)/.test(fresh) ? '正在克隆…' : '正在准备项目目录…'}` })).catch(() => {});
      const p = await makeProject(fresh, { projectsDir: CFG.projectsDir });
      resetProjects();
      const root = gitRoot(p.path) || p.path;
      repo = { id: '', path: root, name: path.basename(root) };
      if (p.kind !== 'existing' || gitRoot(p.path) !== p.path) form.mode = 'repo'; // 新建 / 刚克隆的、不是 git 仓库的目录：直接在里面跑，不另开工作树
      title = `${repo.name}/${name}`;
      log('project', p.kind, p.path);
    }
    if (!repo) { cwd = path.join(CFG.scratchDir, name + '-' + Date.now().toString(36).slice(-4)); fs.mkdirSync(cwd, { recursive: true }); }
    else if (form.mode === 'repo') cwd = repo.path;
    else { worktree = await createWorktree({ repoPath: repo.path, name, root: CFG.worktreeRoot }); cwd = worktree.path; branch = worktree.branch; }
  } catch (e) {
    const card = failedCard('新建工作目录失败', e.message);
    return ref ? setCard(ref, card) : newCard(chatId, card);
  }
  const s = {
    chatId: null, harness, model, effort, modelLabel: mInfo ? modelLabel(mInfo) : model, cwd, repo: repo?.name || '', repoPath: repo?.path || '',
    worktree: !!worktree, branch, name, title: '', sessionId: null, turns: 0, createdAt: Date.now(), lastAt: Date.now(), closed: false,
  };
  try {
    s.chatId = await f.createChat({ name: `${title}`.slice(0, 60), description: `${desc} · ${cwd}`, users: [CFG.owner], owner: CFG.owner });
  } catch (e) {
    if (worktree) await removeWorktree({ repoPath: repo.path, path: cwd }).catch(() => {});
    const card = failedCard('建群失败', e.message);
    return ref ? setCard(ref, card) : newCard(chatId, card);
  }
  S[s.chatId] = s; st.save();
  log('create', s.chatId, harness, model || '-', cwd);
  await postHeader(s);
  await f.sendText(s.chatId, `在这个群里说话就是跟 ${h.label} 说。/help 看命令`).catch(() => {});
  const done = createdCard({ title, detail: `${desc}\n目录：\`${cwd}\``, chatId: s.chatId });
  if (ref) await setCard(ref, done).catch(() => {}); else await newCard(chatId, done);
  await sendConsole(chatId, harness).catch(() => {}); // 再给一张新的，方便接着开
  if (first) serial(s.chatId, () => submit(s, first, [], 'first'));
}

async function postHeader(s) {
  s.header = await newCard(s.chatId, headerCard(s));
  st.save();
  await f.pin(s.header.messageId).catch((e) => log('pin', e.message));
}
const headerCard = (s) => sessionCard(s, { harnesses: harnesses(), models: modelsFor(s.harness), running: !!R(s.chatId).run });
const refreshHeader = (s) => (s.header ? setCard(s.header, headerCard(s)).catch((e) => log('ERR header', e.message)) : null);

// ───────────── 一轮 ─────────────
function sessionEnv(s) {
  const m = modelsFor(s.harness).find((x) => x.id === s.model);
  return { ...expandEnv(harnessOf(s.harness, CFG.harnesses).env || {}), ...expandEnv(m?.env || {}), ...(s.link?.env || {}), LARKDESK_CHAT: s.chatId, LARKDESK_CWD: s.cwd };
}

async function submit(s, text, messageIds = [], source = 'feishu') {
  const r = R(s.chatId);
  s.closed = false;
  const h = harnessOf(s.harness, CFG.harnesses);
  if (s.link?.launch?.claude) h.path = s.link.launch.claude;
  if (!h.path) return notice(s.chatId, `没找到 \`${h.bin}\``);
  let prompt = text;
  if (s.link) { // 回复助手交过来的会话：你说的话写进授权文件；第一句套上它给的说明
    authorize(s.link.ctx, text);
    if (!s.link.started && s.link.preamble) prompt = s.link.preamble.replaceAll('{{text}}', () => text);
    s.link.started = true;
  }
  const turn = { status: 'running', startedAt: Date.now(), blocks: [], prompt: text, source, cards: [], lastRender: 0, msgIds: messageIds, tag: hLabel(s.harness) };
  s.turn = turn;
  for (const id of messageIds) f.react(id, 'Get').catch(() => {});
  const replyTo = messageIds[messageIds.length - 1];
  const tools = new Map();
  const lastBlock = () => turn.blocks[turn.blocks.length - 1];
  const onEvent = (e) => {
    if (e.t === 'session' && e.id && e.id !== s.sessionId) { s.sessionId = e.id; st.save(); }
    if (e.t === 'text') turn.blocks.push({ type: 'text', text: e.text });
    if (e.t === 'delta') { const b = lastBlock(); if (b?.type === 'text' && b.key === e.key) b.text += e.text; else turn.blocks.push({ type: 'text', text: e.text, key: e.key }); }
    if (e.t === 'tool') {
      const t = { id: e.id, name: e.name || 'tool', input: e.input && typeof e.input === 'object' ? e.input : { command: String(e.input ?? '') }, status: 'running' };
      tools.set(e.id, t);
      const b = lastBlock();
      if (b?.type === 'tools') b.tools.push(t); else turn.blocks.push({ type: 'tools', tools: [t] });
    }
    if (e.t === 'result') { const t = tools.get(e.id); if (t) { t.status = e.ok ? 'ok' : 'error'; t.result = e.output; } }
    if (e.t !== 'session') render(s, turn);
  };
  const runner = runTurn(h, {
    prompt, cwd: s.cwd, resume: s.sessionId, model: s.model, effort: s.effort, env: sessionEnv(s),
    extraArgs: s.link?.launch?.args, timeoutMs: CFG.turnTimeoutMin * 60_000, onEvent,
  });
  r.run = runner;
  refreshHeader(s);
  log('turn', s.chatId, s.harness, s.model || '-', s.sessionId || 'new', runner.argv.slice(0, 2).join(' '));
  await render(s, turn, true, replyTo);
  const res = await runner.promise;
  r.run = null;
  const d = res.done || {};
  if (res.killed === 'interrupt') { turn.status = 'interrupted'; }
  else if (d.ok) turn.status = 'done';
  else { turn.status = 'error'; turn.note = d.error || '出错了'; turn.blocks.push({ type: 'text', text: `${d.error || '出错了'}`, error: true }); }
  if (!turn.blocks.some((b) => b.type === 'text') && d.final) turn.blocks.push({ type: 'text', text: d.final });
  turn.endedAt = Date.now();
  if (res.sessionId) s.sessionId = res.sessionId;
  s.turns = (s.turns || 0) + 1; s.lastAt = Date.now();
  if (!s.title && text) { s.title = text.replace(/@\S+\s*/g, '').replace(/\s+/g, ' ').trim().slice(0, 24); f.updateChat(s.chatId, { name: `${s.repo || '临时'}/${s.name} · ${s.title}`.slice(0, 60) }).catch(() => {}); }
  st.save();
  await render(s, turn, true);
  if (turn.status !== 'interrupted') { // 卡片更新不产生未读：补一句，群才会有红点
    await f.sendText(s.chatId, pingText(turn, CFG.owner)).catch(() => {});
    for (const id of messageIds) f.react(id, 'DONE').catch(() => {});
  }
  refreshHeader(s);
  log('turn-end', s.chatId, turn.status, Math.round((turn.endedAt - turn.startedAt) / 1000) + 's', (d.error || '').slice(0, 120));
  // 跑着的时候说的话：这轮完了一起发
  const q = s.queue;
  if (q?.length) { s.queue = []; st.save(); await submit(s, q.map((x) => x.text).join('\n\n'), q.flatMap((x) => x.ids), 'feishu'); }
}

async function render(s, turn, force = false, replyTo) {
  if (!force && Date.now() - (turn.lastRender || 0) < 1200) { // 节流：最后一次一定画上
    clearTimeout(turn._timer);
    turn._timer = setTimeout(() => render(s, turn, true), 1300);
    return;
  }
  clearTimeout(turn._timer);
  turn.lastRender = Date.now();
  const p = (turn._chain || Promise.resolve()).then(async () => {
    try {
      const live = turn.status === 'running';
      const us = units({ ...turn, blocks: [...turn.blocks, ...(s.queue?.length && live ? s.queue.map((x) => ({ type: 'steer', text: `（排队）${x.text}` })) : [])] }, live, turn.maxChars);
      let from = 0, k = 0;
      do {
        const n = us.length ? Math.max(1, fit(us, from, turn.maxChars)) : 0;
        const card = turnCard(turn, k, us.slice(from, from + n).map((u) => u.el), { last: from + n >= us.length, chatId: s.chatId });
        const c = turn.cards[k];
        const sig = JSON.stringify(card);
        if (c) { if (c._sig !== sig) { await setCard(c, card); c._sig = sig; } }
        else turn.cards[k] = { ...(await newCard(s.chatId, card, k === 0 ? replyTo : undefined)), _sig: sig };
        from += n; k++;
      } while (from < us.length && k < 10);
    } catch (e) {
      if (e.code === 200860 && (turn.maxChars || 12000) > 1500) { turn.maxChars = Math.floor((turn.maxChars || 12000) / 2); log('card-too-big', s.chatId, turn.maxChars); return render(s, turn, true); }
      log('ERR render', e.message);
    }
  });
  turn._chain = p.catch(() => {});
  return p;
}

function authorize(ctxFile, text) {
  if (!ctxFile || !String(text).trim()) return;
  try {
    const ctx = JSON.parse(fs.readFileSync(ctxFile, 'utf8'));
    ctx.authText = String(text).trim();
    fs.writeFileSync(`${ctxFile}.tmp`, JSON.stringify(ctx)); fs.renameSync(`${ctxFile}.tmp`, ctxFile);
  } catch (e) { log('ERR authorize', e.message); }
}

async function stop(s) {
  const r = R(s.chatId);
  if (s.queue?.length) { s.queue = []; st.save(); }
  if (!r.run) return notice(s.chatId, '现在没在跑');
  r.run.interrupt();
}

// ───────────── 会话设置 ─────────────
async function setHarness(s, id) {
  if (id === s.harness) return;
  if (R(s.chatId).run) return notice(s.chatId, '正在跑，先 /stop 或等这轮完了再换');
  const old = hLabel(s.harness);
  s.harness = id; s.model = ''; s.effort = ''; s.modelLabel = ''; s.sessionId = null; s.turns = 0; st.save();
  await refreshHeader(s);
  return notice(s.chatId, `已从 ${old} 换成 **${hLabel(id)}**（默认模型）。各家的会话不通用：下一句开始是新对话，之前的上下文要再交代一下。`);
}
async function setModel(s, model) {
  model = model === DEFAULT ? '' : model;
  if (model === s.model) return;
  const m = modelsFor(s.harness).find((x) => x.id === model);
  s.model = model; s.modelLabel = m ? modelLabel(m) : model; st.save();
  await refreshHeader(s);
  return notice(s.chatId, `模型换成 **${s.modelLabel || '默认'}**，从下一句开始生效，对话接着之前的。`);
}
async function setEffort(s, e) {
  s.effort = e === DEFAULT ? '' : e; st.save();
  await refreshHeader(s);
  return notice(s.chatId, `思考强度：${s.effort ? EFFORT_LABEL[s.effort] || s.effort : '默认'}`);
}
async function reset(s) {
  if (R(s.chatId).run) return notice(s.chatId, '正在跑，先 /stop');
  s.sessionId = null; s.turns = 0; st.save();
  await refreshHeader(s);
  return notice(s.chatId, '🆕 新对话：下一句开始不带之前的上下文');
}
async function closeSession(s, remove) {
  if (R(s.chatId).run) { R(s.chatId).run.interrupt(); await sleep(1500); }
  s.closed = true; st.save();
  if (!remove) {
    await refreshHeader(s);
    f.updateChat(s.chatId, { name: `【已结束】${s.repo || '临时'}/${s.name}${s.title ? ` · ${s.title}` : ''}`.slice(0, 60) }).catch(() => {});
    return notice(s.chatId, '会话已结束。再说话会接着这个会话。');
  }
  try { if (s.worktree) await removeWorktree({ repoPath: s.repoPath, path: s.cwd }); } catch (e) { return notice(s.chatId, `删除工作树失败：${e.message}`); }
  s.removed = true; st.save();
  await notice(s.chatId, '工作树已删除，群马上解散。');
  await sleep(1500);
  await f.dissolveChat(s.chatId).catch((e) => log('ERR dissolve', e.message));
}

// ───────────── 我的会话 / 本机会话 ─────────────
const showList = (chatId, ref) => {
  const card = listCard(Object.values(S).filter((s) => !s.removed).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0)));
  return ref ? setCard(ref, card) : newCard(chatId, card);
};

let IDX = null;
const index = () => (IDX ||= openIndex(path.join(DIR, 'sessions.sqlite')));
const RESUMABLE = new Set(['claude', 'codex', 'qwen', 'gemini', 'kimi', 'dsh']);
function localSessions(q, agent) {
  const db = index();
  const rows = q ? searchIndex(db, q, { limit: 12, agent: agent || undefined, exclude: CFG.search.exclude, interactive: true })
    : db.prepare(`SELECT agent, session_id AS sessionId, cwd, title, updated AS updatedAt, body FROM docs WHERE messages > 0 AND headless = 0 ${agent ? 'AND agent = ?' : ''} ORDER BY mtime DESC LIMIT 60`).all(...(agent ? [agent] : []))
      .filter((r) => !CFG.search.exclude.some((x) => `${r.cwd}/`.startsWith(`${x}/`))).slice(0, 12);
  const inFeishu = new Map(Object.values(S).filter((s) => !s.removed && s.sessionId).map((s) => [`${s.harness}:${s.sessionId}`, s.chatId]));
  return rows.map((r) => ({ ...r, agentLabel: hLabel(r.agent), snippet: r.evidence?.snippet || '', resumable: RESUMABLE.has(r.agent) && !!r.cwd && fs.existsSync(r.cwd) && !!harnessOf(r.agent, CFG.harnesses).path, chatId: inFeishu.get(`${r.agent}:${r.sessionId}`) }));
}
const showLocal = (chatId, ref, q = '', agent = '') => {
  const card = localCard(localSessions(q, agent), { q, agents: harnesses().filter((h) => RESUMABLE.has(h.id)) });
  return ref ? setCard(ref, card) : newCard(chatId, card);
};

async function attach(chatId, v) {
  const existing = Object.values(S).find((s) => !s.removed && s.harness === v.agent && s.sessionId === v.id);
  if (existing) return notice(chatId, `已经在飞书里了：[进群](${chatLink(existing.chatId)})`);
  const name = slug(v.title || path.basename(v.cwd));
  const s = { chatId: null, harness: v.agent, model: '', effort: '', modelLabel: '', cwd: v.cwd, repo: path.basename(v.cwd), repoPath: '', worktree: false, branch: null,
    name, title: v.title || '', sessionId: v.id, turns: 0, createdAt: Date.now(), lastAt: Date.now(), closed: false, attached: true };
  s.chatId = await f.createChat({ name: `${s.repo}/${name}`.slice(0, 60), description: `${hLabel(v.agent)} · ${v.cwd}`, users: [CFG.owner], owner: CFG.owner });
  S[s.chatId] = s; st.save();
  await postHeader(s);
  await f.sendText(s.chatId, `接上了电脑上的 ${hLabel(v.agent)} 会话「${v.title || v.id}」，在这里说话就接着聊。电脑上那个终端别同时用。`).catch(() => {});
  log('attach', s.chatId, v.agent, v.id);
  return notice(chatId, `已接上：[进群](${chatLink(s.chatId)})`);
}

// ───────────── 回复助手交过来的会话（草稿卡上点「开群跟进」）─────────────
const REQUESTS = path.join(DIR, 'requests');
const adopting = new Set();
function pendingRequests() {
  let names; try { names = fs.readdirSync(REQUESTS); } catch { return []; }
  const done = new Set(names.filter((n) => n.endsWith('.done.json')).map((n) => n.slice(0, -10)));
  return names.filter((n) => n.endsWith('.json') && !n.endsWith('.done.json') && !done.has(n.slice(0, -5))).map((n) => {
    const id = n.slice(0, -5);
    try { return { id, req: JSON.parse(fs.readFileSync(path.join(REQUESTS, n), 'utf8')) }; } catch (e) { return { id, error: e.message }; }
  });
}
const answerRequest = (id, result) => fs.writeFileSync(path.join(REQUESTS, `${id}.done.json`), JSON.stringify(result));
async function adopt({ id, req, error }) {
  if (adopting.has(id)) return;
  adopting.add(id);
  try {
    if (req?.kind === 'task') return await startTask(id, req);
    const why = error || (!req?.session ? '缺 session' : !req?.cwd ? '缺 cwd' : null);
    if (why) return answerRequest(id, { error: why });
    const existing = Object.values(S).find((s) => !s.removed && s.sessionId === req.session && s.cwd === req.cwd);
    if (existing) return answerRequest(id, { chat_id: existing.chatId });
    const launch = req.launch || {};
    const s = {
      chatId: null, harness: req.harness || 'claude', model: req.model || '', effort: '', modelLabel: req.label || '回复助手的会话', cwd: req.cwd, repo: '回复助手', repoPath: '', worktree: false, branch: null,
      name: slug(req.title).slice(0, 20), title: req.title, sessionId: req.session, turns: 0, createdAt: Date.now(), lastAt: Date.now(), closed: false,
      link: { id, ctx: req.ctx || null, preamble: req.preamble || '', started: false, launch, env: { ...(launch.env || {}), ...(launch.path ? { PATH: `${launch.path}:${process.env.PATH}` } : {}) } },
    };
    s.chatId = await f.createChat({ name: `跟进：${req.title}`.slice(0, 60), description: req.cwd, users: [CFG.owner], owner: CFG.owner });
    S[s.chatId] = s; st.save();
    await postHeader(s);
    if (req.intro) await notice(s.chatId, req.intro);
    answerRequest(id, { chat_id: s.chatId });
    log('adopt', id, s.chatId, req.session);
  } catch (e) {
    log('ERR adopt', id, e.message);
    answerRequest(id, { error: e.message.slice(0, 300) });
  } finally { adopting.delete(id); }
}

// 回复助手任务卡上点「开工」：在那个仓库开工作树、建群、任务描述当第一句发给 agent
async function startTask(id, req) {
  const harness = HARNESSES[req.harness] && harnessOf(req.harness, CFG.harnesses).path ? req.harness : 'claude';
  const wt = await createWorktree({ repoPath: req.repo, name: req.name || slug(req.title), root: CFG.worktreeRoot });
  const s = { chatId: null, harness, model: '', effort: '', modelLabel: '', cwd: wt.path, repo: path.basename(req.repo), repoPath: req.repo, worktree: true, branch: wt.branch,
    name: wt.name, title: req.title, sessionId: null, turns: 0, createdAt: Date.now(), lastAt: Date.now(), closed: false };
  s.chatId = await f.createChat({ name: `任务：${req.title}`.slice(0, 60), description: `${hLabel(harness)} · ${wt.path}`, users: [CFG.owner], owner: CFG.owner });
  S[s.chatId] = s; st.save();
  await postHeader(s);
  answerRequest(id, { chat_id: s.chatId, worktree: wt.name });
  log('task', id, s.chatId, wt.path);
  serial(s.chatId, () => submit(s, req.prompt, [], 'first'));
}

// ───────────── 收消息 ─────────────
const plain = (c) => { let t; try { t = JSON.parse(c).text ?? c; } catch { t = String(c || ''); } return String(t).replace(/<at [^>]*>[^<]*<\/at>\s*/g, '').replace(/^@_user_\d+\s*/g, ''); };
async function onMessage(ev) {
  const id = ev.message_id;
  if (!id || st.data.seen[id]) return;
  st.data.seen[id] = Date.now(); st.save();
  if (ev.sender_type !== 'user' || ev.sender_id !== CFG.owner) return;
  if (ev.chat_type === 'p2p') {
    const text = plain(ev.content).trim();
    if (/^(列表|会话|list|ls)$/i.test(text)) return showList(ev.chat_id);
    if (/^(本机|本地|local)(\s+.*)?$/i.test(text)) return showLocal(ev.chat_id, null, text.replace(/^\S+\s*/, ''));
    if (/^(帮助|help|\/help)$/i.test(text)) return notice(ev.chat_id, helpText());
    return sendConsole(ev.chat_id);
  }
  const s = S[ev.chat_id];
  if (!s || s.removed) return;
  const r = R(s.chatId);
  r.buf.push(ev);
  clearTimeout(r.bufTimer);
  r.bufTimer = setTimeout(() => { const batch = r.buf.splice(0); onBatch(s, batch).catch((e) => log('ERR batch', e.stack || e.message)); }, 1500); // 转发 + 补一句常常是连着来的
}

async function onBatch(s, batch) {
  const media = path.join(DIR, 'media', s.chatId);
  const items = [];
  for (const ev of batch) {
    try { items.push({ ...(await toPrompt(f, ev.message_id, media, BOT.openId)), id: ev.message_id }); } catch (e) { log('ERR toPrompt', e.message); items.push({ text: plain(ev.content), type: ev.message_type, id: ev.message_id }); }
  }
  const one = items.length === 1 && items[0].type === 'text' ? items[0].text.trim() : null;
  if (one && /^\/(stop|esc|中断|停)$/i.test(one)) return stop(s);
  if (one && /^\/(new|reset|新对话)$/i.test(one)) return reset(s);
  if (one && /^\/(help|帮助)$/i.test(one)) return notice(s.chatId, helpText());
  if (one && /^\/(status|状态)$/i.test(one)) return refreshHeader(s)?.then(() => notice(s.chatId, `${hLabel(s.harness)} · ${s.modelLabel || s.model || '默认模型'} · ${R(s.chatId).run ? '正在跑' : '空闲'} · 会话 ${s.sessionId || '还没开始'}`));
  if (one && /^\/harness(\s+.*)?$/i.test(one)) {
    const want = one.replace(/^\/harness\s*/i, '').trim().toLowerCase();
    const hs = harnesses();
    const h = hs.find((x) => x.id === want) || hs.find((x) => x.label.toLowerCase().includes(want));
    if (!want || !h) return notice(s.chatId, `可选：${hs.map((x) => `\`${x.id}\`（${x.label}）`).join('、')}`);
    return setHarness(s, h.id);
  }
  if (one && /^\/model(\s+.*)?$/i.test(one)) {
    const want = one.replace(/^\/model\s*/i, '').trim();
    const ms = modelsFor(s.harness);
    if (!want) return notice(s.chatId, `${hLabel(s.harness)} 可选：\n${ms.map((m) => `- \`${m.id}\`${m.label ? ` ${m.label}` : ''}`).join('\n') || '（读不到列表，直接写模型名也行）'}`);
    const m = ms.find((x) => x.id === want) || ms.find((x) => x.id.toLowerCase().includes(want.toLowerCase()) || (x.label || '').toLowerCase().includes(want.toLowerCase()));
    return setModel(s, m ? m.id : want);
  }
  const typed = items.filter((x) => !isPassive(x.type));
  if (!typed.length) { // 只有转发 / 附件：等一句再发
    s.held ||= { items: [] };
    s.held.items.push(...items);
    const card = heldCard(s.chatId, s.held.items.length);
    if (s.held.ref) await setCard(s.held.ref, card); else s.held.ref = await newCard(s.chatId, card, items[items.length - 1].id);
    st.save();
    return;
  }
  const all = [...(s.held?.items || []), ...items];
  await releaseHeld(s, '已和你的话一起发');
  const text = all.map((x) => x.text).join('\n\n');
  const ids = all.map((x) => x.id);
  if (R(s.chatId).run) { // 正在跑：排队，这轮完了一起发
    (s.queue ||= []).push({ text, ids }); st.save();
    for (const i of ids) f.react(i, 'OneSecond').catch(() => {});
    if (s.turn) render(s, s.turn);
    return;
  }
  return serial(s.chatId, () => submit(s, text, ids));
}
async function releaseHeld(s, label) {
  const h = s.held;
  if (!h) return;
  s.held = null; st.save();
  if (h.ref) await setCard(h.ref, noticeCard(`📥 ${h.items.length} 条转发/附件：${label}`)).catch(() => {});
}

// ───────────── 按钮 / 下拉 ─────────────
let assistantProc = null;
async function onAction(ev) {
  if (!ev.event_id || st.data.seen[ev.event_id]) return;
  st.data.seen[ev.event_id] = Date.now(); st.save();
  let v = {}, form = {};
  try { v = JSON.parse(ev.action_value || '{}'); } catch {}
  try { form = JSON.parse(ev.form_value || '{}'); } catch {}
  if (!v.a) { // 不是我们的卡：交给回复助手（它的草稿卡、任务卡）
    if (assistantProc?.stdin?.writable) { assistantProc.stdin.write(`${JSON.stringify(ev)}\n`); log("action→assistant", ev.action_name || ev.action_tag, ev.message_id); if (process.env.LARKDESK_DEBUG) fs.writeFileSync(path.join(DIR, "last-action.json"), JSON.stringify(ev)); }
    else log('action 没人接（回复助手没开）', ev.action_name || ev.action_tag);
    return;
  }
  if (ev.operator_id !== CFG.owner) return;
  const option = ev.option || ev.action_option || '';
  log('action', v.a, option || '', ev.chat_id);
  const chatId = ev.chat_id, ref = cardRef(ev.message_id);
  switch (v.a) {
    case 'pick_harness': return ref ? setCard(ref, consoleOf(option)) : sendConsole(chatId, option);
    case 'console': return ref && v.harness ? setCard(ref, consoleOf(v.harness)) : sendConsole(chatId, v.harness);
    case 'create': return create(chatId, ev.message_id, v.harness, form);
    case 'list': return showList(chatId, ref);
    case 'local': return showLocal(chatId, ref, String(form.q || '').trim(), form.agent || '');
    case 'attach': return attach(chatId, v);
  }
  const s = S[v.chat || chatId];
  if (!s) return;
  if (v.a === 'stop') return stop(s);
  return serial(s.chatId, async () => {
    switch (v.a) {
      case 'set_harness': return setHarness(s, option);
      case 'set_model': return setModel(s, option);
      case 'set_effort': return setEffort(s, option);
      case 'reset': return reset(s);
      case 'close': return closeSession(s, false);
      case 'remove': return closeSession(s, true);
      case 'flush': { const h = s.held; if (!h) return; await releaseHeld(s, '已发'); return submit(s, h.items.map((x) => x.text).join('\n\n'), h.items.map((x) => x.id)); }
      case 'drop': return releaseHeld(s, '不要了');
    }
  });
}

// ───────────── 回复助手子进程 ─────────────
function startAssistant() {
  if (!CFG.assistant) return;
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assistant/assistant.mjs');
  const env = { ...process.env, FRA_HOME: CFG.assistant.home, LARKDESK_HOME: DIR, LARKDESK_IPC: '1', FRA_ORCA: 'off', LARKDESK_BOT_LARK_DIR: CFG.larkCliConfigDir, LARKDESK_APP_ID: CFG.appId, LARKDESK_OWNER: CFG.owner, ...(CFG.assistant.env ? expandEnv(CFG.assistant.env) : {}) };
  let delay = 5000;
  const start = () => {
    const p = spawn(process.execPath, [script], { env, stdio: ['pipe', 'inherit', 'inherit'] });
    assistantProc = p;
    log('assistant start', p.pid);
    const t0 = Date.now();
    p.on('exit', (code, sig) => {
      log('assistant exit', code, sig);
      assistantProc = null;
      if (stopping) return;
      if (Date.now() - t0 > 600_000) delay = 5000;
      setTimeout(start, delay); delay = Math.min(delay * 2, 300_000);
    });
  };
  start();
}

// ───────────── 定时 ─────────────
let stopping = false;
async function loop(name, fn, ms) { for (;;) { try { await fn(); } catch (e) { log('ERR', name, e.stack || e.message); } await sleep(ms); } }
function gc() {
  const cut = Date.now() - 7 * 86400_000;
  for (const [k, v] of Object.entries(st.data.seen)) if (v < cut) delete st.data.seen[k];
  for (const [k, v] of Object.entries(st.data.cards)) if ((v.at || 0) < Date.now() - 14 * 86400_000 && !Object.values(S).some((s) => s.header?.messageId === k)) delete st.data.cards[k];
  st.save();
}

const BOT = {};
export async function main() {
  try { const b = await f.api('GET', '/bot/v3/info'); BOT.openId = b.bot?.open_id || b.open_id; BOT.name = b.bot?.app_name || b.app_name; } catch (e) { log('ERR bot-info', e.message); }
  log('start', CFG.appId, `${harnesses().map((h) => h.id).join(',')}`);
  // 重启前没跑完的轮：标成中断（子进程跟着我们一起没了）
  for (const s of Object.values(S)) if (s.turn?.status === 'running') { s.turn.status = 'interrupted'; s.turn.endedAt = Date.now(); render(s, s.turn, true); }
  const subs = [
    consume(CFG.larkCli, 'im.message.receive_v1', (ev) => onMessage(ev), log, LARK_ENV),
    consume(CFG.larkCli, 'card.action.trigger', (ev) => onAction(ev), log, LARK_ENV),
  ];
  startAssistant();
  loop('requests', async () => { for (const r of pendingRequests()) await adopt(r); }, 1500);
  // 会话索引在子进程里刷（node:sqlite 是同步的，第一次建索引要读几个 G 的会话记录，不能卡住收消息）
  loop('index', () => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/larkdesk.mjs'), 'index', String(CFG.search.days)], { env: { ...process.env, LARKDESK_HOME: DIR }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; });
    const t = setTimeout(() => p.kill(), 20 * 60_000);
    p.on('close', () => { clearTimeout(t); const r = out.trim().split('\n').pop(); if (r && !/"changed":0/.test(r)) log('index', r); resolve(); });
  }), 5 * 60_000);
  loop('gc', gc, 3600_000);
  const quit = () => { stopping = true; for (const x of subs) x.stop(); for (const r of rt.values()) r.run?.interrupt(); assistantProc?.kill('SIGTERM'); st.flush(); setTimeout(() => process.exit(0), 500); };
  process.on('SIGTERM', quit); process.on('SIGINT', quit);
}
