import { chmod, lstat as lstatLocal, readFile, rename as renameLocal, unlink as unlinkLocal } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash, createHmac, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import type { Client as SshClientConn, ClientChannel, ConnectConfig, SFTPWrapper } from "ssh2";
import type { Config, ServerEntry } from "./config.js";
import { cwdPrefix, shellQuote } from "./util.js";

const { Client } = ssh2;

export type ExecResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  signal?: string;
};

export type TaskStatus = "running" | "exited" | "failed" | "cancelled";

type Task = {
  id: string;
  command: string;
  cwd?: string;
  pid?: number;
  pidParsed: boolean;
  head: string;
  output: string;
  droppedChars: number;
  status: TaskStatus;
  exitCode: number | null;
  signal?: string;
  startedAt: string;
  endedAt?: string;
  stream?: ClientChannel;
};

export type TaskSnapshot = {
  taskId: string;
  command: string;
  cwd: string | null;
  pid: number | null;
  status: TaskStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt: string | null;
  droppedChars: number;
  nextOffset: number;
};

const MAX_TASK_BUFFER = 512 * 1024;
const MAX_KEPT_TASKS = 50;
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;

function normalizeFingerprint(value: string): string {
  const trimmed = value.trim().replace(/^SHA256:/i, "");
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
  return Buffer.from(trimmed, "base64").toString("hex").toLowerCase();
}

function knownHostPatternMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(value);
}

function knownHostEntryMatches(pattern: string, value: string): boolean {
  if (!pattern.startsWith("|1|")) return knownHostPatternMatches(pattern, value);
  const [, , saltRaw, hashRaw] = pattern.split("|");
  if (!saltRaw || !hashRaw) return false;
  const actual = createHmac("sha1", Buffer.from(saltRaw, "base64")).update(value).digest();
  return actual.equals(Buffer.from(hashRaw, "base64"));
}

function loadKnownHostHashes(host: string, port: number): { allowed: Set<string>; revoked: Set<string> } {
  const target = port === 22 ? host : `[${host}]:${port}`;
  const allowed = new Set<string>();
  const revoked = new Set<string>();
  const content = readFileSync(path.join(os.homedir(), ".ssh", "known_hosts"), "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const fields = trimmed.split(/\s+/);
    const marker = fields[0]?.startsWith("@") ? fields.shift() : undefined;
    if (!fields[0] || !fields[1] || !fields[2]) continue;
    const patterns = fields[0].split(",");
    if (patterns.some((item) => item.startsWith("!") && knownHostEntryMatches(item.slice(1), target))) continue;
    if (!patterns.some((item) => !item.startsWith("!") && knownHostEntryMatches(item, target))) continue;
    const parsed = ssh2.utils.parseKey(`${fields[1]} ${fields[2]}`);
    if (!parsed || parsed instanceof Error || typeof parsed === "string" || Array.isArray(parsed)) continue;
    const hash = createHash("sha256").update(parsed.getPublicSSH()).digest("hex");
    if (marker === "@revoked") revoked.add(hash);
    else if (marker !== "@cert-authority") allowed.add(hash);
  }
  return { allowed, revoked };
}

async function resolvePrivateKey(raw: string): Promise<string> {
  if (raw.includes("-----BEGIN")) return raw.replace(/\\n/g, "\n");
  const file = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
  return await readFile(file, "utf8");
}

function makeCollector(budget: { remaining: number }) {
  const chunks: Buffer[] = [];
  let truncated = false;
  return {
    push(chunk: Buffer): void {
      if (budget.remaining <= 0) {
        if (chunk.length > 0) truncated = true;
        return;
      }
      const take = Math.min(chunk.length, budget.remaining);
      chunks.push(chunk.subarray(0, take));
      budget.remaining -= take;
      if (take < chunk.length) truncated = true;
    },
    text(): string {
      return Buffer.concat(chunks).toString("utf8");
    },
    get truncated(): boolean {
      return truncated;
    },
  };
}

function fileKind(mode: number): "dir" | "file" | "link" | "other" {
  const type = mode & 0o170000;
  if (type === 0o040000) return "dir";
  if (type === 0o100000) return "file";
  if (type === 0o120000) return "link";
  return "other";
}

export class SshClient {
  private conn?: SshClientConn;
  private connPromise?: Promise<SshClientConn>;
  private sftpPromise?: Promise<SFTPWrapper>;
  private ready = false;
  private broken = false;
  private handshakeError?: Error;
  private tasks = new Map<string, Task>();
  private taskSeq = 0;

