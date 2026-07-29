/** 日志级别 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const VALID_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];

/** 默认日志级别：可通过 LOG_LEVEL 环境变量覆盖（如 LOG_LEVEL=debug） */
function defaultLevel(): LogLevel {
  const env = process.env.LOG_LEVEL as LogLevel | undefined;
  return env && VALID_LEVELS.includes(env) ? env : 'info';
}

/** 简单日志工具 */
export class Logger {
  constructor(
    private readonly prefix: string,
    private readonly level: LogLevel = defaultLevel(),
  ) {}

  debug(msg: string, ...args: unknown[]): void {
    this.log('debug', msg, ...args);
  }

  info(msg: string, ...args: unknown[]): void {
    this.log('info', msg, ...args);
  }

  warn(msg: string, ...args: unknown[]): void {
    this.log('warn', msg, ...args);
  }

  error(msg: string, ...args: unknown[]): void {
    this.log('error', msg, ...args);
  }

  private log(level: LogLevel, msg: string, ...args: unknown[]): void {
    const levelOrder: LogLevel[] = ['debug', 'info', 'warn', 'error'];
    if (levelOrder.indexOf(level) < levelOrder.indexOf(this.level)) return;

    const ts = new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
    const line = `[${ts}] [${level.toUpperCase()}] [${this.prefix}] ${msg}`;

    switch (level) {
      case 'error': console.error(line, ...args); break;
      case 'warn':  console.warn(line, ...args); break;
      default:      console.log(line, ...args); break;
    }
  }
}
