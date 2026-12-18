import type { Config } from "./config.js";

export function text(value: string): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: value }] };
}

export function json(value: unknown): { content: { type: "text"; text: string }[] } {
  return text(JSON.stringify(value, null, 2));
}

export function guardWrite(cfg: Config, action: string): void {
  if (!cfg.allowWrite) {
    throw new Error(`写操作已禁用：${action} 需要设置 SSH_ALLOW_WRITE=true 后才能执行`);
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// 单引号转义，用于拼接远端 shell 命令
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function cwdPrefix(cwd?: string): string {
  const raw = cwd?.trim();
  if (!raw) return "";
  if (raw === "~") return "cd ~ && ";
  if (raw.startsWith("~/")) return `cd ~/${shellQuote(raw.slice(2))} && `;
  return `cd ${shellQuote(raw)} && `;
}

export function formatExecResult(result: {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  signal?: string;
}): Record<string, unknown> {
  return {
    exitCode: result.exitCode,
    signal: result.signal ?? null,
    timedOut: result.timedOut,
    truncated: result.truncated,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}
