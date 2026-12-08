import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  ListResourcesResultSchema,
  ListToolsResultSchema,
  ReadResourceResultSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { startHttpServer, type SkillIndex } from "../src/server.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

describe("mcpfs compatibility — Streamable HTTP JSON-RPC catalog handshake", () => {
  let closeServer: () => Promise<void>;
  let mcpUrl: string;
  let client: Client;
  let transport: StreamableHTTPClientTransport;

  before(async () => {
    const started = await startHttpServer({ port: 0, host: "127.0.0.1", quiet: true });
    closeServer = started.close;
    mcpUrl = `http://127.0.0.1:${started.port}/mcp`;

    transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
    client = new Client(
      { name: "mcpfs-compat-test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
  });

  after(async () => {
    await transport?.close();
    await closeServer?.();
  });

  it("completes initialize handshake with resources and tools capabilities", () => {
    const serverInfo = client.getServerVersion();
    assert.equal(serverInfo?.name, "skills-demo-server");
    assert.equal(serverInfo?.version, "1.0.0");

    const caps = client.getServerCapabilities();
    assert.ok(caps?.resources, "server must advertise resources capability");
    assert.ok(caps?.tools, "server must advertise tools capability");
  });

  it("exposes deterministic, collision-free skill:// resources with text/markdown MIME types", async () => {
    const res = await client.request(
      { method: "resources/list" },
      ListResourcesResultSchema,
    );

    const uris = res.resources.map((r) => r.uri);
    const names = res.resources.map((r) => r.name);

    // Zero URI or name collisions
    assert.equal(new Set(uris).size, uris.length, "resource URIs must be unique");
    assert.equal(new Set(names).size, names.length, "resource names must be unique");

    // Discovery index present
    const indexResource = res.resources.find((r) => r.uri === "skill://index.json");
    assert.ok(indexResource, "skill://index.json must be listed");
    assert.equal(indexResource.mimeType, "application/json");
    assert.ok((indexResource.size ?? 0) > 0, "index resource should include byte size");

    // Skill markdown resources in deterministic sorted order
    const skillEntries = res.resources.filter((r) => r.uri.endsWith("/SKILL.md"));
    assert.deepEqual(
      skillEntries.map((r) => r.uri),
      [
        "skill://code-review/SKILL.md",
        "skill://deploy-service/SKILL.md",
        "skill://git-workflow/SKILL.md",
      ],
    );

    for (const entry of skillEntries) {
      assert.equal(entry.mimeType, "text/markdown");
      assert.match(entry.name, SLUG_RE, `skill slug "${entry.name}" must be clean kebab-case`);
      assert.equal(entry.uri, `skill://${entry.name}/SKILL.md`);
      assert.ok((entry.size ?? 0) > 0, `skill ${entry.uri} must report positive byte size`);
    }

    // Supporting file exposed cleanly under its skill directory
    const checklist = res.resources.find(
      (r) => r.uri === "skill://code-review/references/security-checklist.md",
    );
    assert.ok(checklist, "supporting reference file must be listed");
    assert.equal(checklist.mimeType, "text/markdown");
  });

  it("reads skill://index.json and verifies SHA-256 digests and sizes match SKILL.md payloads", async () => {
    const indexRes = await client.request(
      { method: "resources/read", params: { uri: "skill://index.json" } },
      ReadResourceResultSchema,
    );
    const indexContent = indexRes.contents[0] as { mimeType?: string; text?: string };
    assert.equal(indexContent.mimeType, "application/json");

    const index = JSON.parse(indexContent.text ?? "{}") as SkillIndex;
    assert.equal(index.skills.length, 3);

    for (const skill of index.skills) {
      assert.match(skill.name, SLUG_RE);
      assert.match(skill.digest, SHA256_RE, `digest for ${skill.name} must be sha256:<64-hex>`);

      const skillRes = await client.request(
        { method: "resources/read", params: { uri: skill.url } },
        ReadResourceResultSchema,
      );
      const body = skillRes.contents[0] as { mimeType?: string; text?: string };
      assert.equal(body.mimeType, "text/markdown");
      assert.ok(body.text && body.text.length > 0);

      const actualSize = Buffer.byteLength(body.text, "utf-8");
      const actualDigest = `sha256:${createHash("sha256").update(body.text).digest("hex")}`;
      assert.equal(actualSize, skill.size, `size mismatch for ${skill.url}`);
      assert.equal(actualDigest, skill.digest, `sha256 digest mismatch for ${skill.url}`);
    }
  });

  it("reads supporting skill files and blocks path traversal URIs", async () => {
    const refRes = await client.request(
      {
        method: "resources/read",
        params: { uri: "skill://code-review/references/security-checklist.md" },
      },
      ReadResourceResultSchema,
    );
    const body = refRes.contents[0] as { mimeType?: string; text?: string };
    assert.equal(body.mimeType, "text/markdown");
    assert.match(body.text ?? "", /OWASP-aligned checklist/);

    await assert.rejects(
      () =>
        client.request(
          { method: "resources/read", params: { uri: "skill://../package.json" } },
          ReadResourceResultSchema,
        ),
      /Resource not found/,
    );
  });

  it("exposes ergonomic JSON Schema tool definitions for mcpfs --flag CLI generation", async () => {
    const res = await client.request({ method: "tools/list" }, ListToolsResultSchema);
    const byName = new Map(res.tools.map((t) => [t.name, t]));

    const createBranch = byName.get("create_branch");
    assert.ok(createBranch, "create_branch tool must exist");
    assert.equal(createBranch.inputSchema.type, "object");
    assert.equal(createBranch.inputSchema.additionalProperties, false);
    assert.deepEqual(createBranch.inputSchema.required, ["branch_name"]);
    const cbProps = createBranch.inputSchema.properties as Record<
      string,
      { type?: string; description?: string; default?: string }
    >;
    assert.equal(cbProps.branch_name.type, "string");
    assert.ok(cbProps.branch_name.description);
    assert.equal(cbProps.base.type, "string");
    assert.equal(cbProps.base.default, "main");

    const runTests = byName.get("run_tests");
    assert.ok(runTests, "run_tests tool must exist");
    assert.equal(runTests.inputSchema.type, "object");
    assert.equal(runTests.inputSchema.additionalProperties, false);
    const rtProps = runTests.inputSchema.properties as Record<
      string,
      { type?: string; enum?: string[]; default?: string; description?: string }
    >;
    assert.equal(rtProps.suite.type, "string");
    assert.deepEqual(rtProps.suite.enum, ["unit", "integration", "all"]);
    assert.equal(rtProps.suite.default, "all");
  });

  it("executes tools/call cleanly and validates invalid arguments", async () => {
    const branchRes = await client.request(
      {
        method: "tools/call",
        params: {
          name: "create_branch",
          arguments: { branch_name: "feat/42-mcpfs-mount", base: "main" },
        },
      },
      CallToolResultSchema,
    );
    assert.notEqual(branchRes.isError, true);
    assert.match((branchRes.content[0] as { text: string }).text, /feat\/42-mcpfs-mount/);

    const testRes = await client.request(
      {
        method: "tools/call",
        params: { name: "run_tests", arguments: { suite: "unit" } },
      },
      CallToolResultSchema,
    );
    assert.notEqual(testRes.isError, true);
    assert.match((testRes.content[0] as { text: string }).text, /suite "unit" passed/);

    const invalidSuiteRes = await client.request(
      {
        method: "tools/call",
        params: { name: "run_tests", arguments: { suite: "bogus" } },
      },
      CallToolResultSchema,
    );
    assert.equal(invalidSuiteRes.isError, true);
  });
});

describe("mcpfs compatibility — stdio:// transport handshake", () => {
  it("completes initialize -> resources/list -> resources/read -> tools/list -> tools/call over stdio", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "dist/server.js"), "--stdio"],
    });
    const client = new Client(
      { name: "mcpfs-stdio-test-client", version: "1.0.0" },
      { capabilities: {} },
    );

    try {
      await client.connect(transport);
      assert.equal(client.getServerVersion()?.name, "skills-demo-server");

      const resources = await client.request(
        { method: "resources/list" },
        ListResourcesResultSchema,
      );
      assert.ok(
        resources.resources.some((r) => r.uri === "skill://deploy-service/SKILL.md"),
        "stdio server must list skill://deploy-service/SKILL.md",
      );

      const skillDoc = await client.request(
        { method: "resources/read", params: { uri: "skill://deploy-service/SKILL.md" } },
        ReadResourceResultSchema,
      );
      const text = (skillDoc.contents[0] as { text?: string }).text ?? "";
      assert.match(text, /# Deployment Workflow/);

      const tools = await client.request({ method: "tools/list" }, ListToolsResultSchema);
      assert.equal(tools.tools.length, 2);

      const callRes = await client.request(
        { method: "tools/call", params: { name: "run_tests", arguments: { suite: "all" } } },
        CallToolResultSchema,
      );
      assert.notEqual(callRes.isError, true);
      assert.match((callRes.content[0] as { text: string }).text, /0 failures/);
    } finally {
      await transport.close();
    }
  });
});
