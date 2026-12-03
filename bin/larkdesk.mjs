#!/usr/bin/env node
// larkdesk 命令行：run / setup / install / uninstall / doctor / search / status
process.removeAllListeners('warning'); // node:sqlite 的实验特性提示
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [cmd = 'help', ...args] = process.argv.slice(2);
const HOME = process.env.LARKDESK_HOME || path.join(os.homedir(), '.larkdesk');
const LABEL = process.env.LARKDESK_LABEL || 'dev.larkdesk';

async function main() {
  switch (cmd) {
    case 'run': { const { main: run } = await import('../lib/server.mjs'); return run(); }
    case 'setup': return import('./setup.mjs');
    case 'install': return install();
    case 'uninstall': return uninstall();
    case 'doctor': return doctor();
    case 'search': return search();
    case 'index': return index();
    case 'status': return status();
    default:
      console.log(`larkdesk —— 在飞书里用你电脑上的 coding agent

  larkdesk setup              建 / 绑定飞书机器人，写 ${HOME}/config.json
  larkdesk run                前台跑
  larkdesk install            装成常驻服务（macOS launchd / Linux systemd --user），再跑一次就是重启
  larkdesk uninstall          卸掉常驻服务
  larkdesk doctor [--live]    看各家 harness 装没装、能选哪些模型；--live 每家真跑一句
  larkdesk search <关键词>    搜本机所有 agent 会话（--json --limit N --agent claude --exclude 目录 --interactive 只看人开的）
  larkdesk index              刷新会话索引
  larkdesk status             服务状态`);
  }
}

async function doctor() {
  const { HARNESSES, harnessOf, modelsOf } = await import('../lib/harness/index.mjs');
  let cfgH = {};
  try { cfgH = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8')).harnesses || {}; } catch {}
  const live = args.includes('--live');
  const { runTurn } = await import('../lib/harness/run.mjs');
  for (const id of Object.keys(HARNESSES)) {
    const h = harnessOf(id, cfgH);
    if (!h.path) { console.log(`✗ ${h.label.padEnd(18)} 没装（${h.bin}）`); continue; }
    const ms = modelsOf(id, cfgH);
    let line = `✓ ${h.label.padEnd(18)} ${h.path}\n    模型：${ms.slice(0, 8).map((m) => m.id).join('、') || '（读不到，用它自己的默认）'}${ms.length > 8 ? ` …共 ${ms.length} 个` : ''}`;
    if (live) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `larkdesk-doctor-${id}-`));
      const t0 = Date.now();
      const r = await runTurn(h, { prompt: 'Reply with exactly: PONG', cwd: dir, timeoutMs: 120_000 }).promise;
      line += `\n    试跑：${r.done.ok && /PONG/i.test(r.text) ? '✅' : '❌'} ${Math.round((Date.now() - t0) / 1000)}s ${r.done.ok ? r.text.slice(0, 40) : (r.done.error || '').slice(0, 160)}`;
    }
    console.log(line);
  }
}

async function search() {
  const { openIndex, refresh, search: q } = await import('../lib/search.mjs');
  const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const withValue = new Set(['--limit', '--agent', '--exclude']);
  const words = args.filter((a, i) => !a.startsWith('--') && !withValue.has(args[i - 1]));
  const db = openIndex(path.join(HOME, 'sessions.sqlite'));
  if (!args.includes('--no-refresh')) { try { refresh(db, { days: 120, budgetMs: 1500 }); } catch {} } // 查之前顺手刷一点，最多 1.5 秒
  const hits = q(db, words.join(' '), { limit: Number(opt('--limit', 6)), agent: opt('--agent'), exclude: args.flatMap((a, i) => (args[i - 1] === '--exclude' ? [a] : [])), interactive: args.includes('--interactive') });
  if (args.includes('--json')) return console.log(JSON.stringify({ ok: true, result: { kind: 'results', hits } }));
  for (const h of hits) console.log(`[${h.agent}] ${h.title}\n  ${h.cwd}  ${h.updatedAt}\n  ${h.evidence.snippet}\n  ${h.resumeCommand}\n`);
  if (!hits.length) console.log('没搜到');
}

async function index() {
  const { openIndex, refresh } = await import('../lib/search.mjs');
  const db = openIndex(path.join(HOME, 'sessions.sqlite'));
  const r = refresh(db, { days: Number(args[0] || 120), onProgress: (p) => process.stderr.write(`\r${p.changed} 个会话…`) });
  console.log(`\n${JSON.stringify(r)}`);
}

