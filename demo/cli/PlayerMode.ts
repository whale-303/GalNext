/**
 * Player 交互模式。
 *
 * 玩家通过 CLI 选项来操控自己的角色（entity.player）。
 * 当引擎需要玩家行动时，LLM 生成选项 → CLI 展示 → 玩家选择 → 上报行动。
 *
 * 支持命令：
 *   /save [path]  保存存档
 *   /menu         中断推演，返回主菜单
 *   /quit         退出程序
 *
 * 返回 'menu' 表示用户请求返回主菜单，返回 'quit' 表示退出程序，
 * 返回 undefined 表示推演自然结束。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as readline from 'node:readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

import { GalNextEngine } from '../../src/index.js';
import { ScopedKVStore } from '../../src/world/ScopedKVStore.js';
import { LLMProviderFactory } from '../../src/llm/LLMProviderFactory.js';
import { loadConfig } from '../../src/utils/config.js';
import { PlayerAgent } from './PlayerAgent.js';
import type { PlayerInputHandler } from './PlayerAgent.js';
import type { SerializedWorld } from '../../src/core/types.js';
import type { AgentMessage } from '../../src/core/messages.js';

/** PlayerMode 启动选项 */
export interface PlayerModeOptions {
  /** 存档文件路径（加载存档） */
  loadPath?: string;
  /** 初始世界 KV 数据（固定预设，向后兼容） */
  worldData?: Record<string, unknown>;
  /** 世界构建规则（.md 文件原始内容），传给 Iterator 用于 LLM 生成初始世界 */
  worldRules?: string;
}

/** Player 模式返回值 */
export type PlayerModeResult = 'menu' | 'quit' | undefined;

/**
 * 启动 Player 交互模式。
 * 返回 'menu' 或 'quit' 表示用户请求的操作，undefined 表示正常结束。
 */
export async function runPlayerMode(opts: PlayerModeOptions): Promise<PlayerModeResult> {
  console.log('\n╔══════════════════════════════════════════════════════╗');
  console.log('║         GalNext - Player 交互模式                    ║');
  console.log('║  输入数字选择行动  |  /save <path> 存档  |  /menu    ║');
  console.log('║  /quit 退出  |  Ctrl+C 中断                          ║');
  console.log('╚══════════════════════════════════════════════════════╝\n');

  // 用于从内部中断推演的共享状态
  const userActionResult: { value: PlayerModeResult } = { value: undefined };

  // 1. 创建引擎
  const engine = new GalNextEngine();

  // 2. 加载存档（如果指定）
  if (opts.loadPath) {
    loadSaveFile(engine, opts.loadPath);
  }

  // 3. 创建输入管理器
  const input = createInputManager(userActionResult);

  // 4. 创建 PlayerAgent 并注册到 MessageBus
  const world = engine.getWorld();
  const messageBus = engine.getMessageBus();

  const playerKV = new ScopedKVStore(
    world,
    ['entity.player.**', 'worldview.**', 'event.**', 'global.**', 'relation.**'],
    false,
  );

  const playerLLM = LLMProviderFactory.createFromAppConfig(loadConfig());

  const playerAgent = new PlayerAgent({
    llmProvider: playerLLM,
    messageBus,
    kvStore: playerKV,
    askPlayer: input.askPlayer,
  });

  // 轻量挂载：PlayerAgent 只实现 IMessageHandler，走引擎的 registerHandler
  engine.registerHandler(playerAgent.id, playerAgent);

  // 5. 订阅消息事件，实时输出剧情
  setupStoryDisplay(messageBus);

  // 6. 注册命令处理器
  const savesDir = path.resolve(__dirname, '..', 'saves');
  input.onCommand((cmd, arg) => {
    switch (cmd) {
      case 'save': {
        const savePath = arg
          ? path.resolve(arg)
          : path.join(savesDir, `auto_${Date.now()}.json`);
        saveGame(engine, savePath);
        break;
      }
      case 'menu':
        console.log('\n  返回主菜单...');
        engine.abort();
        userActionResult.value = 'menu';
        break;
      case 'quit':
        engine.abort();
        userActionResult.value = 'quit';
        break;
      default:
        console.log(`  未知命令: /${cmd}`);
    }
  });

  // 7. 设置 Ctrl+C 处理
  const onSigInt = () => {
    console.log('\n\n  收到中断信号，返回主菜单...');
    engine.abort();
    userActionResult.value = 'menu';
  };
  process.on('SIGINT', onSigInt);

  // 8. 启动引擎推演
  const initialWorld = opts.loadPath ? undefined : (opts.worldData ?? undefined);
  try {
    await engine.start(initialWorld, opts.worldRules);
  } catch {
    // 忽略因 abort 导致的错误
  }

  // 9. 清理
  process.off('SIGINT', onSigInt);
  input.close();

  // 10. 如果用户请求了 /menu 或 /quit，直接返回
  if (userActionResult.value) {
    return userActionResult.value;
  }

  console.log('\n=== 推演结束 ===');
  return undefined;
}

// ========== 输入管理器 ==========

interface InputManager {
  askPlayer: PlayerInputHandler;
  onCommand: (cb: (cmd: string, arg: string) => void) => void;
  close: () => void;
}

