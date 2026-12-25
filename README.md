# ssh-mcp

[Model Context Protocol](https://modelcontextprotocol.io) 服务器，把 **SSH / SFTP** 接给 AI 客户端（Claude Code、Cursor、CodeBuddy、VS Code 等）。

一个进程可同时接入**多台 SSH 服务器**，执行命令、管理后台任务、读写与传输远端文件。

## 特性

- **多服务器** —— `SSH_<名称>_*` 一组环境变量配一台服务器，工具用 `server` 参数路由
- **纯环境变量配置** —— 无需配置文件，支持密码与私钥认证
- **连接复用** —— 每台服务器懒建一条连接，保活、断线自动重连一次
- **后台任务** —— 长耗时命令后台启动，按 offset 增量读取输出，可取消
- **为 AI 设计** —— 输出按字节上限截断（避免挤爆上下文），读文件按行分段返回
- **两级权限** —— 只读模式（默认）只注册只读工具；`SSH_ALLOW_WRITE=true` 进入可写（管理员）模式，注册全部工具并自动允许所有操作
- **零外部依赖** —— 底层用纯 JS 的 `ssh2`，不依赖本机 OpenSSH

## 环境要求

- Node.js >= 18.17

## 安装

```bash
npx -y @yuanwangshijie/ssh-mcp        # 免安装
npm i -g @yuanwangshijie/ssh-mcp      # 或全局安装
```

从源码运行（在仓库目录内）：

```bash
npm install               # 自动 build
node dist/index.js doctor
```

## 快速开始

**第一步**，在 MCP 客户端配置里填入服务器信息（密码认证示例）：

```json
{
  "mcpServers": {
    "ssh": {
      "command": "npx",
      "args": ["-y", "@yuanwangshijie/ssh-mcp"],
      "env": {
        "SSH_PROD_HOST": "10.0.0.10",
        "SSH_PROD_PORT": "22",
        "SSH_PROD_USERNAME": "root",
        "SSH_PROD_PASSWORD": "your-password",
        "SSH_PROD_CWD": "/opt/app",
        "SSH_TEST_HOST": "10.0.0.11",
        "SSH_TEST_USERNAME": "deploy",
        "SSH_TEST_PRIVATE_KEY": "~/.ssh/id_ed25519",
        "SSH_ALLOW_WRITE": "false"
      }
    }
  }
}
```

**第二步**，先跑自检确认链路通畅：

```bash
SSH_PROD_HOST=10.0.0.10 \
SSH_PROD_USERNAME=root \
SSH_PROD_PASSWORD=your-password \
npx -y @yuanwangshijie/ssh-mcp doctor
```

依次验证：TCP 端口 → 认证 → `uname -a`。

**第三步**，在对话里让 AI 调用 `ssh_list_servers`，能返回结果就接通了。

## 配置

全部走环境变量，一个服务器一组，中间那段就是服务器名（小写即 `server` 参数）：

| 变量 | 必填 | 说明 |
|---|---|---|
| `SSH_<名称>_HOST` | 是 | 主机地址 |
| `SSH_<名称>_PORT` | 否 | 端口，默认 `22` |
| `SSH_<名称>_USERNAME` | 否 | 用户名，默认 `root` |
| `SSH_<名称>_PASSWORD` | 二选一 | 密码认证 |
| `SSH_<名称>_PRIVATE_KEY` | 二选一 | 私钥文件路径（支持 `~/`）或直接放 PEM 内容（支持 `\n` 转义） |
| `SSH_<名称>_PASSPHRASE` | 否 | 私钥口令 |
| `SSH_<名称>_CWD` | 否 | 默认工作目录，省略为 HOME |
| `SSH_<名称>_TIMEOUT_MS` | 否 | 连接与命令默认超时，默认 `15000` |
| `SSH_<名称>_HOST_FINGERPRINT` | 否 | 显式主机指纹（`SHA256:...` base64 或 hex）；省略时使用 `~/.ssh/known_hosts` 校验，未知主机拒绝连接 |

只有一个实例时也可以用不带名称的单组变量：`SSH_HOST`、`SSH_PORT`、`SSH_USERNAME`、`SSH_PASSWORD`、`SSH_PRIVATE_KEY`、`SSH_PASSPHRASE`、`SSH_CWD`、`SSH_TIMEOUT_MS`、`SSH_HOST_FINGERPRINT`、`SSH_NAME`（可选，默认 `default`）。

全局变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `SSH_ALLOW_WRITE` | `false` | 开启后才注册写类工具（`ssh_write_file`、`ssh_edit_file`、`ssh_upload`、`ssh_download`、`ssh_task_cancel`） |
| `SSH_MAX_OUTPUT_BYTES` | `65536` | 单次命令 / 读文件的输出字节上限，超出截断 |
| `SSH_DEFAULT_SERVER` | 无 | 多服务器时未传 `server` 的兜底服务器名 |

路由规则：`server` 参数取 `SSH_<名称>_*` 中的小写名称（大小写不敏感）；单服务器可省略；多服务器省略则报错并列出可选名称。

## 工具列表

### 只读工具（默认模式 `SSH_ALLOW_WRITE=false` 也注册）

| 工具 | 参数 | 说明 |
|---|---|---|
| `ssh_list_servers` | 无 | 列出已配置服务器（host、端口、用户、认证方式、默认目录） |
| `ssh_probe` | `server?` | 实时探测：hostname、当前用户、`uname -a` |
| `ssh_list_dir` | `path?`, `server?` | 列出远端目录（类型、大小、权限、修改时间），最多 500 项 |
| `ssh_read_file` | `path`, `offset?`, `limit?`, `server?` | 按行分段读取（默认第 1 行起 200 行）；文件 > 5MB 时请开启写模式后用 `ssh_exec` 配合 head/tail/sed |
| `ssh_task_list` | `server?` | 列出后台任务及状态 |
| `ssh_task_output` | `taskId`, `offset?`, `tailLines?`, `server?` | 读取后台任务输出；建议传上次的 `nextOffset` 作为 `offset` 增量读取 |

### 写操作（需 `SSH_ALLOW_WRITE=true`，可写模式自动允许）

| 工具 | 参数 | 说明 |
|---|---|---|
| `ssh_exec` | `command`, `cwd?`, `timeoutMs?`, `server?` | 执行命令，返回 exitCode/stdout/stderr；超时会终止远端进程组，输出超限会标注 |
| `ssh_exec_start` | `command`, `cwd?`, `server?` | 后台启动长耗时命令，返回 `taskId` 与 `nextOffset` |
| `ssh_write_file` | `path`, `content`, `encoding?`, `mode?`, `atomic?`, `server?` | 覆盖写入远端文件；普通文件默认原子替换，可用 `atomic=false` 直接写入 |
| `ssh_edit_file` | `path`, `oldString`, `newString`, `replaceAll?`, `atomic?`, `server?` | 按串替换并保留权限；写入前检测并发修改，支持 `atomic=false` |
| `ssh_upload` | `localPath`, `remotePath`, `atomic?`, `server?` | SFTP 上传并默认原子替换目标文件 |
| `ssh_download` | `remotePath`, `localPath`, `atomic?`, `server?` | SFTP 下载并默认原子替换本地文件 |
| `ssh_task_cancel` | `taskId`, `server?` | 终止后台任务（先 SIGTERM 进程组，再 SIGKILL） |

## 安全提示

- 只读模式（默认，`SSH_ALLOW_WRITE=false`）：不注册任何写工具（`ssh_exec`、`ssh_exec_start`、`ssh_write_file`、`ssh_edit_file`、`ssh_upload`、`ssh_download`、`ssh_task_cancel` 均不可用），仅保留只读查看类工具。
- 写模式（`SSH_ALLOW_WRITE=true`）：管理员级别，注册全部工具并自动允许所有操作（含命令执行与文件写入），无需传 confirm。
- 默认使用 `~/.ssh/known_hosts` 校验主机；生产环境也可以显式配置 `SSH_<名称>_HOST_FINGERPRINT`。
- `ssh_task_output` 每个任务保留最近 512KB 输出，超出会丢弃最早部分并在 `droppedChars` 中体现。
