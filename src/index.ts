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
  "只读排查：ssh_probe → ssh_list_dir → ssh_read_file / ssh_exec。",
  "长耗时命令用 ssh_exec_start，再用 ssh_task_output 按 nextOffset 增量读取，ssh_task_list 查看状态。",
  "只读模式（SSH_ALLOW_WRITE=false）下 ssh_exec / ssh_exec_start 可执行任意命令（包括变更），调用前必须获得用户明确同意并传 confirm=true；文件写类工具在此模式不注册。",
  "写模式（SSH_ALLOW_WRITE=true）下命令执行免 confirm，文件写类工具仍需用户明确同意后传 confirm=true。",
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

  await server.connect(new StdioServerTransport());
  log(
    `ready -> ${cfg.servers.map((item) => `${item.name}:${item.username}@${item.host}:${item.port}`).join(", ")} write=${cfg.allowWrite ? "on" : "off"}`,
  );
}

main().catch((error: unknown) => {
  log("启动失败：", error instanceof Error ? error.message : error);
  process.exit(1);
});
