import process from "node:process";

export type ServerEntry = {
  name: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  cwd?: string;
  timeoutMs: number;
  hostFingerprint?: string;
};

export type Config = {
  servers: ServerEntry[];
  allowWrite: boolean;
  maxOutputBytes: number;
  defaultServer?: string;
};

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_PORT = 22;

// 环境变量名大小写不敏感，兼容 Linux 上写小写的情况
function env(key: string): string | undefined {
  const direct = process.env[key] ?? process.env[key.toUpperCase()];
  if (direct !== undefined && direct.trim() !== "") return direct.trim();

  const target = key.toUpperCase();
  for (const [name, value] of Object.entries(process.env)) {
    if (name.toUpperCase() !== target || value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}

function num(key: string, fallback: number): number {
  const value = env(key);
  const parsed = value === undefined ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(key: string, fallback = false): boolean {
  const value = env(key)?.toLowerCase();
  if (value === undefined) return fallback;
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

// SSH_<名称>_HOST / _PORT / _USERNAME / _PASSWORD / _PRIVATE_KEY / _PASSPHRASE / _CWD / _TIMEOUT_MS / _HOST_FINGERPRINT
const KEY_SUFFIXES = [
  "_HOST",
  "_PORT",
  "_USERNAME",
  "_PASSWORD",
  "_PRIVATE_KEY",
  "_PASSPHRASE",
  "_CWD",
  "_TIMEOUT_MS",
  "_HOST_FINGERPRINT",
];
const ENV_PREFIX = "SSH_";

function toName(raw: string): string {
  return /^\d+$/.test(raw) ? `ssh${raw}` : raw.toLowerCase();
}

function buildEntry(name: string, get: (suffix: string) => string | undefined): ServerEntry {
  const host = get("HOST");
  if (!host) throw new Error(`SSH 服务器 "${name}" 缺少 HOST`);

  const port = Number(get("PORT") ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`SSH 服务器 "${name}" 的 PORT 无效：${get("PORT")}`);
  }

  const password = get("PASSWORD");
  const privateKey = get("PRIVATE_KEY");
  if (!password && !privateKey) {
    throw new Error(`SSH 服务器 "${name}" 需要配置 PASSWORD 或 PRIVATE_KEY`);
  }

  const timeout = Number(get("TIMEOUT_MS") ?? DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;

  return {
    name,
    host,
    port,
    username: get("USERNAME") ?? "root",
    password,
    privateKey,
    passphrase: get("PASSPHRASE"),
    cwd: get("CWD"),
    timeoutMs,
    hostFingerprint: get("HOST_FINGERPRINT"),
  };
}

function namedFromEnv(): ServerEntry[] {
  const rawNames = new Set<string>();
  for (const key of Object.keys(process.env)) {
    const upperKey = key.toUpperCase();
    if (!upperKey.startsWith(ENV_PREFIX)) continue;
    const rest = upperKey.slice(ENV_PREFIX.length);
    const suffix = KEY_SUFFIXES.find((item) => rest.endsWith(item));
    if (!suffix) continue;
    const raw = rest.slice(0, -suffix.length);
    if (raw) rawNames.add(raw);
  }

  return [...rawNames].sort().map((raw) =>
    buildEntry(toName(raw), (suffix) => env(`${ENV_PREFIX}${raw}_${suffix}`)),
  );
}

function singleFromEnv(): ServerEntry | undefined {
  if (!env("SSH_HOST")) return undefined;
  return buildEntry(env("SSH_NAME") ?? "default", (suffix) => env(`SSH_${suffix}`));
}

function assertValid(entries: ServerEntry[]): void {
  const names = new Set<string>();
  for (const entry of entries) {
    if (names.has(entry.name)) throw new Error(`SSH 服务器名重复：${entry.name}`);
    names.add(entry.name);
  }
}

export function loadConfig(): Config {
  let servers = namedFromEnv();
  if (servers.length === 0) {
    const single = singleFromEnv();
    if (single) servers = [single];
  }
  if (servers.length === 0) {
    throw new Error(
      "未配置任何 SSH 服务器，请设置 SSH_<名称>_HOST、SSH_<名称>_USERNAME、SSH_<名称>_PASSWORD（或 _PRIVATE_KEY）",
    );
  }
  assertValid(servers);

  const defaultServer = env("SSH_DEFAULT_SERVER")?.toLowerCase();
  if (defaultServer && !servers.some((item) => item.name === defaultServer)) {
    throw new Error(
      `SSH_DEFAULT_SERVER="${defaultServer}" 不存在。已配置：${servers.map((item) => item.name).join(", ")}`,
    );
  }

  return {
    servers,
    allowWrite: bool("SSH_ALLOW_WRITE"),
    maxOutputBytes: Math.max(1024, num("SSH_MAX_OUTPUT_BYTES", 65536)),
    defaultServer,
  };
}

export function serverLabel(entry: ServerEntry): string {
  return `${entry.username}@${entry.host}:${entry.port}`;
}