function serviceEnvPath() {
  const node = process.execPath;
  const dirs = [path.dirname(node), path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  for (const b of ['lark-cli', 'claude', 'codex', 'dsh', 'kimi', 'gemini', 'qwen', 'opencode', 'mimo', 'mcode', 'zcode', 'cursor-agent', 'qodercli', 'zstd', 'git']) {
    try { const p = execFileSync('/bin/sh', ['-lc', `command -v ${b}`], { encoding: 'utf8' }).trim(); if (p.startsWith('/')) dirs.unshift(path.dirname(p)); } catch {}
  }
  return [...new Set([path.dirname(node), ...dirs])].join(':'); // 装服务用的这个 node 放最前：子进程（lark-cli 等 #!/usr/bin/env node）也用它，别撞上坏掉的另一个 node
}

function install() {
  if (!fs.existsSync(path.join(HOME, 'config.json'))) { console.error('还没配置：先跑 larkdesk setup'); process.exit(1); }
  if (!fs.existsSync(path.join(ROOT, 'node_modules'))) spawnSync('npm', ['install', '--omit=dev'], { cwd: ROOT, stdio: 'inherit' });
  const bin = path.join(ROOT, 'bin/larkdesk.mjs');
  if (process.platform === 'darwin') {
    const plist = path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
    fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${bin}</string><string>run</string></array>
  <key>WorkingDirectory</key><string>${ROOT}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${HOME}/launchd.out.log</string>
  <key>StandardErrorPath</key><string>${HOME}/launchd.err.log</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${serviceEnvPath()}</string>
    <key>HOME</key><string>${os.homedir()}</string>
    <key>LARKDESK_HOME</key><string>${HOME}</string>
    <key>LANG</key><string>zh_CN.UTF-8</string>
  </dict>
</dict></plist>
`);
    const uid = process.getuid();
    spawnSync('launchctl', ['bootout', `gui/${uid}/${LABEL}`], { stdio: 'ignore' });
    spawnSync('sleep', ['2']);
    const r = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: 'inherit' });
    if (r.status !== 0) process.exit(1);
    console.log(`已装成 launchd 服务 ${LABEL}。日志：tail -f ${HOME}/larkdesk.log`);
    console.log('提醒：合盖睡眠时收不到消息。要一直在线：系统设置 → 电池 → 接电源时防止自动睡眠，或者 `caffeinate -s`。');
  } else {
    const unitDir = path.join(os.homedir(), '.config/systemd/user');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, 'larkdesk.service'), `[Unit]\nDescription=larkdesk\nAfter=network-online.target\n\n[Service]\nExecStart=${process.execPath} ${bin} run\nWorkingDirectory=${ROOT}\nEnvironment=PATH=${serviceEnvPath()}\nEnvironment=LARKDESK_HOME=${HOME}\nRestart=always\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n`);
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
    spawnSync('systemctl', ['--user', 'enable', '--now', 'larkdesk'], { stdio: 'inherit' });
    spawnSync('systemctl', ['--user', 'restart', 'larkdesk'], { stdio: 'inherit' });
    console.log(`已装成 systemd 用户服务 larkdesk。想退出登录后也跑：loginctl enable-linger ${os.userInfo().username}`);
  }
}

function uninstall() {
  if (process.platform === 'darwin') {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`], { stdio: 'inherit' });
    fs.rmSync(path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`), { force: true });
  } else spawnSync('systemctl', ['--user', 'disable', '--now', 'larkdesk'], { stdio: 'inherit' });
  console.log('已卸掉常驻服务（配置和会话记录还在）');
}

function status() {
  if (process.platform === 'darwin') spawnSync('/bin/sh', ['-c', `launchctl print gui/$(id -u)/${LABEL} 2>/dev/null | grep -E 'state|pid' | head -3 || echo 没在跑`], { stdio: 'inherit' });
  else spawnSync('systemctl', ['--user', 'status', 'larkdesk', '--no-pager'], { stdio: 'inherit' });
  try { console.log(execFileSync('tail', ['-5', path.join(HOME, 'larkdesk.log')], { encoding: 'utf8' })); } catch {}
}

main().catch((e) => { console.error(e.message); process.exit(1); });
