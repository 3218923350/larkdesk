<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero.jpg">
    <img src="docs/images/hero.jpg" alt="larkdesk：飞书里的 coding agent 工作台" width="100%">
  </picture>
</p>

<h1 align="center">larkdesk</h1>

<p align="center"><b>在飞书里用你电脑上的 coding agent。</b><br>
一个群就是一个会话；建会话时下拉选 harness、选模型；电脑开着，你在哪都能接着干活。</p>

<p align="center">
  <a href="#一句话安装">安装</a> · <a href="#能做什么">功能</a> · <a href="#支持的-harness">支持的 harness</a> · <a href="#配置">配置</a> · <a href="docs/feishu-app.md">飞书应用配置</a>
</p>

---

**别人在飞书上找你**（可选）：它先用你本机的 Claude Code 查记忆、查你以前怎么回的、查你电脑上所有 agent 的会话，起草好回复发到你的草稿群；你点「发出这句」就以你的身份回出去，要办事就点「照我说的办」，或者「开群跟进」建个群接着聊。

它把「Claude Code in 飞书」和「本地自动回消息助手」合成一个不改装的独立程序：**不依赖任何桌面 App**，只要 Node、lark-cli 和一个 agent CLI。

<p align="center"><img src="docs/images/cards.png" alt="飞书里的卡片：新建会话、会话群、回复草稿" width="100%"></p>

## 一句话安装

把下面这句话发给你的 coding agent（Claude Code / Codex / Cursor … 都行），它会把仓库拉下来、装好依赖、列出本机还没有的 harness 问你要装哪些，然后引导你扫码建机器人：

```text
帮我安装 larkdesk：git clone https://github.com/3218923350/larkdesk.git ~/larkdesk && cd ~/larkdesk && ./install.sh
```

不需要 agent 也行，三条命令：

```bash
git clone https://github.com/3218923350/larkdesk.git ~/larkdesk && cd ~/larkdesk
./install.sh                        # 装依赖；交互式问你装哪些 agent（--with claude,codex / --with all / --with none）
node bin/larkdesk.mjs setup         # 扫码建飞书机器人（或填已有的应用），写 ~/.larkdesk/config.json
node bin/larkdesk.mjs install       # 装成常驻服务（macOS launchd / Linux systemd --user），开机自启
```

然后飞书私聊机器人发一句话，会出「新建会话」的卡片。

