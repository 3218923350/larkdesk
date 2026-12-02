# 飞书机器人应用要配什么

`larkdesk setup` 选「扫码新建」时，下面这些会预填到确认页，点同意就行。用已有的应用时，到[飞书开放平台](https://open.feishu.cn/app)自己配，配完要**发布版本**才生效。

**一个应用就够了**：会话群、控制台、回复助手的草稿卡都由同一个机器人发；回复助手「读你的消息、以你身份回」用的是同一个应用下你的用户授权（`lark-cli auth login`）。

## 权限（应用身份）

| 权限 | 用来做什么 |
|---|---|
| `im:message`、`im:message:send_as_bot` | 发卡片、回复消息 |
| `im:message.group_msg` | 收会话群里的所有消息（**没有它就只能 @机器人 才收得到**） |
| `im:message.p2p_msg:readonly` | 收私聊（控制台） |
| `im:message:update` | 更新卡片 |
| `im:message.reactions:write_only` | 在你的消息上点「了解」「DONE」表情 |
| `im:message.pins:write_only` | 置顶会话卡 |
| `im:resource` | 下载你发进群的图片、文件 |
| `im:chat:create`、`im:chat:update`、`im:chat:read`、`im:chat.members:write_only` | 建会话群、改群名、拉你进群 |
| `im:chat:delete` | 删工作树时解散群 |
| `cardkit:card:write` | 卡片实体（回复卡片原地更新） |
| `contact:user.base:readonly` | 合并转发里显示发言人的名字 |

## 你的身份（只有回复助手要）

回复助手要以你的身份搜消息、读会话、发回复，走 `lark-cli --as user`。在**同一个应用**上登录：

```bash
LARKSUITE_CLI_CONFIG_DIR=~/.larkdesk/lark-cli lark-cli auth login --scope "search:message im:message im:message:readonly im:message.send_as_user im:chat:read im:message.group_msg:get_as_user im:message.p2p_msg:get_as_user contact:user.base:readonly task:task:write"
```

只用会话功能（不开回复助手）不需要这一步。

## 事件与回调

- 事件订阅方式选**长连接**，订阅 `im.message.receive_v1`（接收消息）
- 卡片回调也用**长连接**，订阅 `card.action.trigger`（卡片按钮、下拉框）
- 应用要开启**机器人**能力

一个应用的长连接事件只能有一处在收：别在别的机器或程序上对同一个应用跑 `lark-cli event consume` 或其他机器人程序，否则消息和按钮会随机丢（lark-cli 会报 `another event bus is already connected`）。回复助手的按钮也由 larkdesk 主进程统一收、再转给它，所以一个应用就能同时跑两样。

## 多人用

每个人用自己的应用、跑在自己的电脑上（agent 用的是这台电脑的账号、目录和权限）。机器人只认 `owner_open_id` 这一个人：别人私聊它、在群里说话都不理。
