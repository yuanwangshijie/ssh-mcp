import assert from "node:assert/strict";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "../dist/tools/index.js";

test("all tool schemas register with the current MCP SDK", () => {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  assert.doesNotThrow(() =>
    registerTools(server, {}, {
      servers: [],
      allowWrite: true,
      maxOutputBytes: 10000,
    }),
  );
});
