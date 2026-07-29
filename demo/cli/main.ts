#!/usr/bin/env tsx
/**
 * GalNext CLI Demo 入口。
 *
 * 启动后显示主菜单，支持：
 *   [1] 开始新游戏    — 选择世界 → Player 交互模式
 *   [2] 读取存档      — 选择存档 → Player 交互模式 / Auto 自动推演（可选小说断点续传）
 *   [3] 自动推演      — 选择世界 → Auto 自动模式
 *   [0] 退出
 *
 * 推演中支持命令：/save, /menu, /quit
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as readline from 'node:readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { runPlayerMode } from './PlayerMode.js';
import type { PlayerModeResult } from './PlayerMode.js';
import { runAutoMode } from './AutoMode.js';
import type { AutoModeResult } from './AutoMode.js';
import { loadWorlds } from './world-loader.js';
import type { WorldPreset } from './world-loader.js';

// ========== 工具函数 ==========

/** 清屏 */
function clearScreen(): void {
  process.stdout.write('\x1B[2J\x1B[H');
}

/** 创建简单的 readline 问答接口 */
function createMenuRL(): readline.Interface {
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
}

/** 提问并返回答案 */
function ask(rl: readline.Interface, prompt: string): Promise<string> {
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      resolve(answer.trim());
    });
  });
}

// ========== 菜单 ==========

/** 主菜单选项 */
type MainMenuChoice = 'new_game' | 'load_save' | 'auto' | 'quit';

async function showMainMenu(): Promise<MainMenuChoice> {
  const rl = createMenuRL();

  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║         GalNext - AI 剧情生成引擎                    ║');
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log('║                                                      ║');
  console.log('║   [1] 开始新游戏                                      ║');
  console.log('║   [2] 读取存档                                        ║');
  console.log('║   [3] 自动推演 (Auto)                                 ║');
  console.log('║   [0] 退出                                            ║');
  console.log('║                                                      ║');
  console.log('╚══════════════════════════════════════════════════════╝');

  while (true) {
    const answer = await ask(rl, '\n  输入数字选择: ');
    switch (answer) {
      case '1': rl.close(); return 'new_game';
      case '2': rl.close(); return 'load_save';
      case '3': rl.close(); return 'auto';
      case '0': rl.close(); return 'quit';
      default: console.log('  无效选择，请输入 0-3 之间的数字。');
    }
  }
}

// ========== 世界选择 ==========

async function showWorldMenu(worlds: WorldPreset[]): Promise<WorldPreset | null> {
  if (worlds.length === 0) {
    console.log('\n  没有找到可用的世界预设文件 (demo/worlds/*.md)\n');
    return null;
  }

  const rl = createMenuRL();

  console.log('\n╔══════════════════════════════════════════════════════╗');
  console.log('║         选择世界                                      ║');
  console.log('╠══════════════════════════════════════════════════════╣');

  for (let i = 0; i < worlds.length; i++) {
    const w = worlds[i]!;
    const label = `  [${i + 1}] ${w.name} (${w.file}.md)`;
    // 对齐右侧边框
    const padding = Math.max(0, 52 - label.length);
    console.log(`║${label}${' '.repeat(padding)}║`);
  }

  console.log('║                                                      ║');
  console.log('║   [0] 返回                                            ║');
  console.log('╚══════════════════════════════════════════════════════╝');

  while (true) {
    const answer = await ask(rl, '\n  输入数字选择: ');
    if (answer === '0') {
      rl.close();
      return null; // 返回
    }
    const num = parseInt(answer, 10);
    if (isNaN(num) || num < 1 || num > worlds.length) {
      console.log(`  无效选择，请输入 0-${worlds.length} 之间的数字。`);
      continue;
    }
    rl.close();
    return worlds[num - 1]!;
  }
}

// ========== 存档选择 ==========

interface SaveFile {
  name: string;
  path: string;
  mtime: Date;
}

