import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import type { Registry } from "../registry.js";
import { errorMessage, guardWrite, json, text } from "../util.js";

const serverParam = z
  .string()
  .optional()
  .describe("SSH 服务器名（SSH_<名称>_* 中的小写名称）；单服务器可省略，多服务器必填");

function isTrue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return String(value).trim().toLowerCase() === "true";
}

function expandLocal(localPath: string): string {
  if (localPath === "~") return process.env.HOME ?? process.env.USERPROFILE ?? localPath;
  if (localPath.startsWith("~/")) {
    return path.join(process.env.HOME ?? process.env.USERPROFILE ?? "~", localPath.slice(2));
  }
  return localPath;
}

export function registerWriteTools(server: McpServer, registry: Registry, cfg: Config): void {
  server.registerTool(
    "ssh_write_file",
    {
      title: "写入远端文件",
      description:
        "覆盖写入远端文件（不存在则创建，不自动创建父目录）。写操作，必须显式传 confirm=true；" +
        "执行前请先用 ssh_read_file 确认原内容并向用户说明变更。",
      inputSchema: {
        path: z.string().describe("远端文件路径"),
        content: z.string().describe("文件内容"),
        encoding: z.enum(["utf8", "base64"]).optional().describe("content 编码，默认 utf8"),
        mode: z.number().int().min(0).max(0o777).optional().describe("文件权限（八进制整数，如 0o644=420）；省略保持 SSH 默认"),
        server: serverParam,
        confirm: z.boolean().describe("确认为真实变更，必须为 true"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ path: remotePath, content, encoding, mode, server: name, confirm }) => {
      try {
        guardWrite(cfg, "ssh_write_file");
        if (!isTrue(confirm)) {
          return text("已拒绝执行：confirm 必须为 true。请先向用户确认目标服务器、路径与内容。");
        }
        const target = registry.resolve(name);
        const data = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
        await target.client.writeFile(remotePath, data, mode);
        return json({ server: target.server, path: remotePath, bytes: data.length, written: true });
      } catch (error) {
        return text(`写入失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "ssh_edit_file",
    {
      title: "编辑远端文件",
      description:
        "在远端文件中把 oldString 替换为 newString（保留文件权限）。写操作，必须显式传 confirm=true；" +
        "oldString 出现多次且未传 replaceAll=true 时会拒绝执行，避免误改。",
      inputSchema: {
        path: z.string().describe("远端文件路径"),
        oldString: z.string().describe("要被替换的原文（需精确匹配）"),
        newString: z.string().describe("替换成的新内容"),
        replaceAll: z.boolean().optional().describe("为 true 时替换全部出现位置，默认 false"),
        server: serverParam,
        confirm: z.boolean().describe("确认为真实变更，必须为 true"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ path: remotePath, oldString, newString, replaceAll, server: name, confirm }) => {
      try {
        guardWrite(cfg, "ssh_edit_file");
        if (!isTrue(confirm)) {
          return text("已拒绝执行：confirm 必须为 true。请先向用户确认目标文件与替换内容。");
        }
        const target = registry.resolve(name);
        const result = await target.client.editFile(remotePath, oldString, newString, replaceAll === true);
        return json({ server: target.server, path: remotePath, ...result, edited: true });
      } catch (error) {
        return text(`编辑失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "ssh_upload",
    {
      title: "上传本地文件到远端",
      description: "通过 SFTP 把本地文件上传到远端路径（覆盖目标）。写操作，必须显式传 confirm=true。",
      inputSchema: {
        localPath: z.string().describe("本地文件路径（支持 ~/ 开头）"),
        remotePath: z.string().describe("远端目标文件路径"),
        server: serverParam,
        confirm: z.boolean().describe("确认为真实变更，必须为 true"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ localPath, remotePath, server: name, confirm }) => {
      try {
        guardWrite(cfg, "ssh_upload");
        if (!isTrue(confirm)) {
          return text("已拒绝执行：confirm 必须为 true。请先向用户确认上传的文件与目标路径。");
        }
        const target = registry.resolve(name);
        const local = expandLocal(localPath);
        await target.client.upload(local, remotePath);
        return json({ server: target.server, localPath: local, remotePath, uploaded: true });
      } catch (error) {
        return text(`上传失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "ssh_download",
    {
      title: "下载远端文件到本地",
      description:
        "通过 SFTP 把远端文件下载到本地路径（会覆盖本地同名文件，自动创建本地父目录）。写操作，必须显式传 confirm=true。",
      inputSchema: {
        remotePath: z.string().describe("远端源文件路径"),
        localPath: z.string().describe("本地目标文件路径（支持 ~/ 开头）"),
        server: serverParam,
        confirm: z.boolean().describe("确认为真实变更，必须为 true"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ remotePath, localPath, server: name, confirm }) => {
      try {
        guardWrite(cfg, "ssh_download");
        if (!isTrue(confirm)) {
          return text("已拒绝执行：confirm 必须为 true。请先向用户确认下载来源与本地保存路径。");
        }
        const target = registry.resolve(name);
        const local = path.resolve(expandLocal(localPath));
        await mkdir(path.dirname(local), { recursive: true });
        await target.client.download(remotePath, local);
        return json({ server: target.server, remotePath, localPath: local, downloaded: true });
      } catch (error) {
        return text(`下载失败：${errorMessage(error)}`);
      }
    },
  );

  server.registerTool(
    "ssh_task_cancel",
    {
      title: "终止后台任务",
      description:
        "终止 ssh_exec_start 启动的后台任务（先 SIGTERM 进程组，再 SIGKILL）。写操作，必须显式传 confirm=true。",
      inputSchema: {
        taskId: z.string().describe("要终止的 taskId"),
        server: serverParam,
        confirm: z.boolean().describe("确认为真实变更，必须为 true"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ taskId, server: name, confirm }) => {
      try {
        guardWrite(cfg, "ssh_task_cancel");
        if (!isTrue(confirm)) {
          return text("已拒绝执行：confirm 必须为 true。请先向用户确认要终止的任务。");
        }
        const target = registry.resolve(name);
        const snapshot = await target.client.cancelTask(taskId);
        return json({ server: target.server, ...snapshot });
      } catch (error) {
        return text(`终止失败：${errorMessage(error)}`);
      }
    },
  );
}