**依赖**：Node ≥ 22.5（用到 `node:sqlite`）、git、[lark-cli](https://www.npmjs.com/package/@larksuite/cli)（`install.sh` 会自动装）、至少一个 agent；想搜 Codex 的历史会话要 `zstd`。飞书应用要的权限和事件见 [docs/feishu-app.md](docs/feishu-app.md)，**一个应用就够**（会话、控制台、回复助手的卡都由它发，按钮都由主进程收）。

**要一直在线**：合盖睡眠时收不到消息。接电源时关掉自动睡眠，或者放到一台常开的机器上（Linux 用 systemd，`loginctl enable-linger`）。

## 能做什么

**会话**

- 私聊机器人发任意一句 → 控制台卡：选 **Harness**（选了马上换成这家的模型列表）、**模型**、思考强度、项目、在新工作树还是直接在项目目录里跑、第一句话 → 建群、拉你进去。
- 群里说话就是发给 agent（开了 `im:message.group_msg` 后不用 @ 它）。一轮的过程实时画在一张卡上：正文全文、工具调用折叠、失败标红、用时；跑完补一句「✅ 完成」让群有红点（跑超过 2 分钟会 @你）。
- 跑着的时候再说话会排队，这轮完了一起发；`/stop` 或卡上「⏹ 中断」。
- 群里置顶的**会话卡**：随时**换模型**（接着当前对话）、**换 Harness**（开一段新对话）、换思考强度、新对话、结束会话、删工作树。
- 转发消息、合并转发、图片、文件：下载到本地换成路径交给 agent；只转发没说话时先收着，等你补一句。
- **本机会话**：私聊发「本机」，列出电脑上（终端里）各家 agent 开过的会话，可以搜；点「接着聊」建个群续上。
- 命令：`/stop` `/new` `/model <名字>` `/harness <名字>` `/status` `/help`；私聊：「列表」「本机 <关键词>」。

**回复助手**（`assistant.enabled`）

<p align="center"><img src="docs/images/assistant.jpg" alt="回复助手：手机上点一下就发" width="100%"></p>

- 别人 @你、私聊你 → 预取（人物卡、相关记忆、你在这个会话说过的话、本机 agent 会话片段）→ Claude Code 起草（严格 JSON：回复、要做的事、可选项、事实核对）→ 草稿卡。
- 卡上：发出这句 / 照我说的办 / 不回 / 去办 / 加入任务 / **开群跟进**（建一个群接上起草时的 Claude 会话，群里说话就是吩咐，可以以你的身份发消息）。
- 任务卡「开工」：在那个仓库开工作树、建群、把任务交给 agent。
- 详见 [assistant/README.md](assistant/README.md)。

## 支持的 harness

每一轮起一个无头子进程，读它的结构化输出（JSONL），会话 id 存下来下一轮 `--resume`。下表是在一台 Mac 上实测的结果（2026-12）：

| Harness | 命令 | 流式输出 | 续会话 | 选模型 | 思考强度 | 严格 JSON | 实测 |
|---|---|---|---|---|---|---|---|
| Claude Code | `claude` | `-p --output-format stream-json` | `--resume` | `--model`（可配网关 env） | `--effort` | `--json-schema` ✅ | ✅ |
| Codex | `codex` | `exec --json` | `exec resume` | `-m`（读 `~/.codex/config.toml`） | `model_reasoning_effort` | `--output-schema` ✅ | ✅ |
| DeepSeek Harness | `dsh` | `headless --json` | `--session-id` | profile 里配 | — | 提示词约束 | ✅ |
| Kimi Code | `kimi` | `-p --output-format stream-json` | `-S` | `-m`（读 `~/.kimi-code/config.toml`） | — | 提示词约束 | ✅ |
| Gemini CLI | `gemini` | `-p -o stream-json` | `--resume` | `-m` | — | 提示词约束 | ✅（上游慢时一轮会到几分钟） |
| Qwen Code | `qwen` | `-o stream-json` | `--resume` | `-m`（读 `~/.qwen/settings.json`） | — | `--json-schema` ✅ | ✅ |
| OpenCode | `opencode` | `run --format json` | `-s` | `-m provider/model`（`opencode models`） | `--variant` | 提示词约束 | ✅ |
| MiMo Code | `mimo` | `run --format json` | `-s` | `-m` | — | 提示词约束 | ✅ |
| MiniMax Code | `mcode` | `exec --output-format stream-json` | `--session` | `--model` | `--effort` | 提示词约束 | ✅ |
| ZCode（GLM） | `zcode` | `-p --json`（一次性） | `--resume` | `--model` | — | 提示词约束 | ✅ |
| Cursor Agent | `cursor-agent` | `-p --output-format stream-json` | `--resume` | `--model` | — | — | 未登录，未测 |
| Qoder CLI | `qodercli` | `-p -o stream-json` | `-r` | `-m` | `--reasoning-effort` | — | 未登录，未测 |

`install.sh` 会列出本机还没装的，让你挑；`node bin/larkdesk.mjs doctor` 看现在能选哪些，`doctor --live` 每家真跑一句。

**加一个 harness**：在 [`lib/harness/index.mjs`](lib/harness/index.mjs) 的 `HARNESSES` 里加一条：怎么起（`build`）、怎么把输出的一行翻译成统一事件（`parse`）、模型列表从哪读（`models`）。别的不用动。

**本机会话里哪些能「接着聊」**：Claude Code、Codex、Qwen、Gemini、DeepSeek Harness 的会话记录里有工作目录，能续；Kimi 的记录里没有目录，只能搜不能续。程序跑的会话（`claude -p`、`codex exec`、Codex 的自动审核子会话）在列表里隐藏，`larkdesk search` 默认还会搜到（回复助手预取要用），加 `--interactive` 只看你自己开的。

**回复助手为什么只用 Claude Code**：它依赖严格 JSON 输出（`--json-schema`）和会话 jsonl 里的工具调用记录（核对「它说查过的事是不是真的查过」）。Codex、Qwen 也有原生 JSON Schema，但会话格式不同，暂时没接。起草用的模型可以换：`claude --settings` 指到别的模型网关（比如自部署 DeepSeek），见 [assistant/docs/MODELS.md](assistant/docs/MODELS.md)。

## 配置

`~/.larkdesk/config.json`（`LARKDESK_HOME` 可改目录）：

```jsonc
{
  "app_id": "cli_xxx",
  "app_secret": "…",                       // 也可以放环境变量 LARKDESK_APP_SECRET
  "owner_open_id": "ou_xxx",               // 只认这个人
  "repos": ["~/work/my-repo", { "name": "后端", "path": "~/work/api" }],  // 可选：置顶的项目。其余自动找，见下
  "projects_dir": "~/work",                // 控制台里「或新项目」填名字 / git 地址时，建在 / 克隆到这里
  "worktree_root": "~/.larkdesk/worktrees",
  "defaults": { "harness": "claude" },
  "harnesses": {
    // 每家可以：加模型（带 env，比如让 Claude Code 走模型网关）、换可执行文件、禁用
    "claude": { "models": [
      { "id": "kimi-k3.1-pro", "label": "Kimi K3.1（网关）", "env": {
        "ANTHROPIC_BASE_URL": "https://your-gateway/v1", "ANTHROPIC_AUTH_TOKEN": "$MY_GATEWAY_KEY",
        "ANTHROPIC_MODEL": "kimi-k3.1-pro", "ANTHROPIC_DEFAULT_HAIKU_MODEL": "kimi-k3.1-pro" } }
    ] },
    "opencode": { "models": ["opencode/deepseek-v4.1-flash-free"] },
    "qodercli": { "disabled": true }
  },
  "search": { "days": 120, "exclude": ["~/somewhere/noisy"] },
  "assistant": { "enabled": true }         // 回复助手：配置在 ~/.larkdesk/assistant/config.json，见 assistant/README.md
}
```

- **项目下拉怎么来的**：`repos` 里写的置顶；其余是你最近在电脑上用 agent 干过活的仓库（从本机会话记录里取工作目录，工作树归到主仓库），加上 `~/work ~/code ~/projects ~/src ~/github` 往下 3 层扫到的 git 仓库，按最近活动排序，最多 60 个。每次打开控制台重新算，新克隆的仓库不用重启。
- **新建项目**：控制台「或新项目」一栏填 名字（在 `projects_dir` 下新建目录 + `git init`）、git 地址（克隆下来）或本机路径（存在就用，不存在就建）。填了它就忽略上面的项目下拉；新建 / 刚克隆的项目直接在项目目录里跑，不另开工作树。
- env 里写 `$VAR` 会在运行时从环境变量取，key 不落盘。常驻服务启动时会从你的登录 shell 读一遍环境变量（`~/.zshrc` 里 export 的 key 也能用）。
- 第一次换到某个网关模型时，Claude Code 的小任务（起标题等）也要走同一个模型：把 `ANTHROPIC_DEFAULT_*_MODEL` 都指过去。

## 安全

- agent 以跳过权限确认的方式跑（`--dangerously-skip-permissions` / `--yolo` / `danger-full-access`），群里的一句话等于你本人在终端里敲。机器人只认 `owner_open_id`。
- 每人一个应用、跑在自己的电脑上；不要把机器人拉进有别人的群。

## 结构

```
bin/larkdesk.mjs          命令行：setup / run / install / doctor / search / index / status
lib/server.mjs            主进程：收消息和回调、建会话、跑一轮、渲染卡片、带起回复助手
lib/harness/index.mjs     各家 harness 的定义（起法、输出解析、模型列表）
lib/harness/run.mjs       跑一轮：子进程 + JSONL → 统一事件；中断、超时、严格 JSON
lib/search.mjs            本机 agent 会话索引（node:sqlite FTS5，中文二字切词，增量刷新）
lib/cards.mjs render.mjs  卡片
lib/feishu.mjs inbound.mjs message.mjs   飞书 REST、事件长连接（lark-cli）、消息转文字
lib/workspace.mjs         git worktree
assistant/                回复助手（独立子进程；起草、草稿卡、发送、办事、记忆）
install.sh                一键安装（依赖 + 可选 harness）
```

## 参考

设计上参考了 [cc-connect](https://github.com/chenhg5/cc-connect)（多 agent 适配、会话命令）、[lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)（飞书卡片渲染）、[happy](https://github.com/slopus/happy)（手机上接着电脑的会话）。

## License

MIT