async function showSaveMenu(savesDir: string): Promise<string | null> {
  // 确保目录存在
  if (!fs.existsSync(savesDir)) {
    console.log('\n  存档目录不存在，还没有存档文件。\n');
    return null;
  }

  const files = fs.readdirSync(savesDir)
    .filter((f) => f.endsWith('.json'))
    .map((f): SaveFile => {
      const fullPath = path.join(savesDir, f);
      const stat = fs.statSync(fullPath);
      return { name: f, path: fullPath, mtime: stat.mtime };
    })
    .sort((a, b) => b.mtime.getTime() - a.mtime.getTime()); // 按时间倒序

  if (files.length === 0) {
    console.log('\n  存档目录为空，还没有存档文件。\n');
    return null;
  }

  const rl = createMenuRL();

  console.log('\n╔══════════════════════════════════════════════════════╗');
  console.log('║         选择存档                                      ║');
  console.log('╠══════════════════════════════════════════════════════╣');

  for (let i = 0; i < files.length; i++) {
    const f = files[i]!;
    const dateStr = f.mtime.toLocaleString('zh-CN');
    const label = `  [${i + 1}] ${f.name}`;
    const padding = Math.max(0, 52 - label.length);
    console.log(`║${label}${' '.repeat(padding)}║`);
    const dateLabel = `       ${dateStr}`;
    const dpad = Math.max(0, 52 - dateLabel.length);
    console.log(`║${dateLabel}${' '.repeat(dpad)}║`);
  }

  console.log('║                                                      ║');
  console.log('║   [0] 返回                                            ║');
  console.log('╚══════════════════════════════════════════════════════╝');

  while (true) {
    const answer = await ask(rl, '\n  输入数字选择: ');
    if (answer === '0') {
      rl.close();
      return null;
    }
    const num = parseInt(answer, 10);
    if (isNaN(num) || num < 1 || num > files.length) {
      console.log(`  无效选择，请输入 0-${files.length} 之间的数字。`);
      continue;
    }
    rl.close();
    return files[num - 1]!.path;
  }
}

// ========== 主流程 ==========

/** 读档后的继续方式选择 */
async function showLoadModeMenu(): Promise<'player' | 'auto' | null> {
  const rl = createMenuRL();
  console.log('\n  继续方式: [1] Player 交互模式 (默认，回车即选)  [2] Auto 自动推演  [0] 返回');
  while (true) {
    const answer = await ask(rl, '  输入数字选择: ');
    if (answer === '' || answer === '1') { rl.close(); return 'player'; }
    if (answer === '2') { rl.close(); return 'auto'; }
    if (answer === '0') { rl.close(); return null; }
    console.log('  无效选择，请输入 0-2 之间的数字。');
  }
}

/**
 * 选择要断点续传的小说文件（demo/novels/*.md）。
 * 返回文件路径；返回 null 表示新建小说（非"返回"语义）。
 */
async function showNovelMenu(novelsDir: string): Promise<string | null> {
  if (!fs.existsSync(novelsDir)) {
    console.log('\n  还没有已保存的小说，将新建小说。');
    return null;
  }

  const files = fs.readdirSync(novelsDir)
    .filter((f) => f.endsWith('.md'))
    .map((f): SaveFile => {
      const fullPath = path.join(novelsDir, f);
      const stat = fs.statSync(fullPath);
      return { name: f, path: fullPath, mtime: stat.mtime };
    })
    .sort((a, b) => b.mtime.getTime() - a.mtime.getTime()); // 按时间倒序

  if (files.length === 0) {
    console.log('\n  还没有已保存的小说，将新建小说。');
    return null;
  }

  const rl = createMenuRL();

  console.log('\n╔══════════════════════════════════════════════════════╗');
  console.log('║         选择要续写的小说                              ║');
  console.log('╠══════════════════════════════════════════════════════╣');

  for (let i = 0; i < files.length; i++) {
    const f = files[i]!;
    const dateStr = f.mtime.toLocaleString('zh-CN');
    const label = `  [${i + 1}] ${f.name}`;
    const padding = Math.max(0, 52 - label.length);
    console.log(`║${label}${' '.repeat(padding)}║`);
    const dateLabel = `       ${dateStr}`;
    const dpad = Math.max(0, 52 - dateLabel.length);
    console.log(`║${dateLabel}${' '.repeat(dpad)}║`);
  }

  console.log('║                                                      ║');
  console.log('║   [0] 新建小说                                        ║');
  console.log('╚══════════════════════════════════════════════════════╝');

  while (true) {
    const answer = await ask(rl, '\n  输入数字选择: ');
    if (answer === '0') {
      rl.close();
      return null; // 新建小说
    }
    const num = parseInt(answer, 10);
    if (isNaN(num) || num < 1 || num > files.length) {
      console.log(`  无效选择，请输入 0-${files.length} 之间的数字。`);
      continue;
    }
    rl.close();
    return files[num - 1]!.path;
  }
}

