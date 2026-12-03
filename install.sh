#!/bin/bash
# larkdesk 一键安装：依赖（git / curl / node / lark-cli / zstd）+ 可选的 coding agent（harness）
#
#   ./install.sh                       交互式：列出本机没有的 harness，问你装哪些
#   ./install.sh --with claude,codex   只装这几个（已装过的跳过）
#   ./install.sh --with all            装能自动装的全部
#   ./install.sh --with none           只装 larkdesk 自己的依赖
#   ./install.sh --yes                 不问，按 --with（默认 none）
#
# 装完不会自动建机器人：跑 `node bin/larkdesk.mjs setup` 扫码，再 `node bin/larkdesk.mjs install` 常驻。
set -euo pipefail
cd "$(dirname "$0")"

WITH=""
YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --with) WITH="${2:-}"; shift 2 ;;
    --with=*) WITH="${1#--with=}"; shift ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "不认识的参数：$1"; exit 2 ;;
  esac
done

say() { printf '\033[1;34m▸\033[0m %s\n' "$*"; }
ok()  { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn(){ printf '  \033[33m!\033[0m %s\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

OS="$(uname -s)"
case "$OS" in Darwin|Linux) ;; *) die "只支持 macOS 和 Linux，现在是 $OS";; esac

# ───────── 1. 基础依赖 ─────────
say "检查基础依赖"

have git || die "没有 git：macOS 跑 xcode-select --install；Debian/Ubuntu 跑 sudo apt install git"
have curl || die "没有 curl"
ok "git $(git --version | awk '{print $3}')"

node_ok() { have node && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=5)?0:1)' 2>/dev/null; }
if ! node_ok; then
  warn "需要 Node ≥ 22.5（用到 node:sqlite），现在是 $(have node && node -v || echo 没装)"
  if [ "$OS" = Darwin ] && have brew; then say "brew install node@22"; brew install node@22 || die "brew 装 node 失败"
  elif have nvm || [ -s "$HOME/.nvm/nvm.sh" ]; then
    say "用 nvm 装 Node 22"; . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"; nvm install 22 && nvm use 22 || die "nvm 装 node 失败"
  elif [ "$OS" = Linux ] && have apt-get; then
    die "先装 Node ≥ 22.5：https://nodejs.org/（或 curl -fsSL https://fnm.vercel.app/install | bash && fnm install 22）"
  else
    die "先装 Node ≥ 22.5：https://nodejs.org/"
  fi
  node_ok || die "装完还是找不到 Node ≥ 22.5，开个新终端再跑一次"
fi
ok "node $(node -v)"

if ! have zstd; then
  if [ "$OS" = Darwin ] && have brew; then say "brew install zstd（Codex 的会话记录是压缩的，检索要用）"; brew install zstd || warn "zstd 装失败：不影响主功能，只是搜不到 Codex 的历史会话"
  elif [ "$OS" = Linux ] && have apt-get; then sudo apt-get install -y zstd || warn "zstd 装失败，同上"
  else warn "没装 zstd：搜不到 Codex 的历史会话（其余不受影响）"
  fi
fi

if ! have lark-cli; then
  say "npm i -g @larksuite/cli"; npm i -g @larksuite/cli || die "lark-cli 装失败（npm 全局目录权限？试试 npm config set prefix ~/.npm-global）"
fi
ok "lark-cli $(lark-cli --version 2>/dev/null | head -1)"

if [ ! -d node_modules ]; then say "安装 larkdesk 自己的依赖"; npm install --omit=dev --silent; fi
ok "larkdesk 依赖就绪"

# ───────── 2. harness（可选）─────────
# id|显示名|判断命令|安装命令
HARNESSES=(
  "claude|Claude Code|claude|curl -fsSL https://claude.ai/install.sh | bash"
  "codex|Codex|codex|npm i -g @openai/codex"
  "kimi|Kimi Code|kimi|curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"
  "gemini|Gemini CLI|gemini|npm i -g @google/gemini-cli"
  "qwen|Qwen Code|qwen|npm i -g @qwen-code/qwen-code"
  "opencode|OpenCode|opencode|npm i -g opencode-ai"
  "dsh|DeepSeek Harness|dsh|npm i -g @deepseek-ai/dsh"
  "mimo|MiMo Code|mimo|curl -fsSL https://mimo.xiaomi.com/install | bash"
  "mcode|MiniMax Code|mcode|npm i -g @minimax-ai/code"
  "cursor|Cursor Agent|cursor-agent|curl https://cursor.com/install -fsS | bash"
  "qoder|Qoder CLI|qodercli|curl -fsSL https://qoder.com/install | bash"
)

