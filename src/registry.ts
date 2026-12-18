import type { Config, ServerEntry } from "./config.js";
import { SshClient } from "./ssh.js";

export type Target = {
  server: string;
  entry: ServerEntry;
  client: SshClient;
};

type Entry = { cfg: ServerEntry; client: SshClient };

// 管理多个 SSH 服务器，把 server 参数解析为目标服务器
export class Registry {
  private entries: Entry[];

  constructor(private readonly config: Config) {
    this.entries = config.servers.map((cfg) => ({
      cfg,
      client: new SshClient(cfg, config),
    }));
  }

  private describe(): string {
    return this.entries.map((entry) => entry.cfg.name).join(", ");
  }

  list(): {
    name: string;
    host: string;
    port: number;
    username: string;
    auth: "password" | "privateKey";
    cwd: string | null;
    timeoutMs: number;
  }[] {
    return this.entries.map((entry) => ({
      name: entry.cfg.name,
      host: entry.cfg.host,
      port: entry.cfg.port,
      username: entry.cfg.username,
      auth: entry.cfg.password ? "password" : "privateKey",
      cwd: entry.cfg.cwd ?? null,
      timeoutMs: entry.cfg.timeoutMs,
    }));
  }

  // 单实例自动选中；多实例必须显式传 server（或配置 SSH_DEFAULT_SERVER）
  resolve(input?: string): Target {
    const raw = input?.trim().toLowerCase();
    let entry: Entry | undefined;

    if (raw) {
      entry = this.entries.find((item) => item.cfg.name === raw);
      if (!entry) {
        throw new Error(`未知的 SSH 服务器 "${input}"。已配置：${this.describe()}`);
      }
    } else if (this.entries.length === 1) {
      entry = this.entries[0];
    } else if (this.config.defaultServer) {
      entry = this.entries.find((item) => item.cfg.name === this.config.defaultServer);
    } else {
      throw new Error(`存在多个 SSH 服务器，请传 server。可选：${this.describe()}`);
    }

    if (!entry) throw new Error(`未找到 SSH 服务器 "${input}"。已配置：${this.describe()}`);
    return { server: entry.cfg.name, entry: entry.cfg, client: entry.client };
  }

  closeAll(): void {
    for (const entry of this.entries) entry.client.close();
  }
}
