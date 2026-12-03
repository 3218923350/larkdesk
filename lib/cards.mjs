// 卡片：私聊控制台、会话卡（群里置顶）、会话列表、本机会话、各种提示
import { buttons } from './render.mjs';

const pt = (content) => ({ tag: 'plain_text', content });
const md = (content, extra = {}) => ({ tag: 'markdown', content, ...extra });
const opt = (label, value) => ({ text: pt(String(label).slice(0, 60)), value: String(value) });
const card = (header, elements, summary) => ({ schema: '2.0', config: { update_multi: true, ...(summary ? { summary: { content: summary } } : {}) }, header, body: { elements } });
const head = (title, template = 'indigo', subtitle) => ({ title: pt(title), template, ...(subtitle ? { subtitle: pt(subtitle) } : {}) });
export const chatLink = (chatId) => `https://applink.feishu.cn/client/chat/open?openChatId=${chatId}`;
export const esc = (s) => String(s ?? '').replace(/[<>*_`~\[\]]/g, (c) => `\\${c}`);
export const ago = (ms) => { const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`; };
const sel = (name, placeholder, options, initial, extra = {}) => ({
  tag: 'select_static', name, placeholder: pt(placeholder), options, width: 'fill',
  ...(initial != null && options.some((o) => o.value === String(initial)) ? { initial_option: String(initial) } : {}), ...extra,
});
const field = (label, el) => ({ tag: 'column_set', horizontal_spacing: '8px', columns: [
  { tag: 'column', width: '76px', vertical_align: 'center', elements: [md(`**${label}**`, { text_size: 'notation' })] },
  { tag: 'column', width: 'weighted', weight: 1, elements: [el] },
] });

export const DEFAULT = '__default__';
export const EFFORT_LABEL = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
export const NO_REPO = '__scratch__';
export const modelLabel = (m) => m.label || m.id;

// 私聊控制台：先选 harness（选了马上换成这个 harness 的模型列表），再在表单里选项目、模型、思考强度
// harness 下拉在表单外面：飞书的表单不能联动，表单外的下拉一选就回调，我们按选中的 harness 重画整张卡
export function consoleCard({ harnesses, harness, models, repos, last = {}, docUrl, projectsDir = '~/work' }) {
  const h = harnesses.find((x) => x.id === harness) || harnesses[0];
  const modelOpts = [opt(`默认（${h.label} 自己的配置）`, DEFAULT), ...models.map((m) => opt(modelLabel(m), m.id))];
  const effortOpts = h.efforts?.length ? [opt('默认', DEFAULT), ...h.efforts.map((e) => opt(EFFORT_LABEL[e] || e, e))] : null;
  const repoOpts = [...repos.map((r) => opt(r.name, r.id)), opt('不用项目（临时目录）', NO_REPO)];
  const lastModel = last.harness === h.id ? last.model : null;
  return card(head('新建会话', 'indigo', '选 harness 和模型，会话在一个新群里，群里说话就是跟它说'), [
    field('Harness', sel('harness', 'Harness', harnesses.map((x) => opt(x.label, x.id)), h.id, { behaviors: [{ type: 'callback', value: { a: 'pick_harness' } }] })),
    { tag: 'form', name: 'new', elements: [
      field('模型', sel('model', '模型', modelOpts, lastModel || DEFAULT)),
      ...(effortOpts ? [field('思考强度', sel('effort', '思考强度', effortOpts, last.harness === h.id ? last.effort || DEFAULT : DEFAULT))] : []),
      field('项目', sel('repo', '项目', repoOpts, repoOpts.some((o) => o.value === last.repo) ? last.repo : repoOpts[0]?.value)),
      field('或新项目', { tag: 'input', name: 'repo_new', placeholder: pt(`名字（建在 ${projectsDir.replace(/^\/Users\/[^/]+/, '~')} 下）/ git 地址（克隆）/ 本机路径`), max_length: 300 }),
      field('目录', sel('mode', '在哪儿跑', [opt('新建工作树（推荐，互不打扰）', 'worktree'), opt('直接在项目目录里', 'repo')], last.mode || 'worktree')),
      { tag: 'input', name: 'name', placeholder: pt('会话名（可空，自动起名）'), max_length: 60 },
      { tag: 'input', name: 'first', placeholder: pt('第一句话（可空；长内容建好后在群里发，或者把消息转发进去）'), input_type: 'multiline_text', rows: 3, auto_resize: true, max_length: 1000 },
      { tag: 'button', name: 'create', text: pt(`用 ${h.label} 新建会话`), type: 'primary_filled', width: 'fill', form_action_type: 'submit', behaviors: [{ type: 'callback', value: { a: 'create', harness: h.id } }] },
    ] },
    { tag: 'column_set', flex_mode: 'flow', horizontal_spacing: '8px', columns: [
      ...buttons([['📋 我的会话', { a: 'list' }], ['🗂 本机会话', { a: 'local' }], ['🔄 刷新', { a: 'console', harness: h.id }]]).columns,
      ...(docUrl ? [{ tag: 'column', width: 'auto', elements: [{ tag: 'button', text: pt('📖 使用说明'), size: 'small', behaviors: [{ type: 'open_url', default_url: docUrl }] }] }] : []),
    ] },
  ], '新建会话');
}

export function creatingCard({ title, detail }) {
  return card(head(`⏳ 正在新建 ${title}`, 'blue'), [md(detail)]);
}
export function createdCard({ title, detail, chatId }) {
  return card(head(`✅ 已新建 ${title}`, 'green'), [md(detail),
    { tag: 'button', text: pt('进入会话群'), type: 'primary', behaviors: [{ type: 'open_url', default_url: chatLink(chatId) }] }]);
}
export function failedCard(title, err) {
  return card(head(`❌ ${title}`, 'red'), [md(`\`\`\`\n${String(err).slice(0, 1500)}\n\`\`\``)]);
}
export function noticeCard(text, template = 'grey') {
  return { schema: '2.0', config: { update_multi: true, summary: { content: String(text).slice(0, 40) } }, body: { elements: [md(text, { text_size: 'notation' })] }, ...(template !== 'grey' ? { header: { title: pt(String(text).split('\n')[0].slice(0, 40)), template } } : {}) };
}

// 群里置顶的会话卡：现在用的 harness / 模型，随时换；中断、新对话、结束、删工作树
export function sessionCard(s, { harnesses, models, running }) {
  const h = harnesses.find((x) => x.id === s.harness);
  const hLabel = h?.label || s.harness;
  const modelOpts = [opt('默认', DEFAULT), ...models.map((m) => opt(modelLabel(m), m.id))];
  if (s.model && !modelOpts.some((o) => o.value === s.model)) modelOpts.push(opt(s.model, s.model));
  const lines = [
    `**${esc(hLabel)}** · ${esc(s.modelLabel || s.model || '默认模型')}${s.effort ? ` · 思考 ${EFFORT_LABEL[s.effort] || s.effort}` : ''}`,
    `目录：\`${s.cwd}\`${s.branch ? `（分支 \`${s.branch}\`）` : ''}`,
    `会话：${s.sessionId ? `\`${s.sessionId}\`` : '还没开始（第一句话开始）'}${s.turns ? ` · ${s.turns} 轮` : ''}`,
    s.link ? '来自回复助手：在这里说话就是在起草时的那个会话里接着吩咐' : '',
    running ? '⏳ 正在跑' : s.closed ? '⏸ 已结束（再说话会续上）' : '🟢 空闲',
  ].filter(Boolean);
  const els = [md(lines.join('\n'))];
  if (!s.link) {
    els.push(field('换 Harness', sel('harness', 'Harness', harnesses.map((x) => opt(x.label, x.id)), s.harness, { behaviors: [{ type: 'callback', value: { a: 'set_harness', chat: s.chatId } }] })));
    els.push(field('换模型', sel('model', '模型', modelOpts, s.model || DEFAULT, { behaviors: [{ type: 'callback', value: { a: 'set_model', chat: s.chatId } }] })));
    if (h?.efforts?.length) els.push(field('思考强度', sel('effort', '思考强度', [opt('默认', DEFAULT), ...h.efforts.map((e) => opt(EFFORT_LABEL[e] || e, e))], s.effort || DEFAULT, { behaviors: [{ type: 'callback', value: { a: 'set_effort', chat: s.chatId } }] })));
    els.push(md('换模型会接着当前对话；换 Harness 会开一段新对话（各家的会话记录不通用），上下文要你自己再交代一下。', { text_size: 'notation', text_color: 'grey' }));
  }
  const btns = [['⏹ 中断', { a: 'stop', chat: s.chatId }, 'danger']];
  if (!s.link) btns.push(['🆕 新对话', { a: 'reset', chat: s.chatId }, 'default', ['开一段新对话？', '同一个目录，忘掉之前聊的内容（会话记录还在本机）']]);
  btns.push(['结束会话', { a: 'close', chat: s.chatId }, 'default']);
  if (s.worktree && !s.link) btns.push(['🗑 删除工作树', { a: 'remove', chat: s.chatId }, 'danger', ['删除工作树？', `会删掉 ${s.cwd} 和分支 ${s.branch}，没提交的改动会丢，群也会解散`]]);
  els.push(buttons(btns));
  return card(head(s.title || s.name || '会话', running ? 'blue' : s.closed ? 'grey' : 'indigo', `${hLabel} · ${s.repo || '临时目录'}`), els, `${hLabel} · ${s.title || s.name || ''}`);
}

// 我的会话（larkdesk 建的群）
export function listCard(sessions) {
  const rows = sessions.slice(0, 30).flatMap((s) => [{
    tag: 'column_set', horizontal_spacing: '8px', columns: [
      { tag: 'column', width: 'weighted', weight: 5, vertical_align: 'center', elements: [md(`**${esc(s.title || s.name || '（无标题）').slice(0, 50)}**\n<font color='grey'>${esc(s.harnessLabel || s.harness)} · ${esc(s.modelLabel || s.model || '默认模型')} · ${esc(s.repo || '临时目录')} · ${ago(s.lastAt || s.createdAt)}${s.closed ? ' · 已结束' : ''}</font>`)] },
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [{ tag: 'button', text: pt('进群'), size: 'small', behaviors: [{ type: 'open_url', default_url: chatLink(s.chatId) }] }] },
    ] }, { tag: 'hr' }]);
  rows.pop();
  return card(head(`📋 我的会话（${sessions.length}）`, 'indigo'), [...(rows.length ? rows : [md('还没有会话。在控制台新建一个。')]), buttons([['🔄 刷新', { a: 'list' }], ['🗂 本机会话', { a: 'local' }], ['➕ 新建', { a: 'console' }]])]);
}

// 本机会话：电脑上（终端里）各家 harness 开过的会话，点「接着聊」建群续上
export function localCard(items, { q, agents }) {
  const rows = items.slice(0, 12).flatMap((x) => [{
    tag: 'column_set', horizontal_spacing: '8px', columns: [
      { tag: 'column', width: 'weighted', weight: 5, vertical_align: 'center', elements: [md(`**${esc(x.title || '（无标题）').slice(0, 60)}**\n<font color='grey'>${esc(x.agentLabel || x.agent)} · ${esc(x.cwd.replace(/^\/Users\/[^/]+/, '~'))} · ${x.updatedAt ? ago(Date.parse(x.updatedAt)) : ''}${x.chatId ? ' · 已在飞书' : ''}</font>${x.snippet ? `\n<font color='grey'>${esc(x.snippet).slice(0, 120)}</font>` : ''}`)] },
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [x.chatId
        ? { tag: 'button', text: pt('进群'), size: 'small', behaviors: [{ type: 'open_url', default_url: chatLink(x.chatId) }] }
        : x.resumable ? { tag: 'button', text: pt('接着聊'), size: 'small', type: 'primary', behaviors: [{ type: 'callback', value: { a: 'attach', agent: x.agent, id: x.sessionId, cwd: x.cwd, title: (x.title || '').slice(0, 40) } }] }
          : md('<font color=\'grey\'>不支持续</font>', { text_size: 'notation' })] },
    ] }, { tag: 'hr' }]);
  rows.pop();
  return card(head('🗂 本机会话', 'indigo', '电脑上开过的会话（Claude Code / Codex / Qwen / Gemini / Kimi …），点「接着聊」建个群续上'), [
    { tag: 'form', name: 'search', elements: [{ tag: 'column_set', horizontal_spacing: '8px', columns: [
      { tag: 'column', width: 'weighted', weight: 4, elements: [{ tag: 'input', name: 'q', placeholder: pt('搜关键词（空着就是最近的）'), default_value: q || '' }] },
      { tag: 'column', width: 'weighted', weight: 2, elements: [sel('agent', '全部', [opt('全部', ''), ...agents.map((a) => opt(a.label, a.id))], '')] },
      { tag: 'column', width: 'auto', elements: [{ tag: 'button', text: pt('搜'), type: 'primary', form_action_type: 'submit', behaviors: [{ type: 'callback', value: { a: 'local' } }] }] },
    ] }] },
    ...(rows.length ? rows : [md(q ? `没搜到「${esc(q)}」` : '索引还在建（第一次要几十秒），等会儿点刷新')]),
  ], '本机会话');
}

// 转发 / 附件先收着，等你补一句
export function heldCard(chatId, n) {
  return card(head(`📥 收到 ${n} 条转发/附件`, 'wathet'), [md('补一句要它做什么，会和这些一起发；或者直接发。'), buttons([['直接发给它', { a: 'flush', chat: chatId }, 'primary'], ['不要了', { a: 'drop', chat: chatId }]])]);
}

export function helpText() {
  return [
    '**群里**：直接说话就是发给 agent；转发消息、图片、文件也行（会下载到本地交给它）。',
    '跑着的时候再说话会排队，这轮完了接着发。',
    '`/stop` 中断　`/new` 新对话　`/model <名字>` 换模型　`/harness <名字>` 换 harness　`/status` 看状态　`/help` 帮助',
    '**私聊我**：任意一句话出控制台；发「列表」看我的会话，「本机」看电脑上的会话。',
  ].join('\n');
}
