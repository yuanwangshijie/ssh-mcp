import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import type { Registry } from "../registry.js";
import { errorMessage, formatExecResult, json, text } from "../util.js";

const serverParam = z
  .string()
  .optional()
  .describe("SSH 服务器名（SSH_<名称>_* 中的小写名称）；单服务器可省略，多服务器必填");

const readonlyMessage =
  "已拒绝执行：当前为只读模式（SSH_ALLOW_WRITE=false），不允许执行远端命令；" +
  "如需执行命令请设置 SSH_ALLOW_WRITE=true 后重启服务";

export function registerExecTools(server: McpServer, registry: Registry, cfg: Config): void {
  if (cfg.allowWrite) {
    server.registerTool(
      "ssh_exec",
      {
        title: "执行远端命令",
        description:
          "在远端服务器执行 shell 命令（非交互），返回 exitCode、stdout、stderr。" +
          "写操作：仅在 SSH_ALLOW_WRITE=true 时可用，可写模式自动允许；执行前请确认命令影响。超时或输出过大时会截断并标注。",
        inputSchema: {
          command: z.string().describe("要执行的 shell 命令"),
          cwd: z.string().optional().describe("执行前切换到的远端目录；省略用服务器默认目录"),
          timeoutMs: z
            .number()
            .int()
            .min(1000)
            .max(600000)
            .optional()
            .describe("超时毫秒数，默认用服务器配置（通常 15000）"),
          server: serverParam,
        },
        annotations: { destructiveHint: true, openWorldHint: true },
      },
      async ({ command, cwd, timeoutMs, server: name }) => {
        try {
          if (!cfg.allowWrite) {
            return text(readonlyMessage);
          }
          const target = registry.resolve(name);
          const result = await target.client.exec(command, { cwd, timeoutMs });
          return json({ server: target.server, ...formatExecResult(result) });
        } catch (error) {
          return text(`执行失败：${errorMessage(error)}`);
        }
      },
    );

    server.registerTool(
      "ssh_exec_start",
      {
        title: "后台启动命令",
        description:
          "在远端后台启动长耗时命令（如 tail -f、构建、部署脚本），立即返回 taskId，不阻塞。" +
          "用 ssh_task_output 增量读取输出、ssh_task_list 查看状态、ssh_task_cancel 终止。" +
          "写操作：仅在 SSH_ALLOW_WRITE=true 时可用，可写模式自动允许。",
        inputSchema: {
          command: z.string().describe("要执行的 shell 命令"),
          cwd: z.string().optional().describe("执行前切换到的远端目录；省略用服务器默认目录"),
          server: serverParam,
        },
        annotations: { destructiveHint: true, openWorldHint: true },
      },
      async ({ command, cwd, server: name }) => {
        try {
          if (!cfg.allowWrite) {
            return text(readonlyMessage);
          }
          const target = registry.resolve(name);
          const snapshot = await target.client.startTask(command, { cwd });
          return json({
            server: target.server,
            ...snapshot,
            usage: "用 ssh_task_output 并传 offset=nextOffset 增量读取输出",
          });
        } catch (error) {
          return text(`启动失败：${errorMessage(error)}`);
        }
      },
    );
  }

  server.registerTool(
    "ssh_task_output",
    {
      title: "读取后台任务输出",
      description:
        "读取 ssh_exec_start 启动任务的输出。默认从头返回当前缓冲区（上限 512KB，超出会丢弃最早部分并提示 droppedChars）；" +
        "建议用上次返回的 nextOffset 作为 offset 增量读取，或用 tailLines 只看末尾若干行。",
      inputSchema: {
        taskId: z.string().describe("ssh_exec_start 返回的 taskId"),
        offset: z.number().int().min(0).optional().describe("从该字符偏移开始读取；省略从缓冲区开头"),
        tailLines: z.number().int().min(1).max(5000).optional().describe("只返回末尾 N 行"),
        server: serverParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ taskId, offset, tailLines, server: name }) => {
      try {
        const target = registry.resolve(name);
        const result = target.client.readTask(taskId, { offset, tailLines });
        return json({
          server: target.server,
          taskId: result.task.taskId,
          status: result.task.status,
          exitCode: result.task.exitCode,
          signal: result.task.signal,
          startedAt: result.task.startedAt,
          endedAt: result.task.endedAt,
          offset: result.offset,
          nextOffset: result.task.nextOffset,
          droppedChars: result.task.droppedChars,
          dropped: result.dropped,
          output: result.output,
        });
      } catch (error) {
        return text(`读取输出失败：${errorMessage(error)}`);
      }
    },
  );
}