installed() { have "$1" || { [ -x "$HOME/.local/bin/$1" ] || [ -x "$HOME/.kimi-code/bin/$1" ] || [ -x "$HOME/.mimocode/bin/$1" ]; }; }

say "检查 coding agent（harness）"
MISSING=()
for row in "${HARNESSES[@]}"; do
  IFS='|' read -r id label bin _ <<<"$row"
  if installed "$bin"; then ok "$label"; else MISSING+=("$id|$label"); fi
done
[ ${#MISSING[@]} -eq 0 ] && say "都装好了"

want() { # want id → 0/1
  case ",$WITH," in *,all,*) return 0;; *,none,*) return 1;; *,"$1",*) return 0;; esac
  return 1
}

if [ -n "$WITH" ]; then
  PICKED="$WITH"
elif [ "$YES" = 1 ] || [ ! -t 0 ]; then
  PICKED="none"
else
  if [ ${#MISSING[@]} -gt 0 ]; then
    echo
    echo "本机还没有这些 agent（装了才能在飞书里选它；也可以以后手动装）："
    i=1
    for m in "${MISSING[@]}"; do IFS='|' read -r id label <<<"$m"; printf '  %2d) %-18s %s\n' $i "$label" "$id"; i=$((i+1)); done
    echo "   a) 全部   n) 先不装"
    echo
    read -r -p "装哪些？输入编号（空格分隔，如 1 3）或 a/n [n]：" ANS || ANS=n
    ANS="${ANS:-n}"
    PICKED=""
    case "$ANS" in
      a|A|all) PICKED="all" ;;
      n|N|none) PICKED="none" ;;
      *) for n in $ANS; do
           if [ "$n" -ge 1 ] 2>/dev/null && [ "$n" -le ${#MISSING[@]} ]; then
             IFS='|' read -r id _ <<<"${MISSING[$((n-1))]}"; PICKED="$PICKED,$id"
           fi
         done
         PICKED="${PICKED#,}" ;;
    esac
  else PICKED="none"; fi
fi

WITH="$PICKED"
FAILED=()
for row in "${HARNESSES[@]}"; do
  IFS='|' read -r id label bin cmd <<<"$row"
  want "$id" || continue
  installed "$bin" && { ok "$label 已装"; continue; }
  say "装 $label：$cmd"
  if bash -lc "$cmd"; then ok "$label"; else FAILED+=("$label"); warn "$label 没装成，可以以后手动装"; fi
done

# 新装的 CLI 常见在 ~/.local/bin 等目录，提示一下 PATH
export PATH="$HOME/.local/bin:$HOME/.kimi-code/bin:$HOME/.mimocode/bin:$PATH"

if [ ${#FAILED[@]} -gt 0 ]; then
  echo
  warn "这些没装成：${FAILED[*]}（不影响 larkdesk 启动，装好后重启服务即可在控制台里选到）"
fi

# ───────── 3. 自检 & 下一步 ─────────
echo
say "可以选的 harness："
node bin/larkdesk.mjs doctor 2>/dev/null | grep -E '^[✓✗]' | sed 's/^/  /' || true

echo
if [ -f "$HOME/.larkdesk/config.json" ]; then
  echo "已配置过。要重启服务让新装的 agent 生效："
  echo "  node bin/larkdesk.mjs install"
else
  echo "下一步（两条命令）："
  echo "  1) node bin/larkdesk.mjs setup     # 扫码建飞书机器人（或填已有的应用）"
  echo "  2) node bin/larkdesk.mjs install   # 装成常驻服务，开机自启"
fi
echo "然后飞书私聊机器人发一句话，会出新建会话的卡片。日志：~/.larkdesk/larkdesk.log"
