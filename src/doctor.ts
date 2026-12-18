import net from "node:net";
import { loadConfig, serverLabel } from "./config.js";
import { Registry } from "./registry.js";
import { errorMessage } from "./util.js";

function line(label: string, value: string): void {
  console.log(`  ${label.padEnd(8, " ")} ${value}`);
}

function tcpCheck(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`TCP 连接超时（${timeoutMs}ms）`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.end();
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export async function runDoctor(): Promise<void> {
  console.log("== SSH MCP 自检 ==\n");

  let registry: Registry;
  let cfg;
  try {
    cfg = loadConfig();
  } catch (error) {
    console.log(`✗ 配置错误：${errorMessage(error)}`);
    process.exitCode = 1;
    return;
  }
  registry = new Registry(cfg);

  const list = registry.list();
  line("SSH 服务器", `${list.length} 个（${list.length === 1 ? "单服务器自动使用" : "多服务器需传 server"}）`);
  line("写操作", cfg.allowWrite ? "开启" : "关闭");
  line("输出上限", `${cfg.maxOutputBytes} bytes`);
  console.log("");

  let allOk = true;
  try {
    for (const item of list) {
      console.log(`[${item.name}] ${item.username}@${item.host}:${item.port} (${item.auth})`);
      const target = registry.resolve(item.name);
      line("默认", `cwd=${item.cwd ?? "~"} timeout=${item.timeoutMs}ms`);

      try {
        await tcpCheck(item.host, item.port, item.timeoutMs);
        line("TCP", "✓ 端口可连接");
      } catch (error) {
        allOk = false;
        line("TCP", `✗ ${errorMessage(error)}`);
        console.log("");
        continue;
      }

      try {
        const result = await target.client.exec("uname -a");
        if (result.exitCode !== 0) {
          allOk = false;
          line("认证", `✗ 命令退出码 ${result.exitCode}：${result.stderr.trim() || result.stdout.trim()}`);
        } else {
          line("认证", `✓ ${serverLabel(target.entry)}`);
          line("系统", `✓ ${result.stdout.trim()}`);
        }
      } catch (error) {
        allOk = false;
        line("认证", `✗ ${errorMessage(error)}`);
      }

      console.log("");
    }
  } finally {
    registry.closeAll();
  }

  if (allOk) {
    console.log("自检通过，可以接入 MCP 客户端。");
  } else {
    console.log("自检未完全通过，请按上面的 ✗ 项排查。");
    process.exitCode = 1;
  }
}