  constructor(
    readonly entry: ServerEntry,
    private readonly config: Config,
  ) {}

  private reset(): void {
    const conn = this.conn;
    this.conn = undefined;
    this.connPromise = undefined;
    this.sftpPromise = undefined;
    this.ready = false;
    this.broken = true;
    if (conn) {
      try {
        conn.end();
      } catch {
        // ignore
      }
    }
  }

  close(): void {
    for (const task of this.tasks.values()) {
      if (task.status === "running") {
        task.status = "cancelled";
        task.endedAt = new Date().toISOString();
        try {
          task.stream?.close();
        } catch {
          // ignore
        }
      }
    }
    this.reset();
  }

  private getConnection(): Promise<SshClientConn> {
    if (this.conn && this.ready) return Promise.resolve(this.conn);
    if (this.connPromise) return this.connPromise;

    const entry = this.entry;
    const promise = (async () => {
      const cfg: ConnectConfig = {
        host: entry.host,
        port: entry.port,
        username: entry.username,
        password: entry.password,
        privateKey: entry.privateKey ? await resolvePrivateKey(entry.privateKey) : undefined,
        passphrase: entry.passphrase,
        readyTimeout: entry.timeoutMs,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
      };
      this.handshakeError = undefined;
      if (entry.hostFingerprint) {
        const expected = normalizeFingerprint(entry.hostFingerprint);
        cfg.hostHash = "sha256";
        cfg.hostVerifier = (hashedKey: string) => {
          const actual = normalizeFingerprint(hashedKey);
          if (actual === expected) return true;
          this.handshakeError = new Error(
            `主机指纹不匹配：期望 ${entry.hostFingerprint}，实际 SHA256:${Buffer.from(actual, "hex").toString("base64")}`,
          );
          return false;
        };
      } else {
        cfg.hostHash = "sha256";
        try {
          const known = loadKnownHostHashes(entry.host, entry.port);
          cfg.hostVerifier = (hashedKey: string) => {
            const actual = normalizeFingerprint(hashedKey);
            if (known.revoked.has(actual)) {
              this.handshakeError = new Error(`主机密钥已被 known_hosts 标记为撤销：${entry.host}`);
              return false;
            }
            if (known.allowed.has(actual)) return true;
            this.handshakeError = new Error(
              `主机 ${entry.host}:${entry.port} 不在 known_hosts 中或密钥已变化；请更新 known_hosts 或配置主机指纹`,
            );
            return false;
          };
        } catch (error) {
          this.handshakeError = new Error(
            `无法读取 known_hosts 校验主机密钥：${error instanceof Error ? error.message : String(error)}`,
          );
          cfg.hostVerifier = () => false;
        }
      }
      return await new Promise<SshClientConn>((resolve, reject) => {
        const client = new Client();
        let settled = false;
        const fail = (error: Error) => {
          this.broken = true;
          if (this.conn === client) {
            this.conn = undefined;
            this.ready = false;
            this.sftpPromise = undefined;
          }
          if (!settled) {
            settled = true;
            reject(this.handshakeError ?? error);
          }
        };
        client.on("ready", () => {
          if (settled) return;
          settled = true;
          this.conn = client;
          this.ready = true;
          this.broken = false;
          resolve(client);
        });
        client.on("error", fail);
        client.on("close", () => {
          if (this.conn === client) {
            this.conn = undefined;
            this.ready = false;
            this.sftpPromise = undefined;
            this.broken = true;
          }
        });
        client.connect(cfg);
      });
    })();

    this.connPromise = promise;
    promise.then(
      () => {
        if (this.connPromise === promise) this.connPromise = undefined;
      },
      () => {
        if (this.connPromise === promise) this.connPromise = undefined;
      },
    );
    return promise;
  }

  private async withConnection<T>(fn: (conn: SshClientConn) => Promise<T>): Promise<T> {
    const conn = await this.getConnection();
    try {
      return await fn(conn);
    } catch (error) {
      if (!this.broken || this.conn !== conn) throw error;
      this.reset();
      const retry = await this.getConnection();
      return await fn(retry);
    }
  }

  private async getSftp(): Promise<SFTPWrapper> {
    if (this.sftpPromise) return this.sftpPromise;
    const promise = this.withConnection(
      (conn) =>
        new Promise<SFTPWrapper>((resolve, reject) => {
          conn.sftp((error, sftp) => (error ? reject(error) : resolve(sftp)));
        }),
    );
    this.sftpPromise = promise;
    promise.catch(() => {
      if (this.sftpPromise === promise) this.sftpPromise = undefined;
    });
    return promise;
  }