async function main(): Promise<void> {
  // 解析 --help
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    return;
  }

  const worldsDir = path.resolve(__dirname, '..', 'worlds');
  const savesDir = path.resolve(__dirname, '..', 'saves');
  const novelsDir = path.resolve(__dirname, '..', 'novels');

  // 确保存档目录存在
  if (!fs.existsSync(savesDir)) {
    fs.mkdirSync(savesDir, { recursive: true });
  }

  // 主循环
  let running = true;
  while (running) {
    clearScreen();
    const choice = await showMainMenu();

    switch (choice) {
      case 'new_game': {
        // 1. 选择世界
        const worlds = loadWorlds(worldsDir);
        const selected = await showWorldMenu(worlds);
        if (!selected) continue; // 返回主菜单

        // 2. 启动 Player 模式
        // worldData: 硬编码预设的固定 KV（向后兼容）
        // worldRules: .md 文件的原始内容，传给 Iterator 用于 LLM 世界生成
        const result = await runPlayerMode({
          worldData: selected.data,
          worldRules: selected.rules,
        });
        running = handleModeResult(result);
        break;
      }

      case 'load_save': {
        // 1. 选择存档
        const savePath = await showSaveMenu(savesDir);
        if (!savePath) continue;

        // 2. 选择继续方式（Player 交互 / Auto 自动推演）
        const mode = await showLoadModeMenu();
        if (!mode) continue;

        if (mode === 'player') {
          // 3a. Player 模式（从存档恢复）
          const result = await runPlayerMode({ loadPath: savePath });
          running = handleModeResult(result);
        } else {
          // 3b. Auto 模式：可选择已有小说断点续传（[0] 新建小说）
          const novelPath = await showNovelMenu(novelsDir);
          const result = await runAutoMode({
            loadPath: savePath,
            novelPath: novelPath ?? undefined,
          });
          running = handleModeResult(result);
        }
        break;
      }

      case 'auto': {
        // 1. 选择世界
        const worlds = loadWorlds(worldsDir);
        const selected = await showWorldMenu(worlds);
        if (!selected) continue;

        // 2. 启动 Auto 模式
        // worldData: 硬编码预设的固定 KV（向后兼容）
        // worldRules: .md 文件的原始内容，传给 Iterator 用于 LLM 世界生成
        const result = await runAutoMode({
          worldData: selected.data,
          worldRules: selected.rules,
          worldName: selected.name,
        });
        running = handleModeResult(result);
        break;
      }

      case 'quit':
        running = false;
        break;
    }
  }

  console.log('\n感谢使用 GalNext！再见。\n');
}

/** 处理模式返回值，返回是否继续运行 */
function handleModeResult(result: PlayerModeResult | AutoModeResult): boolean {
  switch (result) {
    case 'quit':
      console.log('\n感谢使用 GalNext！再见。\n');
      return false;
    case 'menu':
      // 返回主菜单，暂停一下让用户看到返回信息
      console.log('\n按 Enter 返回主菜单...');
      return true;
    default:
      // undefined — 推演自然结束
      console.log('\n按 Enter 返回主菜单...');
      return true;
  }
}

/** 打印帮助 */
function printHelp(): void {
  console.log(`
GalNext CLI Demo
================

用法:
  tsx demo/cli/main.ts

启动后通过菜单选择：
  [1] 开始新游戏   — 选择世界预设，进入 Player 交互推演模式
  [2] 读取存档     — 选择存档文件，以 Player 或 Auto 模式继续推演；
                     Auto 模式可选择 demo/novels/ 中已有小说断点续传
  [3] 自动推演     — 选择世界预设，进入 Auto 自动推演模式
  [0] 退出

推演中可用命令：
  /save [path]    保存存档（可选路径）
  /menu           中断推演并返回主菜单
  /quit           退出程序
  Ctrl+C          中断并返回主菜单

环境变量 (通过 .env 文件配置):
  LLM_PROVIDER        LLM 提供商 (deepseek | openai, 默认: deepseek)
  DEEPSEEK_API_KEY    Deepseek API 密钥
  OPENAI_API_KEY      OpenAI API 密钥
`);
}

// ========== 入口 ==========

main().catch((err) => {
  console.error('未捕获的错误:', err);
  process.exit(1);
});