function createInputManager(actionResult: { value: PlayerModeResult }): InputManager {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  let waitingForChoice = false;
  let choiceResolve: ((value: string) => void) | null = null;
  let commandCallback: ((cmd: string, arg: string) => void) | null = null;

  rl.on('line', (line) => {
    const trimmed = line.trim();

    if (waitingForChoice && choiceResolve) {
      // 先检查是否是全局命令
      if (trimmed.startsWith('/')) {
        const parts = trimmed.split(/\s+/);
        const cmd = parts[0]?.slice(1) ?? '';
        const arg = parts.slice(1).join(' ');

        if (cmd === 'quit') {
          actionResult.value = 'quit';
          waitingForChoice = false;
          choiceResolve(''); // 释放等待，让 PlayerAgent 继续（引擎会因 abort 退出）
          choiceResolve = null;
          return;
        }

        if (cmd === 'menu') {
          actionResult.value = 'menu';
          waitingForChoice = false;
          choiceResolve(''); // 释放等待
          choiceResolve = null;
          return;
        }

        if (cmd === 'save') {
          commandCallback?.(cmd, arg);
          process.stdout.write('\n  输入选项编号: ');
          return;
        }

        // 未知命令，继续等待
        console.log(`  未知命令: /${cmd}。输入数字选择行动。`);
        return;
      }

      waitingForChoice = false;
      choiceResolve(trimmed);
      choiceResolve = null;
    } else {
      // 非等待状态：检查命令
      if (trimmed.startsWith('/')) {
        const parts = trimmed.split(/\s+/);
        const cmd = parts[0]?.slice(1) ?? '';
        const arg = parts.slice(1).join(' ');
        commandCallback?.(cmd, arg);
      } else if (trimmed) {
        console.log('  输入 "/save <path>" 存档、"/menu" 返回菜单 或 "/quit" 退出');
      }
    }
  });

  return {
    askPlayer: (prompt: string): Promise<string> => {
      waitingForChoice = true;
      process.stdout.write(prompt);
      return new Promise((resolve) => {
        choiceResolve = resolve;
      });
    },
    onCommand: (cb: (cmd: string, arg: string) => void) => {
      commandCallback = cb;
    },
    close: () => {
      rl.close();
    },
  };
}

// ========== 剧情展示 ==========

function setupStoryDisplay(
  messageBus: ReturnType<typeof GalNextEngine.prototype.getMessageBus>,
): void {
  messageBus.on('event.dispatch', async (msg: AgentMessage) => {
    const payload = msg.payload as {
      eventId?: string;
      description?: string;
      involvedEntities?: string[];
    };
    console.log('\n' + '─'.repeat(60));
    console.log(`  [新事件] ${payload.description ?? payload.eventId ?? ''}`);
    if (payload.involvedEntities) {
      console.log(`  涉及: ${payload.involvedEntities.join(', ')}`);
    }
    console.log('─'.repeat(60));
  });

  messageBus.on('event.report', async (msg: AgentMessage) => {
    const payload = msg.payload as {
      eventId?: string;
      turn?: number;
      progress?: string;
    };
    if (payload.progress) {
      const lines = payload.progress.split('\n').filter(Boolean);
      const recent = lines.slice(-3);
      for (const line of recent) {
        console.log(`  [进展] ${line.slice(0, 200)}`);
      }
    }
  });

  messageBus.on('event.completed', async (msg: AgentMessage) => {
    const payload = msg.payload as {
      eventId?: string;
      summary?: string;
      totalTurns?: number;
    };
    console.log('\n' + '─'.repeat(60));
    console.log(`  [事件结束] ${payload.summary ?? ''} (${payload.totalTurns ?? 0} 回合)`);
    console.log('─'.repeat(60) + '\n');
  });

  messageBus.on('entity.action', async (msg: AgentMessage) => {
    const payload = msg.payload as {
      entityId?: string;
      entityName?: string;
      action?: string;
      intensity?: string;
    };
    if (payload.entityId === 'entity.player') return;

    const name = payload.entityName ?? payload.entityId ?? '未知';
    const action = payload.action ?? '';
    if (action) {
      console.log(`  [${name}] ${action}`);
    }
  });
}

// ========== 存档 / 读档 ==========

function saveGame(engine: GalNextEngine, filePath: string): void {
  try {
    const world = engine.getWorld();
    const data = world.serialize();

    data.messageLog = engine
      .getMessageBus()
      .getMessageLog()
      .map((m) => ({
        from: m.from,
        to: m.to,
        type: m.type,
        payload: m.payload,
        timestamp: m.timestamp,
        correlationId: m.correlationId,
      }));

    const resolvedPath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.writeFileSync(resolvedPath, JSON.stringify(data, null, 2), 'utf-8');
    console.log(`\n  [存档] 已保存到: ${resolvedPath}`);
  } catch (err) {
    console.error(`\n  [错误] 存档失败:`, err);
  }
}

function loadSaveFile(engine: GalNextEngine, filePath: string): void {
  try {
    const resolvedPath = path.resolve(filePath);
    const raw = fs.readFileSync(resolvedPath, 'utf-8');
    const data = JSON.parse(raw) as SerializedWorld;
    engine.getWorld().deserialize(data);
    console.log(`  [读档] 已从 ${resolvedPath} 恢复世界状态\n`);
  } catch (err) {
    console.error(`  [错误] 读档失败:`, err);
  }
}