  async exec(
    command: string,
    opts: { cwd?: string; timeoutMs?: number; maxBytes?: number } = {},
  ): Promise<ExecResult> {
    const inner = `${cwdPrefix(opts.cwd)}${command}`;
    const full = `echo __SSH_MCP_EXEC_PID__$$; exec sh -c ${shellQuote(inner)}`;
    const timeoutMs = opts.timeoutMs ?? this.entry.timeoutMs;
    const maxBytes = opts.maxBytes ?? this.config.maxOutputBytes;
    return this.withConnection(
      (conn) =>
        new Promise<ExecResult>((resolve, reject) => {
          conn.exec(full, (error, stream) => {
            if (error) {
              reject(error);
              return;
            }
            const budget = { remaining: maxBytes };
            const out = makeCollector(budget);
            const err = makeCollector(budget);
            let settled = false;
            let closed = false;
            let exitSeen = false;
            let closeTimer: NodeJS.Timeout | undefined;
            let exitCode: number | null = null;
            let signal: string | undefined;
            let timedOut = false;
            let pid: number | undefined;
            let pidParsed = false;
            let head = Buffer.alloc(0);

            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              clearTimeout(closeTimer);
              if (!pidParsed && head.length > 0) out.push(head);
              resolve({
                exitCode,
                signal,
                stdout: out.text(),
                stderr: err.text(),
                truncated: out.truncated || err.truncated,
                timedOut,
              });
            };

            // close 与 exit 事件顺序不保证，close 后稍等 exit 再结束
            const maybeFinish = () => {
              if (!closed) return;
              if (exitSeen) finish();
              else if (!closeTimer) closeTimer = setTimeout(finish, 100);
            };

            const timer = setTimeout(() => {
              timedOut = true;
              void (async () => {
                if (pid) await this.terminateRemoteProcess(pid).catch(() => undefined);
                try {
                  stream.close();
                } catch {
                  // ignore
                }
                finish();
              })();
            }, timeoutMs);

            stream.on("data", (chunk: Buffer) => {
              if (pidParsed) {
                out.push(chunk);
                return;
              }
              head = Buffer.concat([head, chunk]);
              const nl = head.indexOf(0x0a);
              if (nl >= 0) {
                const line = head.subarray(0, nl).toString("ascii").replace(/\r$/, "");
                const match = /^__SSH_MCP_EXEC_PID__(\d+)$/.exec(line);
                if (match) pid = Number(match[1]);
                pidParsed = true;
                out.push(head.subarray(nl + 1));
                head = Buffer.alloc(0);
              } else if (head.length > 256) {
                pidParsed = true;
                out.push(head);
                head = Buffer.alloc(0);
              }
            });
            stream.stderr.on("data", (chunk: Buffer) => err.push(chunk));
            stream.on("exit", (code: number | null, sig?: string) => {
              exitCode = code;
              signal = sig ?? undefined;
              exitSeen = true;
              maybeFinish();
            });
            stream.on("close", () => {
              closed = true;
              maybeFinish();
            });
            stream.on("error", (streamError: Error) => {
              clearTimeout(timer);
              clearTimeout(closeTimer);
              if (!settled) {
                settled = true;
                reject(streamError);
              }
            });
          });
        }),
    );
  }

  private async terminateRemoteProcess(pid: number): Promise<void> {
    const conn = await this.getConnection();
    const command = `kill -TERM -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null; sleep 0.2; kill -KILL -${pid} 2>/dev/null || kill -KILL ${pid} 2>/dev/null; true`;
    await new Promise<void>((resolve) => {
      conn.exec(command, (error, stream) => {
        if (error) {
          resolve();
          return;
        }
        stream.resume();
        stream.on("close", resolve);
        stream.on("error", resolve);
      });
    });
  }

  async startTask(command: string, opts: { cwd?: string } = {}): Promise<TaskSnapshot> {
    const inner = `${cwdPrefix(opts.cwd)}${command}`;
    const full = `echo __SSH_MCP_PID__$$; exec sh -c ${shellQuote(inner)}`;

    return this.withConnection(
      (conn) =>
        new Promise<TaskSnapshot>((resolve, reject) => {
          conn.exec(full, (error, stream) => {
            if (error) {
              reject(error);
              return;
            }
            const id = `t${++this.taskSeq}`;
            const task: Task = {
              id,
              command,
              cwd: opts.cwd,
              pidParsed: false,
              head: "",
              output: "",
              droppedChars: 0,
              status: "running",
              exitCode: null,
              startedAt: new Date().toISOString(),
              stream,
            };
            this.tasks.set(id, task);
            this.pruneTasks();

            const append = (text: string) => {
              if (!text) return;
              task.output += text;
              if (task.output.length > MAX_TASK_BUFFER) {
                const drop = task.output.length - MAX_TASK_BUFFER;
                task.output = task.output.slice(drop);
                task.droppedChars += drop;
              }
            };

            stream.on("data", (chunk: Buffer) => {
              const text = chunk.toString("utf8");
              if (task.pidParsed) {
                append(text);
                return;
              }
              task.head += text;
              const nl = task.head.indexOf("\n");
              if (nl < 0) {
                if (task.head.length > 256) {
                  task.pidParsed = true;
                  append(task.head);
                  task.head = "";
                }
                return;
              }
              const line = task.head.slice(0, nl).replace(/\r$/, "");
              const rest = task.head.slice(nl + 1);
              const match = /^__SSH_MCP_PID__(\d+)$/.exec(line);
              if (match) task.pid = Number(match[1]);
              task.pidParsed = true;
              append(rest);
              task.head = "";
            });
            stream.stderr.on("data", (chunk: Buffer) => append(chunk.toString("utf8")));
            const finalize = () => {
              if (task.endedAt) return;
              if (task.status === "running") {
                task.status = task.exitCode === 0 ? "exited" : "failed";
              }
              task.endedAt = new Date().toISOString();
            };
            let streamClosed = false;
            let exitSeen = false;

            stream.on("exit", (code: number | null, sig?: string) => {
              task.exitCode = code;
              task.signal = sig ?? undefined;
              exitSeen = true;
              if (streamClosed) finalize();
            });
            stream.on("close", () => {
              streamClosed = true;
              if (exitSeen) finalize();
              else setTimeout(finalize, 100);
            });
            stream.on("error", finalize);

            resolve(this.snapshot(task));
          });
        }),
    );
  }

  private pruneTasks(): void {
    if (this.tasks.size <= MAX_KEPT_TASKS) return;
    for (const [id, task] of this.tasks) {
      if (this.tasks.size <= MAX_KEPT_TASKS) break;
      if (task.status !== "running") this.tasks.delete(id);
    }
  }

  private snapshot(task: Task): TaskSnapshot {
    return {
      taskId: task.id,
      command: task.command,
      cwd: task.cwd ?? null,
      pid: task.pid ?? null,
      status: task.status,
      exitCode: task.exitCode,
      signal: task.signal ?? null,
      startedAt: task.startedAt,
      endedAt: task.endedAt ?? null,
      droppedChars: task.droppedChars,
      nextOffset: task.droppedChars + task.output.length,
    };
  }

  private findTask(taskId: string): Task {
    const task = this.tasks.get(taskId.trim());
    if (!task) throw new Error(`未知任务 "${taskId}"。进行中任务：${this.listTasks().map((t) => t.taskId).join(", ") || "无"}`);
    return task;
  }

  listTasks(): TaskSnapshot[] {
    return [...this.tasks.values()].map((task) => this.snapshot(task));
  }

  readTask(taskId: string, opts: { offset?: number; tailLines?: number } = {}): {
    task: TaskSnapshot;
    offset: number;
    output: string;
    dropped: boolean;
  } {
    const task = this.findTask(taskId);
    const requested = Math.max(0, Math.floor(opts.offset ?? 0));
    const start = Math.max(0, requested - task.droppedChars);
    const dropped = requested < task.droppedChars;
    let output = task.output.slice(start);
    if (opts.tailLines !== undefined && opts.tailLines > 0) {
      const trimmed = output.endsWith("\n") ? output.slice(0, -1) : output;
      const lines = trimmed.split("\n");
      if (lines.length > opts.tailLines) output = lines.slice(-opts.tailLines).join("\n");
    }
    const resolvedOffset = dropped ? task.droppedChars : requested;
    return { task: this.snapshot(task), offset: resolvedOffset, output, dropped };
  }

  async cancelTask(taskId: string): Promise<TaskSnapshot> {
    const task = this.findTask(taskId);
    if (task.status !== "running") return this.snapshot(task);

    if (task.pid) {
      await this.exec(
        `kill -TERM -${task.pid} 2>/dev/null || kill -TERM ${task.pid} 2>/dev/null; sleep 0.2; kill -KILL -${task.pid} 2>/dev/null || kill -KILL ${task.pid} 2>/dev/null; true`,
      );
    }
    task.status = "cancelled";
    task.endedAt = new Date().toISOString();
    try {
      task.stream?.signal("TERM");
    } catch {
      // ignore
    }
    try {
      task.stream?.close();
    } catch {
      // ignore
    }
    return this.snapshot(task);
  }

  async listDir(remotePath: string): Promise<
    { name: string; type: "dir" | "file" | "link" | "other"; size: number; mode: string; mtime: string }[]
  > {
    const sftp = await this.getSftp();
    const list = await new Promise<{ filename: string; attrs: { mode: number; size: number; mtime: number } }[]>(
      (resolve, reject) => {
        sftp.readdir(remotePath, (error, items) => (error ? reject(error) : resolve(items)));
      },
    );
    const mapped = list.map((item) => ({
      name: item.filename,
      type: fileKind(item.attrs.mode),
      size: item.attrs.size,
      mode: (item.attrs.mode & 0o777).toString(8).padStart(3, "0"),
      mtime: new Date(item.attrs.mtime * 1000).toISOString(),
    }));
    mapped.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : b.type === "dir" ? 1 : 0;
      return a.name.localeCompare(b.name);
    });
    return mapped;
  }

  async readFile(
    remotePath: string,
    opts: { offset?: number; limit?: number; maxBytes?: number } = {},
  ): Promise<{ totalLines: number; offset: number; lines: number; text: string; truncated: boolean }> {
    const sftp = await this.getSftp();
    const stats = await new Promise<{ size: number }>((resolve, reject) => {
      sftp.stat(remotePath, (error, value) => (error ? reject(error) : resolve(value)));
    });
    if (stats.size > MAX_READ_FILE_BYTES) {
      throw new Error(
        `文件过大（${(stats.size / 1024 / 1024).toFixed(1)} MB），请用 ssh_exec 执行 head/tail/sed 分段查看`,
      );
    }
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      sftp.readFile(remotePath, (error, data) => (error ? reject(error) : resolve(data as Buffer)));
    });
    const all = buffer.toString("utf8").split(/\r?\n/);
    const totalLines = all.length;
    const offset = Math.max(1, Math.floor(opts.offset ?? 1));
    const limit = Math.min(2000, Math.max(1, Math.floor(opts.limit ?? 200)));
    const maxBytes = opts.maxBytes ?? this.config.maxOutputBytes;
    const selected: string[] = [];
    let bytes = 0;
    let truncated = false;

    const start = offset - 1;
    for (let i = start; i < all.length && selected.length < limit; i++) {
      const lineBytes = Buffer.byteLength(all[i], "utf8") + (selected.length > 0 ? 1 : 0);
      if (bytes + lineBytes > maxBytes) {
        truncated = true;
        break;
      }
      selected.push(all[i]);
      bytes += lineBytes;
    }
    if (start + selected.length < totalLines) truncated = true;

    return { totalLines, offset, lines: selected.length, text: selected.join("\n"), truncated };
  }

  async writeFile(
    remotePath: string,
    data: Buffer | string,
    mode?: number,
    atomic = true,
  ): Promise<void> {
    const sftp = await this.getSftp();
    const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const writeDirect = (target: string) =>
      new Promise<void>((resolve, reject) => {
        const callback = (error?: Error | null) => (error ? reject(error) : resolve());
        if (mode !== undefined) sftp.writeFile(target, buffer, { mode }, callback);
        else sftp.writeFile(target, buffer, callback);
      });

    if (!atomic) {
      await writeDirect(remotePath);
      return;
    }

    let existing: any;
    try {
      existing = await new Promise<any>((resolve, reject) => {
        sftp.lstat(remotePath, (error, value) => (error ? reject(error) : resolve(value)));
      });
    } catch {
      existing = undefined;
    }
    if (existing && (existing.isSymbolicLink?.() || existing.isFile?.() === false)) {
      await writeDirect(remotePath);
      return;
    }

    const effectiveMode = mode ?? (typeof existing?.mode === "number" ? existing.mode & 0o777 : undefined);
    const tempPath = `${remotePath}.tmp-${randomUUID()}`;
    try {
      await new Promise<void>((resolve, reject) => {
        const callback = (error?: Error | null) => (error ? reject(error) : resolve());
        if (effectiveMode !== undefined) sftp.writeFile(tempPath, buffer, { mode: effectiveMode }, callback);
        else sftp.writeFile(tempPath, buffer, callback);
      });
      await new Promise<void>((resolve, reject) => {
        sftp.rename(tempPath, remotePath, (error) => (error ? reject(error) : resolve()));
      });
    } catch (error) {
      await new Promise<void>((resolve) => sftp.unlink(tempPath, () => resolve()));
      throw error;
    }
  }

  async editFile(
    remotePath: string,
    oldString: string,
    newString: string,
    replaceAll: boolean,
    atomic = true,
  ): Promise<{ replacements: number; size: number }> {
    if (!oldString) throw new Error("oldString 不能为空");
    const sftp = await this.getSftp();
    const stats = await new Promise<{ mode: number }>((resolve, reject) => {
      sftp.stat(remotePath, (error, value) => (error ? reject(error) : resolve(value)));
    });
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      sftp.readFile(remotePath, (error, data) => (error ? reject(error) : resolve(data as Buffer)));
    });
    const content = buffer.toString("utf8");
    let count = 0;
    let index = content.indexOf(oldString);
    while (index !== -1) {
      count++;
      index = content.indexOf(oldString, index + oldString.length);
    }
    if (count === 0) throw new Error(`未找到要替换的内容：${remotePath}`);
    if (count > 1 && !replaceAll) {
      throw new Error(`目标内容出现 ${count} 次，请提供更长上下文，或传 replaceAll=true`);
    }
    const next = replaceAll
      ? content.split(oldString).join(newString)
      : content.slice(0, content.indexOf(oldString)) +
        newString +
        content.slice(content.indexOf(oldString) + oldString.length);
    if (atomic) {
      const current = await new Promise<Buffer>((resolve, reject) => {
        sftp.readFile(remotePath, (error, data) => (error ? reject(error) : resolve(data as Buffer)));
      });
      if (!current.equals(buffer)) throw new Error(`文件在读取后已被修改，已拒绝覆盖：${remotePath}`);
    }
    await this.writeFile(remotePath, next, stats.mode & 0o777, atomic);
    return { replacements: replaceAll ? count : 1, size: Buffer.byteLength(next, "utf8") };
  }

  async upload(localPath: string, remotePath: string, atomic = true): Promise<void> {
    const sftp = await this.getSftp();
    let existing: any;
    try {
      existing = await new Promise<any>((resolve, reject) => {
        sftp.lstat(remotePath, (error, value) => (error ? reject(error) : resolve(value)));
      });
    } catch {
      existing = undefined;
    }
    if (!atomic || (existing && (existing.isSymbolicLink?.() || existing.isFile?.() === false))) {
      await new Promise<void>((resolve, reject) => {
        sftp.fastPut(localPath, remotePath, (error) => (error ? reject(error) : resolve()));
      });
      return;
    }
    const tempPath = `${remotePath}.tmp-${randomUUID()}`;
    try {
      await new Promise<void>((resolve, reject) => {
        const options = typeof existing?.mode === "number" ? { mode: existing.mode & 0o777 } : {};
        sftp.fastPut(localPath, tempPath, options, (error) => (error ? reject(error) : resolve()));
      });
      await new Promise<void>((resolve, reject) => {
        sftp.rename(tempPath, remotePath, (error) => (error ? reject(error) : resolve()));
      });
    } catch (error) {
      await new Promise<void>((resolve) => sftp.unlink(tempPath, () => resolve()));
      throw error;
    }
  }

  async download(remotePath: string, localPath: string, atomic = true): Promise<void> {
    const sftp = await this.getSftp();
    let useAtomic = atomic;
    let existingMode: number | undefined;
    try {
      const existing = await lstatLocal(localPath);
      existingMode = existing.mode & 0o777;
      if (existing.isSymbolicLink() || !existing.isFile()) useAtomic = false;
    } catch {
      // 目标不存在时直接使用原子创建。
    }
    const tempPath = useAtomic ? `${localPath}.tmp-${randomUUID()}` : localPath;
    try {
      await new Promise<void>((resolve, reject) => {
        sftp.fastGet(remotePath, tempPath, (error) => (error ? reject(error) : resolve()));
      });
      if (useAtomic) {
        if (existingMode !== undefined) await chmod(tempPath, existingMode).catch(() => undefined);
        await renameLocal(tempPath, localPath);
      }
    } catch (error) {
      if (useAtomic) await unlinkLocal(tempPath).catch(() => undefined);
      throw error;
    }
  }
}
