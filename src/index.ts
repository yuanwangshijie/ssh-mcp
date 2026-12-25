#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { runDoctor } from "./doctor.js";
import { Registry } from "./registry.js";
import { registerTools } from "./tools/index.js";

const INSTRUCTIONS = [
  "本服务通过 SSH（ssh2）访问多台远端服务器。",
  "server 参数传服务器名；单服务器可省略，多服务器必填，不确定时先调用 ssh_list_servers。",
  "只读排查：ssh_probe → ssh_list_dir → ssh_read_file / ssh_task_output。",
  "长耗时命令用 ssh_exec_start，再用 ssh_task_output 按 nextOffset 增量读取，ssh_task_list 查看状态。",
  "权限只有两级：只读（默认，SSH_ALLOW_WRITE=false，只注册探测、列目录、读文件、后台任务查看工具）与可写（SSH_ALLOW_WRITE=true，管理员级别，注册全部工具并自动允许所有操作）。",
].join("\n");

function log(...args: unknown[]): void {
  console.error("[ssh-mcp]", ...args);
}

async function main(): Promise<void> {
  if (process.argv[2] === "doctor") {
    await runDoctor();
    return;
  }

  const cfg = loadConfig();
  const registry = new Registry(cfg);

  const server = new McpServer({ name: "ssh", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  registerTools(server, registry, cfg);

  let closed = false;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    registry.closeAll();
  };
  process.on("SIGINT", () => {
    shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    shutdown();
    process.exit(0);
  });
  process.on("exit", shutdown);

  await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 16 * 1024 * 1024 }));
  log(
    `ready -> ${cfg.servers.map((item) => `${item.name}:${item.username}@${item.host}:${item.port}`).join(", ")} write=${cfg.allowWrite ? "on" : "off"}`,
  );
}

main().catch((error: unknown) => {
  log("启动失败：", error instanceof Error ? error.message : error);
  process.exit(1);
});
