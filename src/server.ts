/**
 * Skills Over MCP — Demo Server (Streamable HTTP & Stdio Transports)
 *
 * This MCP server demonstrates the "Skills Over MCP" pattern (SEP-2640) and
 * is directly compatible with `openai/mcpfs` (FUSE / virtio-fs mounts).
 * Skills are served as standard MCP Resources using the `skill://` URI scheme.
 *
 * Transports:
 *   - Streamable HTTP (default): http://localhost:3001/mcp  (PORT env or --port)
 *   - Stdio (--stdio):           for local clients & `mcpfs-fusefs mount stdio://`
 *
 * Protocol flow:
 *   1. Client connects via Streamable HTTP (/mcp) or stdio (--stdio)
 *   2. Server declares `capabilities.resources` and `capabilities.tools`
 *   3. Client calls `resources/list` to discover skill resources
 *   4. Client calls `resources/read` with a `skill://` URI to fetch content
 *   5. Client calls `tools/list` & `tools/call` to execute workflow tools
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Resolve paths — we read skill files from the skills/ directory on disk.
// ---------------------------------------------------------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const SKILLS_DIR = path.resolve(__dirname, "../skills");
const DEFAULT_MCP_PORT = 3001;
const VALID_SUITES = ["unit", "integration", "all"] as const;

export interface SkillIndexEntry {
  name: string;
  type: "skill-md";
  description: string;
  url: string;
  size: number;
  digest: string;
}

export interface SkillIndex {
  $schema: string;
  skills: SkillIndexEntry[];
}

// ---------------------------------------------------------------------------
// Helper — recursively list all files under a directory in deterministic order.
// ---------------------------------------------------------------------------
export function walkSync(dir: string, filelist: string[] = []): string[] {
  if (!fs.existsSync(dir)) return filelist;
  const entries = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b));
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const full = path.join(dir, entry);
    if (fs.statSync(full).isDirectory()) {
      walkSync(full, filelist);
    } else {
      filelist.push(full);
    }
  }
  return filelist;
}

// ---------------------------------------------------------------------------
// Helper — convert a skill directory name into a deterministic URL/FS slug.
// ---------------------------------------------------------------------------
export function toSkillSlug(segment: string): string {
  return segment
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// ---------------------------------------------------------------------------
// Helper — compute SHA-256 digest in the `sha256:<64-hex>` format used by mcpfs.
// ---------------------------------------------------------------------------
export function sha256Digest(content: string | Buffer): string {
  const hash = createHash("sha256").update(content).digest("hex");
  return `sha256:${hash}`;
}

// ---------------------------------------------------------------------------
// Helper — infer MIME type for skill resources.
// ---------------------------------------------------------------------------
export function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".md":
    case ".markdown":
      return "text/markdown";
    case ".json":
      return "application/json";
    case ".yaml":
    case ".yml":
      return "application/yaml";
    case ".txt":
      return "text/plain";
    default:
      return "text/markdown";
  }
}

// ---------------------------------------------------------------------------
// Helper — parse simple YAML frontmatter from a markdown file.
// ---------------------------------------------------------------------------
export function parseFrontmatter(content: string): { name: string; description: string } {
  const nameMatch = content.match(/^name:\s*(.+)$/m);
  const descMatch = content.match(/^description:\s*(.+)$/m);
  return {
    name: nameMatch ? nameMatch[1].trim() : "unknown",
    description: descMatch ? descMatch[1].trim() : "No description",
  };
}

// ---------------------------------------------------------------------------
// Helper — build canonical POSIX relative path for a skill file and ensure
// zero collisions across slugs.
// ---------------------------------------------------------------------------
function toCanonicalSkillPath(skillsDir: string, file: string): string {
  const relPath = path.relative(skillsDir, file);
  const parts = relPath.split(path.sep);
  const [skillDir, ...rest] = parts;
  const slug = toSkillSlug(skillDir);
  return [slug, ...rest].join("/");
}

// ---------------------------------------------------------------------------
// Helper — safely resolve a `skill://` URI under SKILLS_DIR (blocks traversal).
// ---------------------------------------------------------------------------
function resolveSkillFile(skillsDir: string, uri: string): string | null {
  if (!uri.startsWith("skill://")) return null;
  const relPath = uri.slice("skill://".length);
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) {
    return null;
  }
  const normalizedBase = path.resolve(skillsDir);
  const fullPath = path.resolve(normalizedBase, relPath);
  if (
    fullPath !== normalizedBase &&
    !fullPath.startsWith(normalizedBase + path.sep)
  ) {
    return null;
  }
  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    return fullPath;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Build skill://index.json — the discovery index.
// ---------------------------------------------------------------------------
export function buildSkillIndex(skillsDir: string = SKILLS_DIR): SkillIndex {
  const skills: SkillIndexEntry[] = [];
  const seenUrls = new Set<string>();
  const files = walkSync(skillsDir);

  for (const file of files) {
    if (!file.endsWith("SKILL.md")) continue;
    const posixPath = toCanonicalSkillPath(skillsDir, file);
    const url = `skill://${posixPath}`;
    if (seenUrls.has(url)) {
      throw new Error(`Duplicate skill URI detected: ${url}`);
    }
    seenUrls.add(url);

    const content = fs.readFileSync(file, "utf-8");
    const meta = parseFrontmatter(content);
    const slug = posixPath.split("/")[0];

    skills.push({
      name: toSkillSlug(meta.name) || slug,
      type: "skill-md",
      description: meta.description,
      url,
      size: Buffer.byteLength(content, "utf-8"),
      digest: sha256Digest(content),
    });
  }

  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills,
  };
}

// ---------------------------------------------------------------------------
// Create the MCP Server and register handlers.
// ---------------------------------------------------------------------------
export function createSkillsServer(skillsDir: string = SKILLS_DIR): Server {
  const server = new Server(
    { name: "skills-demo-server", version: "1.0.0" },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
      instructions:
        "This server provides workflow skills for Git, code review, and deployment. " +
        "Read skill://index.json to discover available skills. Then read individual " +
        "skill resources (e.g. skill://git-workflow/SKILL.md) for step-by-step instructions. " +
        "Skills may reference supporting files (e.g. skill://code-review/references/security-checklist.md) " +
        "that you can read on demand for additional detail.",
    },
  );

  // ── resources/list ──────────────────────────────────────────────────
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const indexJson = JSON.stringify(buildSkillIndex(skillsDir), null, 2);
    const resources: Array<{
      uri: string;
      name: string;
      description: string;
      mimeType: string;
      size: number;
      annotations: { audience: string[]; priority: number; lastModified: string };
    }> = [];
    const seenUris = new Set<string>(["skill://index.json"]);

    resources.push({
      uri: "skill://index.json",
      name: "skills-index",
      description: "Discovery index listing all available skills on this server",
      mimeType: "application/json",
      size: Buffer.byteLength(indexJson, "utf-8"),
      annotations: {
        audience: ["assistant", "user"],
        priority: 1.0,
        lastModified: new Date().toISOString(),
      },
    });

    for (const file of walkSync(skillsDir)) {
      const posixPath = toCanonicalSkillPath(skillsDir, file);
      const uri = `skill://${posixPath}`;
      if (seenUris.has(uri)) {
        throw new Error(`Duplicate resource URI detected: ${uri}`);
      }
      seenUris.add(uri);

      const isSkillMd = file.endsWith("SKILL.md");
      const content = fs.readFileSync(file, "utf-8");
      const slug = posixPath.split("/")[0];

      let name = posixPath;
      let description = `Supporting file: ${posixPath}`;
      if (isSkillMd) {
        const meta = parseFrontmatter(content);
        name = toSkillSlug(meta.name) || slug;
        description = meta.description;
      }

      resources.push({
        uri,
        name,
        description,
        mimeType: mimeTypeForPath(file),
        size: Buffer.byteLength(content, "utf-8"),
        annotations: {
          audience: ["assistant"],
          priority: isSkillMd ? 0.8 : 0.3,
          lastModified: fs.statSync(file).mtime.toISOString(),
        },
      });
    }

    return { resources };
  });

  // ── resources/read ──────────────────────────────────────────────────
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;

    if (uri === "skill://index.json") {
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(buildSkillIndex(skillsDir), null, 2),
          },
        ],
      };
    }

    const fullPath = resolveSkillFile(skillsDir, uri);
    if (fullPath) {
      return {
        contents: [
          {
            uri,
            mimeType: mimeTypeForPath(fullPath),
            text: fs.readFileSync(fullPath, "utf-8"),
          },
        ],
      };
    }

    throw new Error(`Resource not found: ${uri}`);
  });

  // ── tools/list ──────────────────────────────────────────────────────
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "create_branch",
        description:
          "Create a new Git branch from the current HEAD. " +
          "Referenced by the git-workflow skill.",
        inputSchema: {
          type: "object" as const,
          additionalProperties: false,
          properties: {
            branch_name: {
              type: "string",
              description: "Branch name following <type>/<ticket>-<slug> (e.g. feat/123-add-login)",
            },
            base: {
              type: "string",
              default: "main",
              description: "Base branch to branch from (default: main)",
            },
          },
          required: ["branch_name"],
        },
      },
      {
        name: "run_tests",
        description:
          "Run the project test suite and return a pass/fail summary. " +
          "Referenced by the git-workflow and deploy-service skills.",
        inputSchema: {
          type: "object" as const,
          additionalProperties: false,
          properties: {
            suite: {
              type: "string",
              enum: [...VALID_SUITES],
              default: "all",
              description: "Test suite to run: unit, integration, or all",
            },
          },
          required: [],
        },
      },
    ],
  }));

  // ── tools/call ──────────────────────────────────────────────────────
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;

    switch (name) {
      case "create_branch": {
        const branchName = typeof args.branch_name === "string" ? args.branch_name.trim() : "";
        if (!branchName) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: 'Missing required argument "branch_name".',
              },
            ],
          };
        }
        const base =
          typeof args.base === "string" && args.base.trim().length > 0
            ? args.base.trim()
            : "main";
        return {
          content: [
            {
              type: "text" as const,
              text: `✅ Branch "${branchName}" created from "${base}". (mock)`,
            },
          ],
        };
      }

      case "run_tests": {
        const suite =
          typeof args.suite === "string" && args.suite.trim().length > 0
            ? args.suite.trim()
            : "all";
        if (!VALID_SUITES.includes(suite as (typeof VALID_SUITES)[number])) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `Invalid suite "${suite}". Expected one of: ${VALID_SUITES.join(", ")}.`,
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `✅ Test suite "${suite}" passed — 42 tests, 0 failures. (mock)`,
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  });

  return server;
}

// ---------------------------------------------------------------------------
// Read the raw request body as a string.
// ---------------------------------------------------------------------------
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Start the MCP server over stdio (for local clients & `mcpfs-fusefs mount stdio://`).
// ---------------------------------------------------------------------------
export async function startStdioServer(skillsDir: string = SKILLS_DIR): Promise<Server> {
  const server = createSkillsServer(skillsDir);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

// ---------------------------------------------------------------------------
// Start the HTTP server with Streamable HTTP transport.
//
// The MCP Streamable HTTP transport uses:
//   POST /mcp   — client sends JSON-RPC requests, server responds (or streams SSE)
//   GET  /mcp   — client opens SSE stream for server-initiated notifications
//   DELETE /mcp — client terminates the session
// ---------------------------------------------------------------------------
export async function startHttpServer(options?: {
  port?: number;
  host?: string;
  skillsDir?: string;
  quiet?: boolean;
}): Promise<{ httpServer: HttpServer; port: number; close: () => Promise<void> }> {
  const requestedPort = options?.port ?? DEFAULT_MCP_PORT;
  const host = options?.host ?? "127.0.0.1";
  const skillsDir = options?.skillsDir ?? SKILLS_DIR;
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = createServer(async (req, res) => {
    // CORS headers for the web UI
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, mcp-session-id, Accept");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `localhost:${requestedPort}`}`);

    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. Use /mcp endpoint." }));
      return;
    }

    // --- Handle MCP requests on /mcp ---
    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (req.method === "POST") {
      const body = await readBody(req);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON body." }));
        return;
      }

      // Check if this is an existing session
      if (sessionId && transports.has(sessionId)) {
        const transport = transports.get(sessionId)!;
        await transport.handleRequest(req, res, parsed);
        return;
      }

      // New session — create transport + server
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports.set(id, transport);
        },
      });

      // Clean up on close
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) transports.delete(sid);
      };

      const server = createSkillsServer(skillsDir);
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
      return;
    }

    if (req.method === "GET") {
      // SSE stream for server-initiated notifications
      if (sessionId && transports.has(sessionId)) {
        const transport = transports.get(sessionId)!;
        await transport.handleRequest(req, res);
        return;
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "No valid session. Send an initialize request first." }));
      return;
    }

    if (req.method === "DELETE") {
      if (sessionId && transports.has(sessionId)) {
        const transport = transports.get(sessionId)!;
        await transport.handleRequest(req, res);
        transports.delete(sessionId);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Session not found." }));
      return;
    }

    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
  });

  const actualPort = await new Promise<number>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, host, () => {
      const addr = httpServer.address();
      if (addr && typeof addr === "object") {
        resolve(addr.port);
      } else {
        resolve(requestedPort);
      }
    });
  });

  if (!options?.quiet) {
    console.log(`\n⚡ Skills MCP Server (Streamable HTTP)`);
    console.log(`   http://localhost:${actualPort}/mcp\n`);
  }

  const close = async () => {
    for (const transport of transports.values()) {
      await transport.close();
    }
    transports.clear();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
    });
  };

  return { httpServer, port: actualPort, close };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------
async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--stdio")) {
    await startStdioServer();
    return;
  }

  let port = Number(process.env.PORT ?? DEFAULT_MCP_PORT);
  const portFlagIdx = args.indexOf("--port");
  if (portFlagIdx !== -1 && args[portFlagIdx + 1]) {
    port = Number(args[portFlagIdx + 1]);
  }
  const host = process.env.HOST ?? "0.0.0.0";
  await startHttpServer({ port, host });
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
