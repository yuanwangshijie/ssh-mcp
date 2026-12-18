import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import type { Registry } from "../registry.js";
import { errorMessage, json, text } from "../util.js";

export function registerReadTools(server: McpServer, registry: Registry, cfg: Config): void {
  server.registerTool(
    "ssh_list_servers",
    {
      title: "列出 SSH 服务器",
      description:
        "列出已配置的 SSH 服务器及其 host、端口、用户名、认证方式、默认目录。其他工具的 server 参数取这里的名称；多服务器时先调用本工具确认。",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      json({
        usage: "server 传服务器名；单服务器可省略，多服务器必填（除非配置了 SSH_DEFAULT_SERVER）",
        allowWrite: cfg.allowWrite,
        servers: registry.list(),
      }),
  );

  server.registerTool(
    "ssh_probe",
    {
      title: "探测 SSH 服务器",
      description: "实时探测连通性：建立 SSH 连接并返回 hostname、当前用户与 uname 信息。",
      inputSchema: {
        server: z.string().optional().describe("服务器名；单服务器可省略"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ server: name }) => {
      try {
        const target = registry.resolve(name);
        const result = await target.client.exec("echo hostname=$(hostname); echo user=$(id -un); uname -a");
        return json({
          server: target.server,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim(),
        });
      } catch (error) {
        return json({ error: errorMessage(error) });
      }
    },
  );

  server.registerTool(
    "ssh_list_dir",
    {
      title: "列出远端目录",
      description: "列出远端目录内容（名称、类型、大小、权限、修改时间），目录优先排序，最多返回 500 项。",
      inputSchema: {
        path: z.string().optional().describe("远端目录路径；省略时用服务器默认目录，没有则为当前用户 HOME"),
        server: z.string().optional().describe("服务器名；单服务器可省略"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, server: name }) => {
      try {
        const target = registry.resolve(name);
        const dir = path?.trim() || target.entry.cwd || ".";
        const items = await target.client.listDir(dir);
        const limit = 500;
        return json({
          server: target.server,
          path: dir,
          total: items.length,
          truncated: items.length > limit,
          items: items.slice(0, limit),
        });
      } catch (error) {
        return text(`列出目录失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "ssh_read_file",
    {
      title: "读取远端文件",
      description:
        "读取远端文本文件，按行分段返回（默认从第 1 行起最多 200 行），超出输出上限会截断。" +
        "文件大于 5MB 时请改用 ssh_exec 执行 head/tail/sed。",
      inputSchema: {
        path: z.string().describe("远端文件路径"),
        offset: z.number().int().min(1).optional().describe("起始行号（从 1 开始），默认 1"),
        limit: z.number().int().min(1).max(2000).optional().describe("最多返回行数，默认 200"),
        server: z.string().optional().describe("服务器名；单服务器可省略"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, offset, limit, server: name }) => {
      try {
        const target = registry.resolve(name);
        const result = await target.client.readFile(path, { offset, limit });
        return json({ server: target.server, path, ...result });
      } catch (error) {
        return text(`读取文件失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "ssh_task_list",
    {
      title: "列出后台任务",
      description: "列出通过 ssh_exec_start 启动的后台任务及状态（running / exited / failed / cancelled）。",
      inputSchema: {
        server: z.string().optional().describe("服务器名；单服务器可省略"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ server: name }) => {
      try {
        const target = registry.resolve(name);
        return json({ server: target.server, tasks: target.client.listTasks() });
      } catch (error) {
        return text(`列出任务失败：${errorMessage(error)}`);
      }
    },
  );
}
