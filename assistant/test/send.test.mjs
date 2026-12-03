import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isExternalDenied, manualNotice } from '../lib/commands.mjs';

test('外部群拒发识别：只认 230027', () => {
  assert.equal(isExternalDenied(new Error('lark-cli im +messages-reply 非 JSON 输出: {"ok": false, "error": {"code": 230027, "subtype": "user_unauthorized"}}')), true);
  assert.equal(isExternalDenied(new Error('lark-cli im +messages-reply 失败: {"code":99991663,"message":"token expired"}')), false);
});

test('外部群提示：说清原因、给原会话链接、列出附件', () => {
  const t = manualNotice({ orig: { chat_name: '阿里云对接', link: 'https://applink/x' }, files: ['/a/b.csv'] });
  assert.match(t, /外部群/);
  assert.match(t, /点这里打开原会话/);
  assert.match(t, /剪贴板/);
  assert.match(t, /重发/);
  assert.match(t, /\(https:\/\/applink\/x\)/);
  assert.match(t, /\/a\/b\.csv/);
  assert.ok(!/附件/.test(manualNotice({ orig: { chat_name: 'x', link: 'l' } })));
  // 没存 link 的老条目也要能点开：用 chat_id 拼
  assert.match(manualNotice({ orig: { chat_name: 'x', chat_id: 'oc_1' } }), /openChatId=oc_1/);
});

test('草稿卡带打开原会话的链接', async () => {
  const { draftCard } = await import('../lib/cards.mjs');
  const c = draftCard({ sender_name: '张三', chat_id: 'oc_abc', create_time: '2026-12-03 10:21', content: '在吗', message_id: 'om_1', link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_abc' }, { kind: 'answer', draft: '在' });
  assert.match(JSON.stringify(c), /打开原消息.*openChatId=oc_abc/);
});

test('外部私聊：写「和 xx 的私聊」，不写成「私聊」是外部群', () => {
  const t = manualNotice({ orig: { chat_type: 'p2p', sender_name: '褚二', link: 'l' } });
  assert.match(t, /和褚二的私聊是外部会话/);
  assert.ok(!t.includes('「私聊」'));
});
