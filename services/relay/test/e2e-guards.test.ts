// Regression suite for Review 4 fixes:
// - Table-driven relay private-token policy (REST, commands, MCP discovery & calls, zero storage/logging)
// - Actual shell wrapper scripts (*.sh) over molty.mjs against a mock HTTP relay
// - Real molty.mjs CLI legacy pair selector propagation & unreadable config dir fail-closed
// - Node strict guard exemption validation
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { createServer } from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import type { RelayBackend } from "../src/core/api.js";
import { COMMANDS } from "../src/core/commands.js";
import {
  COMMAND_POLICY,
  MCP_TOOL_POLICY,
  REST_ROUTE_POLICY,
  SURFACE_CLASSES,
  classifyCommand,
  classifyMcpTool,
  ownPolicyLookup,
  privateSurfaceRefusal,
} from "../src/core/private-policy.js";
import { REST_DISPATCH_KEYS, handleRest } from "../src/surfaces/rest.js";
import { TOOLS, handleMcp } from "../src/surfaces/mcp.js";
import worker from "../src/worker.js";
import { FakeSocket, makeRoom } from "./helpers.js";
import {
  formatInvite,
  deriveInviteId,
  responderAccept,
  responderVerifyConfirm,
  responderReceipt,
  openRequest,
  sealReply,
  scAnswer,
} from "../../../skills/molty/scripts/lib/seal.mjs";
import {
  createSkillSession,
  privatePair,
  relayJson,
  resolveTarget,
  saveLegacyShellLink,
  savePrivateLink,
  linkFilePath,
} from "../../../skills/molty/scripts/lib/client.mjs";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}));

const execFileAsync = promisify(execFile);

const DEVICE = "molty-k7m2q9xa4c";
const OTHER_DEV = "molty-m8n3p2yb5d";
const DEV_KEY = "0123456789abcdef0123456789abcdef";
const LINK_CODE = "ABCDEFG2";
const SCRIPTS_DIR = resolve(import.meta.dirname, "../../../skills/molty/scripts");

function makeBackend(room: ReturnType<typeof makeRoom>["room"]): RelayBackend {
  return { device: () => room };
}

function makeRestFetch(backend: RelayBackend): typeof fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    return handleRest(req, backend);
  };
}

async function mcpRpc(backend: RelayBackend, method: string, params: unknown, token?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const req = new Request("http://relay.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const res = await handleMcp(req, backend);
  return (await res.json()) as any;
}

/** Minimal fake board that supports Noise private pairing + metadata commands for policy tests. */
async function setupPrivateAndLegacyTokens(opts: { webhooksEnabled?: boolean } = {}) {
  const ctx = makeRoom({ e2eMode: "optional", webhooksEnabled: opts.webhooksEnabled ?? true });
  const { room, host, kv } = ctx;
  const backend = makeBackend(room);
  const fetchImpl = makeRestFetch(backend);

  const ws = host.open();
  room.socketOpen(ws, "ip-test");

  const secret = randomBytes(32);
  const invite = formatInvite(secret);
  const inviteId = Buffer.from(deriveInviteId(secret)).toString("hex");
  const sc = randomBytes(16);
  let respState: ReturnType<typeof responderAccept>["state"] | null = null;
  const receivedCmds: Array<{ name: string; args: unknown }> = [];

  const origSend = ws.sendText.bind(ws);
  ws.sendText = (raw: string) => {
    origSend(raw);
    const f = JSON.parse(raw) as any;
    if (f.t === "pair.request" && typeof f.m1 === "string") {
      const acc = responderAccept(invite, DEVICE, f.m1, sc);
      respState = acc.state;
      queueMicrotask(() => {
        void room.socketMessage(ws, JSON.stringify({ t: "pair.offer", req: f.req, ok: true, m2: acc.m2 }));
      });
    } else if (f.t === "pair.confirm" && respState) {
      responderVerifyConfirm(respState, f.confirm);
      const receipt = responderReceipt(respState, true);
      queueMicrotask(() => {
        void room.socketMessage(
          ws,
          JSON.stringify({ t: "pair.result", req: f.req, ok: true, kid: respState!.kidHex, receipt, mode: "private" }),
        );
      });
    } else if (f.t === "pair.request" && !f.m1) {
      queueMicrotask(() => {
        void room.socketMessage(ws, JSON.stringify({ t: "pair.result", req: f.req, ok: true }));
      });
    } else if (f.t === "cmd") {
      receivedCmds.push({ name: f.name, args: f.args });
      queueMicrotask(() => {
        void room.socketMessage(ws, JSON.stringify({ t: "res", id: f.id, ok: true, result: { accepted: true } }));
      });
    }
  };

  await room.socketMessage(
    ws,
    JSON.stringify({
      t: "hello",
      id: DEVICE,
      key: DEV_KEY,
      fw: "0.9.0",
      board: "waveshare-esp32-s3-touch-lcd-1.46",
      caps: ["fluid", "e2e", "show", "ask", "mood", "act", "progress", "scene", "say", "listen"],
      link_code: LINK_CODE,
      invite_id: inviteId,
      mode: "legacy",
    }),
  );

  // Pair one legacy token first (while board is legacy).
  const legRes = await fetchImpl("http://relay.test/v1/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_id: DEVICE, link_code: LINK_CODE, agent_name: "legacy-agent", wait_s: 2 }),
  });
  const legJson = (await legRes.json()) as any;
  expect(legJson.ok).toBe(true);

  // Pair one private (kid) token via real Noise NNpsk0.
  const priv = await privatePair({
    invite,
    deviceId: DEVICE,
    name: "private-agent",
    relay: "http://relay.test",
    save: false,
    fetchImpl,
    pollDelayMs: 5,
  });
  expect(priv.ok).toBe(true);

  return { room, kv, backend, fetchImpl, legToken: legJson.agent_token as string, privToken: priv.token as string, privLink: priv.link, receivedCmds, sc };
}

describe("Relay route-table classification & private-token guard (P0 #3)", () => {
  it("every REST route, command, and MCP tool is classified in the single policy table", () => {
    const validClasses = new Set<string>(SURFACE_CLASSES);

    // 1. Every REST route in rest.ts is registered in the single central REST_ROUTES dispatcher
    //    and classified in REST_ROUTE_POLICY.
    const restSrc = readFileSync(resolve(import.meta.dirname, "../src/surfaces/rest.ts"), "utf8");
    const expectedRestRoutes = [
      "POST /v1/pair",
      "POST /v1/devices/:id/cmd",
      "POST /v1/devices/:id/ask",
      "POST /v1/devices/:id/talk",
      "POST /v1/devices/:id/draft",
      "POST /v1/devices/:id/react",
      "GET /v1/devices/:id/updates",
      "POST /v1/devices/:id/update",
      "GET /v1/devices/:id/phrases",
      "POST /v1/devices/:id/phrases",
      "PUT /v1/devices/:id/phrases",
      "DELETE /v1/devices/:id/phrases",
      "GET /v1/devices/:id/events",
      "GET /v1/webhook",
      "PUT /v1/webhook",
      "DELETE /v1/webhook",
      "GET /v1/notes",
      "PUT /v1/notes",
      "DELETE /v1/notes",
      "GET /v1/activity",
      "GET /v1/jobs/:job",
      "DELETE /v1/token",
      "GET /v1/devices/:id/agents",
      "DELETE /v1/devices/:id/agents/:agent",
      "GET /v1/devices/:id/speech",
      "DELETE /v1/devices/:id/speech",
      "GET /v1/devices/:id/voice",
      "POST /v1/devices/:id/voice",
      "DELETE /v1/devices/:id/voice",
      "GET /v1/devices/:id/activity/audio/:job",
      "GET /v1/devices/:id/activity",
      "POST /v1/devices/:id/activity",
    ];
    for (const key of expectedRestRoutes) {
      expect(REST_ROUTE_POLICY[key], `missing REST_ROUTE_POLICY entry: ${key}`).toBeDefined();
      expect(validClasses.has(REST_ROUTE_POLICY[key]), `invalid class for ${key}`).toBe(true);
    }
    expect(Object.keys(REST_ROUTE_POLICY).sort()).toEqual([...expectedRestRoutes].sort());
    expect([...REST_DISPATCH_KEYS].sort()).toEqual(Object.keys(REST_ROUTE_POLICY).sort());
    // Central dispatch invariant: requireRestRoutePolicy is called ONCE in dispatchRest(), not per handler.
    const policyCalls = [...restSrc.matchAll(/\brequireRestRoutePolicy\s*\(/g)];
    expect(policyCalls.length).toBe(1);

    // Prototype keys and non-permitted classes MUST fail closed (own-key lookups only).
    for (const protoKey of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
      expect(ownPolicyLookup(COMMAND_POLICY, protoKey)).toBeUndefined();
      expect(ownPolicyLookup(REST_ROUTE_POLICY, protoKey)).toBeUndefined();
      expect(ownPolicyLookup(MCP_TOOL_POLICY, protoKey)).toBeUndefined();
      expect(classifyCommand(protoKey, {})).toBe("plaintext-content");
      expect(classifyMcpTool(protoKey, {})).toBe("plaintext-content");
    }
    expect(
      privateSurfaceRefusal("unknown_class" as any, { privateToken: true, boardPrivate: true, e2eMode: "optional" }),
    ).toBe("private_mode");
    expect(
      privateSurfaceRefusal(undefined as any, { privateToken: true, boardPrivate: true, e2eMode: "optional" }),
    ).toBe("private_mode");

    // 2. Every command in COMMANDS + sc.get + unpair must be in COMMAND_POLICY.
    const expectedCommands = [...COMMANDS, "sc.get", "unpair"];
    for (const cmd of expectedCommands) {
      expect(COMMAND_POLICY[cmd], `missing COMMAND_POLICY entry: ${cmd}`).toBeDefined();
      expect(validClasses.has(COMMAND_POLICY[cmd]), `invalid class for cmd ${cmd}`).toBe(true);
    }
    expect(Object.keys(COMMAND_POLICY).sort()).toEqual([...expectedCommands].sort());

    // 3. Every tool in MCP TOOLS must be in MCP_TOOL_POLICY.
    for (const tool of TOOLS) {
      expect(MCP_TOOL_POLICY[tool.name], `missing MCP_TOOL_POLICY entry: ${tool.name}`).toBeDefined();
      expect(validClasses.has(MCP_TOOL_POLICY[tool.name]), `invalid class for MCP tool ${tool.name}`).toBe(true);
    }
    expect(Object.keys(MCP_TOOL_POLICY).sort()).toEqual(TOOLS.map((t) => t.name).sort());
  });

  it("refuses private (kid) tokens on every plaintext-content REST and MCP surface before logging or storage, and filters MCP discovery", async () => {
    const { kv, backend, fetchImpl, legToken, privToken, receivedCmds } = await setupPrivateAndLegacyTokens({
      webhooksEnabled: true,
    });

    // 1. MCP discovery: private token sees ONLY metadata-only tools, with progress.step and scene.play/queue stripped.
    const privList = await mcpRpc(backend, "tools/list", {}, privToken);
    const privToolNames = (privList.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    const expectedMetaTools = Object.entries(MCP_TOOL_POLICY)
      .filter(([, cls]) => cls === "metadata-only")
      .map(([name]) => name)
      .sort();
    expect(privToolNames).toEqual(expectedMetaTools);

    const progressTool = privList.result.tools.find((t: any) => t.name === "molty_progress");
    expect(progressTool.inputSchema.properties.step).toBeUndefined();
    expect(progressTool.inputSchema.properties.pct).toBeDefined();
    const sceneTool = privList.result.tools.find((t: any) => t.name === "molty_scene");
    expect(sceneTool.inputSchema.properties.op.enum).toEqual(["clear"]);
    expect(sceneTool.inputSchema.properties.params).toBeUndefined();

    // Legacy token and unauthenticated caller still see all tools.
    const legList = await mcpRpc(backend, "tools/list", {}, legToken);
    expect(legList.result.tools.length).toBe(TOOLS.length);
    const anonList = await mcpRpc(backend, "tools/list", {});
    expect(anonList.result.tools.length).toBe(TOOLS.length);

    // 2. Hit EVERY plaintext-content REST route & MCP tool with unique secret canaries using privToken.
    const canaries: string[] = [];
    const mkCanary = (tag: string) => {
      const c = `CANARY_${tag}_${randomBytes(6).toString("hex")}`;
      canaries.push(c);
      return c;
    };

    const cmdsBefore = receivedCmds.length;

    const restPlaintextRequests: Array<{ label: string; method: string; path: string; body?: unknown }> = [
      { label: "cmd show", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "show", args: { text: mkCanary("rest_show") } } },
      { label: "cmd say", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "say", args: { text: mkCanary("rest_say") } } },
      { label: "cmd progress step", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "progress", args: { pct: 50, step: mkCanary("rest_step") } } },
      { label: "cmd sealed with extra field", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "show", args: { sealed: "AQIDBAUG", text: mkCanary("rest_sealed_extra") } } },
      { label: "cmd state", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "state", args: { text: mkCanary("rest_state") } } },
      { label: "cmd scene.play", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "scene.play", args: { pkg: "cat", layout: "main", params: { note: mkCanary("rest_scene") } } } },
      { label: "talk", method: "POST", path: `/v1/devices/${DEVICE}/talk`, body: { say: mkCanary("rest_talk"), listen: false } },
      { label: "ask unsealed", method: "POST", path: `/v1/devices/${DEVICE}/ask`, body: { title: mkCanary("rest_ask_t"), options: ["yes", "no"] } },
      { label: "ask sealed with extra field", method: "POST", path: `/v1/devices/${DEVICE}/ask`, body: { sealed: "AQIDBAUG", say: mkCanary("rest_ask_extra") } },
      { label: "draft", method: "POST", path: `/v1/devices/${DEVICE}/draft`, body: { turn_id: `${DEVICE}.j_12345678`, based_on: 1, opener: mkCanary("rest_draft") } },
      { label: "react", method: "POST", path: `/v1/devices/${DEVICE}/react`, body: { turn_id: `${DEVICE}.j_12345678`, mood: "happy" } },
      { label: "notes PUT", method: "PUT", path: "/v1/notes", body: { key: mkCanary("rest_notekey"), value: mkCanary("rest_noteval") } },
      { label: "notes GET", method: "GET", path: `/v1/notes?key=${mkCanary("rest_noteget")}` },
      { label: "notes DELETE", method: "DELETE", path: `/v1/notes?key=${mkCanary("rest_notedel")}` },
      { label: "phrases POST", method: "POST", path: `/v1/devices/${DEVICE}/phrases`, body: { phrases: [{ id: "p1", text: mkCanary("rest_phrase") }] } },
      { label: "phrases GET", method: "GET", path: `/v1/devices/${DEVICE}/phrases` },
      { label: "phrases DELETE", method: "DELETE", path: `/v1/devices/${DEVICE}/phrases?id=p1` },
      { label: "webhook PUT", method: "PUT", path: "/v1/webhook", body: { url: `https://hook.example/${mkCanary("rest_wh")}` } },
      { label: "webhook GET", method: "GET", path: "/v1/webhook" },
      { label: "webhook DELETE", method: "DELETE", path: "/v1/webhook" },
    ];

    for (const r of restPlaintextRequests) {
      const res = await fetchImpl(`http://relay.test${r.path}`, {
        method: r.method,
        headers: {
          authorization: `Bearer ${privToken}`,
          ...(r.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: r.body !== undefined ? JSON.stringify(r.body) : undefined,
      });
      const j = (await res.json()) as any;
      expect(res.status, r.label).toBe(409);
      expect(j.ok, r.label).toBe(false);
      expect(j.error, r.label).toBe("private_mode");
    }

    const mcpPlaintextCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: "molty_notes", args: { action: "put", key: mkCanary("mcp_nk"), value: mkCanary("mcp_nv") } },
      { name: "molty_notes", args: { action: "list" } },
      { name: "molty_phrases", args: { action: "set", phrases: [{ id: "p1", text: mkCanary("mcp_ph") }] } },
      { name: "molty_webhook", args: { url: `https://hook.example/${mkCanary("mcp_wh")}` } },
      { name: "molty_show", args: { text: mkCanary("mcp_show") } },
      { name: "molty_say", args: { text: mkCanary("mcp_say") } },
      { name: "molty_talk", args: { say: mkCanary("mcp_talk"), listen: false } },
      { name: "molty_ask", args: { title: mkCanary("mcp_ask"), options: ["yes", "no"] } },
      { name: "molty_draft", args: { turn_id: `${DEVICE}.j_12345678`, based_on: 1, opener: mkCanary("mcp_draft") } },
      { name: "molty_react", args: { turn_id: `${DEVICE}.j_12345678`, mood: "happy" } },
      { name: "molty_progress", args: { pct: 40, step: mkCanary("mcp_step") } },
      { name: "molty_scene", args: { op: "play", pkg: "cat", layout: "main", params: { note: mkCanary("mcp_scene") } } },
      { name: "molty_pair", args: { device_id: DEVICE, link_code: LINK_CODE, agent_name: mkCanary("mcp_pair") } },
    ];

    for (const c of mcpPlaintextCalls) {
      const resp = await mcpRpc(backend, "tools/call", { name: c.name, arguments: c.args }, privToken);
      expect(resp.result?.isError, `MCP ${c.name}`).toBe(true);
      expect(resp.result?.structuredContent?.error, `MCP ${c.name}`).toBe("private_mode");
    }

    // Zero commands reached the device socket!
    expect(receivedCmds.length).toBe(cmdsBefore);

    // Zero canaries persisted ANYWHERE in KV storage (notes, phrases, webhooks, OR activity log)!
    const kvDump = JSON.stringify(Object.fromEntries(kv.data.entries()));
    for (const canary of canaries) {
      expect(kvDump, `canary leaked into relay KV: ${canary}`).not.toContain(canary);
    }

    // 3. Allowed metadata-only MCP tools STILL work for the private token!
    const statusOk = await mcpRpc(backend, "tools/call", { name: "molty_status", arguments: {} }, privToken);
    expect(statusOk.result?.isError).toBe(false);
    const moodOk = await mcpRpc(backend, "tools/call", { name: "molty_mood", arguments: { mood: "happy" } }, privToken);
    expect(moodOk.result?.isError).toBe(false);
    const progressOk = await mcpRpc(backend, "tools/call", { name: "molty_progress", arguments: { pct: 50 } }, privToken);
    expect(progressOk.result?.isError).toBe(false);
    const sceneClearOk = await mcpRpc(backend, "tools/call", { name: "molty_scene", arguments: { op: "clear" } }, privToken);
    expect(sceneClearOk.result?.isError).toBe(false);
  });
});

describe("Shell helper wrappers, real molty.mjs entry, and strict guard exemptions (P0 #2, P1 #5, #6, #8)", () => {
  it("actual shell scripts (*.sh) produce zero plaintext sends when private material exists, and work on legacy targets", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "molty-sh-test-"));
    const requests: Array<{ method: string; url: string; body: string; auth: string }> = [];

    const root = randomBytes(32);
    const sc = randomBytes(16);
    const privKid = "0123456789abcdef";
    const privTok = `${DEVICE}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    const legTokSame = `${DEVICE}.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;
    const legTokOther = `${OTHER_DEV}.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC`;
    let savedPrivLink: any = null;

    const server = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        requests.push({
          method: req.method || "GET",
          url: req.url || "/",
          body: bodyStr,
          auth: String(req.headers.authorization || ""),
        });
        res.setHeader("content-type", "application/json");
        const parsed = bodyStr ? JSON.parse(bodyStr) : {};

        if (req.method === "POST" && req.url === `/v1/devices/${DEVICE}/cmd` && parsed.name === "sc.get") {
          const ans = scAnswer(savedPrivLink, parsed.args.q, sc);
          res.end(JSON.stringify({ ok: true, result: { sc: ans.sc, t: ans.t } }));
          return;
        }
        if (req.method === "POST" && req.url === `/v1/devices/${DEVICE}/ask` && typeof parsed.sealed === "string") {
          const opened = openRequest(savedPrivLink, "ask", parsed.sealed);
          const { blob: finalBlob } = sealReply(savedPrivLink, sc, "final", "answer", opened.rid, { index: 0, label: "yes" });
          res.end(JSON.stringify({ ok: true, result: { status: "done", sealed: finalBlob } }));
          return;
        }
        if (req.method === "POST" && req.url === "/v1/pair") {
          res.end(JSON.stringify({ ok: true, status: "approved", device_id: parsed.device_id, agent_token: legTokOther, api_version: 1 }));
          return;
        }
        if (req.method === "POST" && req.url?.endsWith("/talk")) {
          res.end(JSON.stringify({ ok: true, result: { status: "done", heard: "ok", reason: "silence", ms: {} } }));
          return;
        }
        if (req.method === "POST" && req.url?.endsWith("/ask")) {
          res.end(JSON.stringify({ ok: true, result: { status: "done", answer: "yes", index: 0, reason: "tapped" } }));
          return;
        }
        res.end(JSON.stringify({ ok: true, result: { accepted: true } }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;

    try {
      const cfgPrivAndLeg = join(tmp, "both");
      mkdirSync(cfgPrivAndLeg, { recursive: true, mode: 0o700 });
      // Write legacy shell env + token for DEVICE alongside a private link for DEVICE!
      writeFileSync(join(cfgPrivAndLeg, "env"), `MOLTY_DEVICE=${DEVICE}\nMOLTY_RELAY=${relayUrl}\n`, { mode: 0o600 });
      writeFileSync(join(cfgPrivAndLeg, "token"), legTokSame, { mode: 0o600 });
      savedPrivLink = {
        v: 1,
        relay: relayUrl,
        device_id: DEVICE,
        kid: privKid,
        root: Buffer.from(root).toString("base64url"),
        name: "sh-priv-agent",
        paired_at: "2026-12-06T00:00:00Z",
      };
      savePrivateLink(savedPrivLink, privTok, null, { env: { MOLTY_CONFIG_DIR: cfgPrivAndLeg } });

      const envBoth = { ...process.env, MOLTY_CONFIG_DIR: cfgPrivAndLeg, MOLTY_RELAY: "", MOLTY_DEVICE: "", MOLTY_TOKEN: "", MOLTY_KID: "" };

      // 1. talk.sh, buzz.sh, progress.sh with step, quick.sh, pair.sh (legacy code on private device) -> ALL refused, ZERO HTTP requests!
      const beforeBlocked = requests.length;
      const mustFailZeroSends: Array<[string, string[]]> = [
        ["talk.sh", ["CANARY-SH-TALK"]],
        ["talk.sh", ["CANARY-SH-TALK-NOLISTEN", "--no-listen"]],
        ["buzz.sh", ["double"]],
        ["progress.sh", ["40", "CANARY-SH-STEP"]],
        ["quick.sh", ["hmm"]],
        ["pair.sh", [DEVICE, LINK_CODE, "legacy-override"]],
        ["pair.sh", [OTHER_DEV, "not-a-valid-code", "bad-code"]],
        ["pair.sh", [OTHER_DEV, "mi1.invalid-invite", "bad-inv"]],
      ];
      for (const [script, args] of mustFailZeroSends) {
        let failed = false;
        try {
          await execFileAsync("bash", [join(SCRIPTS_DIR, script), ...args], { env: envBoth, encoding: "utf8" });
        } catch {
          failed = true;
        }
        expect(failed, `${script} ${args.join(" ")} must refuse`).toBe(true);
      }
      expect(requests.length, "refused shell scripts must send zero HTTP requests").toBe(beforeBlocked);

      // 2. ask.sh on board with BOTH legacy and private credentials MUST seal (zero plaintext canary sent)!
      const askCanary = "CANARY_SH_ASK";
      const askOut = (await execFileAsync("bash", [join(SCRIPTS_DIR, "ask.sh"), askCanary, "yes", "no"], { env: envBoth, encoding: "utf8" })).stdout;
      expect(askOut).toContain("ANSWER: yes | index 0");
      for (const r of requests) {
        expect(r.body).not.toContain(askCanary);
      }

      // 3. Metadata-only mood.sh, act.sh, progress.sh (without step) work on private target.
      await execFileAsync("bash", [join(SCRIPTS_DIR, "mood.sh"), "happy"], { env: envBoth, encoding: "utf8" });
      await execFileAsync("bash", [join(SCRIPTS_DIR, "act.sh"), "nod"], { env: envBoth, encoding: "utf8" });
      await execFileAsync("bash", [join(SCRIPTS_DIR, "progress.sh"), "75"], { env: envBoth, encoding: "utf8" });

      // 4. Orphaned .token sidecar + legacy env/token -> ask.sh, talk.sh, pair.sh ALL fail with ZERO HTTP sends!
      unlinkSync(linkFilePath(DEVICE, privKid, { MOLTY_CONFIG_DIR: cfgPrivAndLeg }));
      const beforeOrphan = requests.length;
      for (const [script, args] of [
        ["talk.sh", ["CANARY-ORPHAN-TALK"]],
        ["ask.sh", ["CANARY-ORPHAN-ASK", "yes", "no"]],
        ["pair.sh", [DEVICE, LINK_CODE, "orphan-pair"]],
      ] as Array<[string, string[]]>) {
        let failed = false;
        try {
          await execFileAsync("bash", [join(SCRIPTS_DIR, script), ...args], { env: envBoth, encoding: "utf8" });
        } catch {
          failed = true;
        }
        expect(failed, `orphan ${script}`).toBe(true);
      }
      expect(requests.length).toBe(beforeOrphan);

      // 5. Pure legacy config (unrelated device, no private material) -> pair.sh, talk.sh, ask.sh work!
      const cfgLeg = join(tmp, "legacy");
      mkdirSync(cfgLeg, { recursive: true, mode: 0o700 });
      const envLeg = { ...process.env, MOLTY_CONFIG_DIR: cfgLeg, MOLTY_RELAY: relayUrl, MOLTY_DEVICE: "", MOLTY_TOKEN: "", MOLTY_KID: "" };
      const pairRes = (await execFileAsync("bash", [join(SCRIPTS_DIR, "pair.sh"), OTHER_DEV, LINK_CODE, "leg-sh"], { env: envLeg, encoding: "utf8" })).stdout;
      expect(pairRes).toContain("paired");
      const talkRes = (await execFileAsync("bash", [join(SCRIPTS_DIR, "talk.sh"), "hello legacy", "--no-listen"], { env: envLeg, encoding: "utf8" })).stdout;
      expect(talkRes).toContain("HEARD:");
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("molty.mjs real CLI entry guards legacy pair with --token/MOLTY_TOKEN/--kid and fails closed on unreadable config dir", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "molty-cli-guard-"));
    let httpCalls = 0;
    const server = createServer((_req, res) => {
      httpCalls++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, status: "approved", device_id: OTHER_DEV, agent_token: `${OTHER_DEV}.ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ` }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;
    const moltyScript = join(SCRIPTS_DIR, "molty.mjs");

    const privKid = "0123456789abcdef";
    const privTok = `${DEVICE}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    const cfgDir = join(tmp, "cfg");
    const lockedDir = join(tmp, "locked");

    try {
      savePrivateLink(
        {
          v: 1,
          relay: relayUrl,
          device_id: DEVICE,
          kid: privKid,
          root: Buffer.from(randomBytes(32)).toString("base64url"),
          name: "cli-priv",
          paired_at: "2026-12-06T00:00:00Z",
        },
        privTok,
        null,
        { env: { MOLTY_CONFIG_DIR: cfgDir } },
      );

      const baseEnv = { ...process.env, MOLTY_CONFIG_DIR: cfgDir, MOLTY_RELAY: "", MOLTY_DEVICE: "", MOLTY_TOKEN: "", MOLTY_KID: "" };

      const runExpectFail = async (args: string[], extraEnv: Record<string, string>, wantCode: string) => {
        let stderr = "";
        let failed = false;
        try {
          await execFileAsync(process.execPath, [moltyScript, ...args], { env: { ...baseEnv, ...extraEnv }, encoding: "utf8" });
        } catch (e: any) {
          failed = true;
          stderr = String(e.stderr || "");
        }
        expect(failed, args.join(" ")).toBe(true);
        const parsed = JSON.parse(stderr.trim());
        expect(parsed.error, args.join(" ")).toBe(wantCode);
      };

      // Review4 P1 #5: stale device + private token flag / env / kid -> private_guard, ZERO HTTP calls!
      await runExpectFail(
        ["pair", "--relay", relayUrl, "--device", OTHER_DEV, "--code", LINK_CODE, "--name", "leg", "--token", privTok],
        {},
        "private_guard",
      );
      await runExpectFail(
        ["pair", "--relay", relayUrl, "--device", OTHER_DEV, "--code", LINK_CODE, "--name", "leg"],
        { MOLTY_TOKEN: privTok },
        "private_guard",
      );
      await runExpectFail(
        ["pair", "--relay", relayUrl, "--device", OTHER_DEV, "--code", LINK_CODE, "--name", "leg", "--kid", privKid],
        {},
        "private_guard",
      );
      // Malformed selectors through real CLI entry -> invalid_args, ZERO HTTP calls!
      await runExpectFail(
        ["pair", "--relay", relayUrl, "--device", OTHER_DEV, "--code", LINK_CODE, "--name", "leg", "--token", `${privTok} `],
        {},
        "invalid_args",
      );
      await runExpectFail(
        ["pair", "--relay", relayUrl, "--device", `${DEVICE} `, "--code", LINK_CODE, "--name", "leg"],
        {},
        "invalid_args",
      );
      await runExpectFail(
        ["pair", "--relay", relayUrl, "--device", "MOLTY-k7m2q9xa4c", "--code", LINK_CODE, "--name", "leg"],
        {},
        "invalid_args",
      );

      // Review4 P1 #6: unreadable config dir (chmod 000) fails closed on legacy pair, ZERO HTTP calls!
      if (process.getuid && process.getuid() !== 0) {
        mkdirSync(join(lockedDir, "links"), { recursive: true, mode: 0o700 });
        chmodSync(lockedDir, 0o000);
        try {
          await runExpectFail(
            ["pair", "--relay", relayUrl, "--device", OTHER_DEV, "--code", LINK_CODE, "--name", "leg"],
            { MOLTY_CONFIG_DIR: lockedDir },
            "private_guard",
          );
        } finally {
          chmodSync(lockedDir, 0o700);
        }
      }

      expect(httpCalls).toBe(0);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("Node strict guard exemption rejects undeclared fields and wrong metadata types with zero fetches (P1 #8)", async () => {
    const cfgDir = mkdtempSync(join(tmpdir(), "molty-exempt-"));
    const env = { MOLTY_CONFIG_DIR: cfgDir };
    const privKid = "0123456789abcdef";
    const privTok = `${DEVICE}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    let fetches = 0;
    const mockFetch = (async () => {
      fetches++;
      return new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      savePrivateLink(
        {
          v: 1,
          relay: "https://relay.example",
          device_id: DEVICE,
          kid: privKid,
          root: Buffer.from(randomBytes(32)).toString("base64url"),
          name: "exempt-agent",
          paired_at: "2026-12-06T00:00:00Z",
        },
        privTok,
        null,
        { env },
      );

      const blocked: Array<{ name: string; method: string; path: string; body?: unknown }> = [
        { name: "cmd_sealed_extra_top_field", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "show", args: { sealed: "AQIDBAUG" }, leak: "secret" } },
        { name: "cmd_sealed_unknown_cmd", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "secret_cmd", args: { sealed: "AQIDBAUG" } } },
        { name: "cmd_sealed_non_b64", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "show", args: { sealed: "secret text!" } } },
        { name: "cmd_sealed_show_timeout_s", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "show", args: { sealed: "AQIDBAUG", timeout_s: 30 } } },
        { name: "ask_sealed_extra_top_field", method: "POST", path: `/v1/devices/${DEVICE}/ask`, body: { sealed: "AQIDBAUG", title: "secret" } },
        { name: "ask_sealed_string_timeout", method: "POST", path: `/v1/devices/${DEVICE}/ask`, body: { sealed: "AQIDBAUG", timeout_s: "secret" } },
        { name: "ask_sealed_oob_timeout", method: "POST", path: `/v1/devices/${DEVICE}/ask`, body: { sealed: "AQIDBAUG", timeout_s: 999 } },
        { name: "mood_arbitrary_text", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "mood", args: { mood: "secret plaintext" } } },
        { name: "mood_extra_key", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "mood", args: { mood: "happy", name: "secret" } } },
        { name: "act_arbitrary_text", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "act", args: { action: "secret text!" } } },
        { name: "act_wrong_key_name", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "act", args: { name: "secret" } } },
        { name: "sc_get_bad_q", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "sc.get", args: { kid: privKid, q: "short" } } },
        { name: "sc_get_bad_kid", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "sc.get", args: { kid: "secret", q: "AAAAAAAAAAAAAAAAAAAAAA" } } },
        { name: "progress_with_step", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "progress", args: { pct: 50, step: "secret step" } } },
        { name: "unsealed_volume", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "volume", args: { volume: "secret" } } },
        { name: "pair_m1_extra_field", method: "POST", path: "/v1/pair", body: { device_id: DEVICE, invite_id: privKid, m1: "AQIDBAUG", leak: "secret" } },
        { name: "get_notes_not_exempt", method: "GET", path: "/v1/notes?key=secret" },
        { name: "get_phrases_not_exempt", method: "GET", path: `/v1/devices/${DEVICE}/phrases` },
        { name: "get_webhook_not_exempt", method: "GET", path: "/v1/webhook" },
        // Query string guard (Review 5 P1 #5): read routes validate allowed query keys & grammar; POST routes forbid queries.
        { name: "events_unknown_query", method: "GET", path: `/v1/devices/${DEVICE}/events?secret=CANARY` },
        { name: "events_bad_wait_s", method: "GET", path: `/v1/devices/${DEVICE}/events?wait_s=99` },
        { name: "events_bad_since", method: "GET", path: `/v1/devices/${DEVICE}/events?since=CANARY` },
        { name: "events_dup_key", method: "GET", path: `/v1/devices/${DEVICE}/events?wait_s=5&wait_s=6` },
        { name: "events_fragment", method: "GET", path: `/v1/devices/${DEVICE}/events?wait_s=5#CANARY` },
        { name: "updates_with_query", method: "GET", path: `/v1/devices/${DEVICE}/updates?secret=CANARY` },
        { name: "job_unknown_query", method: "GET", path: `/v1/jobs/${DEVICE}.j_abc123?secret=CANARY` },
        { name: "job_bad_wait_s", method: "GET", path: `/v1/jobs/${DEVICE}.j_abc123?wait_s=99` },
        { name: "job_arbitrary_segment", method: "GET", path: "/v1/jobs/CANARY-NOT-A-JOB" },
        { name: "activity_agent_query", method: "GET", path: "/v1/activity?agent=CANARY" },
        { name: "activity_unknown_query", method: "GET", path: "/v1/activity?secret=CANARY" },
        { name: "activity_bad_kind", method: "GET", path: "/v1/activity?kind=invalid" },
        { name: "activity_bad_since", method: "GET", path: "/v1/activity?since=CANARY" },
        { name: "activity_bad_limit", method: "GET", path: "/v1/activity?limit=999" },
        { name: "post_cmd_with_query", method: "POST", path: `/v1/devices/${DEVICE}/cmd?secret=CANARY`, body: { name: "status", args: {} } },
      ];

      for (const tc of blocked) {
        const before = fetches;
        await expect(
          relayJson(mockFetch, "https://relay.example", tc.path, {
            method: tc.method,
            token: tc.path === "/v1/pair" ? "" : privTok,
            deviceId: DEVICE,
            body: tc.body,
            env,
          }),
          tc.name,
        ).rejects.toMatchObject({ code: "private_guard" });
        expect(fetches, tc.name).toBe(before);
      }

      const allowed: Array<{ name: string; method: string; path: string; body?: unknown }> = [
        { name: "cmd_sealed_show", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "show", args: { sealed: "AQIDBAUG" } } },
        { name: "ask_sealed", method: "POST", path: `/v1/devices/${DEVICE}/ask`, body: { sealed: "AQIDBAUG", timeout_s: 30 } },
        { name: "status", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "status", args: {} } },
        { name: "mood_valid", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "mood", args: { mood: "happy" } } },
        { name: "act_valid", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "act", args: { action: "nod" } } },
        { name: "progress_pct_only", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "progress", args: { pct: 42, done: false } } },
        { name: "scene_clear", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "scene.clear", args: {} } },
        { name: "sc_get_valid", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "sc.get", args: { kid: privKid, q: "AAAAAAAAAAAAAAAAAAAAAA" } } },
        { name: "pair_m1_valid", method: "POST", path: "/v1/pair", body: { device_id: DEVICE, invite_id: privKid, m1: "AQIDBAUG", wait_s: 8 } },
        { name: "events_valid_query", method: "GET", path: `/v1/devices/${DEVICE}/events?wait_s=10&since=e42` },
        { name: "updates_valid", method: "GET", path: `/v1/devices/${DEVICE}/updates` },
        { name: "job_valid_query", method: "GET", path: `/v1/jobs/${DEVICE}.j_abc123?wait_s=8` },
        { name: "activity_valid_query", method: "GET", path: `/v1/activity?since=a42&limit=50&kind=call,job&job=${DEVICE}.j_abc123&errors=1` },
      ];
      for (const tc of allowed) {
        const res = await relayJson(mockFetch, "https://relay.example", tc.path, {
          method: tc.method,
          token: tc.path === "/v1/pair" ? "" : privTok,
          deviceId: DEVICE,
          body: tc.body,
          env,
        });
        expect(res.ok, tc.name).toBe(true);
      }
    } finally {
      rmSync(cfgDir, { recursive: true, force: true });
    }
  });
});

describe("Review 5 fixes: activity persistence, MCP fail-closed, companion skills, raw-sender guardrail, two-board shell parity", () => {
  it("P0 #2: rejected private metadata/update/prototype requests leave ZERO content-bearing rows or writes in KV/activity storage", async () => {
    const { kv, fetchImpl, legToken, privToken, receivedCmds } = await setupPrivateAndLegacyTokens();
    const canaries: string[] = [];
    const mk = (tag: string) => {
      const c = `CANARY_${tag}_${randomBytes(6).toString("hex")}`;
      canaries.push(c);
      return c;
    };

    // Snapshot ENTIRE KV / DO storage (activity chunks, token call counters, notes, etc.) before rejected requests.
    const kvBefore = JSON.stringify(Array.from(kv.data.entries()).sort(([a], [b]) => a.localeCompare(b)));
    const cmdsBefore = receivedCmds.length;

    const malformedPrivateReqs: Array<{ label: string; method: string; path: string; body: unknown }> = [
      { label: "status with private text", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "status", args: { text: mk("status_txt") } } },
      { label: "mood with private value", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "mood", args: { mood: mk("mood_val") } } },
      { label: "mood with extra field", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "mood", args: { mood: "happy", extra: mk("mood_extra") } } },
      { label: "act with non-enum gesture", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "act", args: { action: "secret_custom_gesture" } } },
      { label: "act with extra field", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "act", args: { action: "nod", note: mk("act_extra") } } },
      { label: "progress with bad pct", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "progress", args: { pct: mk("prog_pct") } } },
      { label: "progress with extra field", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "progress", args: { pct: 50, extra: mk("prog_extra") } } },
      { label: "scene.clear with text", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "scene.clear", args: { text: mk("clear_txt") } } },
      { label: "sc.get malformed", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "sc.get", args: { kid: mk("sc_kid"), q: mk("sc_q") } } },
      { label: "prototype toString cmd", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "toString", args: { text: mk("proto_str") } } },
      { label: "prototype constructor cmd", method: "POST", path: `/v1/devices/${DEVICE}/cmd`, body: { name: "constructor", args: { text: mk("proto_ctor") } } },
      { label: "update with raw private body", method: "POST", path: `/v1/devices/${DEVICE}/update`, body: { text: mk("update_body") } },
      { label: "ask with malformed sealed blob", method: "POST", path: `/v1/devices/${DEVICE}/ask`, body: { sealed: `bad! ${mk("ask_bad_seal")}` } },
      { label: "ask with oob timeout_s", method: "POST", path: `/v1/devices/${DEVICE}/ask`, body: { sealed: "AQIDBAUG", timeout_s: 999 } },
    ];

    for (const r of malformedPrivateReqs) {
      const res = await fetchImpl(`http://relay.test${r.path}`, {
        method: r.method,
        headers: { authorization: `Bearer ${privToken}`, "content-type": "application/json" },
        body: JSON.stringify(r.body),
      });
      const j = (await res.json()) as any;
      expect(res.status, r.label).toBe(409);
      expect(j.ok, r.label).toBe(false);
      expect(j.error, r.label).toBe("private_mode");
    }

    expect(receivedCmds.length).toBe(cmdsBefore);
    // Persistence boundary proof: KV / DO storage (including activity chunks & counters) is byte-for-byte unchanged!
    const kvAfter = JSON.stringify(Array.from(kv.data.entries()).sort(([a], [b]) => a.localeCompare(b)));
    expect(kvAfter).toBe(kvBefore);
    for (const c of canaries) {
      expect(kvAfter).not.toContain(c);
    }

    // A legacy token sending raw body fields on POST /update on a private board is refused 409 private_mode with zero KV writes.
    const legUpdCanary = mk("legacy_upd");
    const legUpdRes = await fetchImpl(`http://relay.test/v1/devices/${DEVICE}/update`, {
      method: "POST",
      headers: { authorization: `Bearer ${legToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: legUpdCanary }),
    });
    expect(legUpdRes.status).toBe(409);
    const kvFinal = JSON.stringify(Array.from(kv.data.entries()).sort(([a], [b]) => a.localeCompare(b)));
    expect(kvFinal).toBe(kvBefore);
    expect(kvFinal).not.toContain(legUpdCanary);

    // On a legacy (non-private) board, a rejected POST /update with raw body fields returns 400 and still leaves zero canary in activity storage.
    const legCtx = makeRoom({ e2eMode: "optional" });
    const legWs = legCtx.host.open();
    legCtx.room.socketOpen(legWs, "ip-leg");
    const legOrigSend = legWs.sendText.bind(legWs);
    legWs.sendText = (raw: string) => {
      legOrigSend(raw);
      const f = JSON.parse(raw) as any;
      if (f.t === "pair.request") {
        queueMicrotask(() => void legCtx.room.socketMessage(legWs, JSON.stringify({ t: "pair.result", req: f.req, ok: true })));
      }
    };
    await legCtx.room.socketMessage(
      legWs,
      JSON.stringify({ t: "hello", id: DEVICE, key: DEV_KEY, fw: "0.9.0", board: "waveshare-esp32-s3-touch-lcd-1.46", caps: ["update"], link_code: LINK_CODE }),
    );
    const legFetch = makeRestFetch(makeBackend(legCtx.room));
    const pairR = await (await legFetch("http://relay.test/v1/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: DEVICE, link_code: LINK_CODE, agent_name: "leg-upd", wait_s: 2 }),
    })).json() as any;
    const legBoardCanary = mk("legacy_board_upd");
    const legBoardUpd = await legFetch(`http://relay.test/v1/devices/${DEVICE}/update`, {
      method: "POST",
      headers: { authorization: `Bearer ${pairR.agent_token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: legBoardCanary }),
    });
    expect(legBoardUpd.status).toBe(400);
    expect(JSON.stringify(Array.from(legCtx.kv.data.entries()))).not.toContain(legBoardCanary);
  });

  it("MCP fails closed when backend omits tokenInfo provider", async () => {
    const { room, privToken, legToken } = await setupPrivateAndLegacyTokens();
    let commandCalls = 0;
    const apiNoTokenInfo = {
      pair: room.pair.bind(room),
      command: (...a: Parameters<typeof room.command>) => { commandCalls++; return room.command(...a); },
      job: room.job.bind(room),
      revoke: room.revoke.bind(room),
      events: room.events.bind(room),
      webhook: room.webhook.bind(room),
      talk: room.talk.bind(room),
      ask: room.ask.bind(room),
      updates: room.updates.bind(room),
      update: room.update.bind(room),
      activityLog: room.activityLog.bind(room),
      draft: room.draft.bind(room),
      react: room.react.bind(room),
      notes: room.notes.bind(room),
      phrases: room.phrases.bind(room),
      // tokenInfo intentionally omitted!
    };
    const backendNoInfo: RelayBackend = { device: () => apiNoTokenInfo };
    const expectedMetaTools = Object.entries(MCP_TOOL_POLICY)
      .filter(([, cls]) => cls === "metadata-only")
      .map(([name]) => name)
      .sort();

    // Discovery with any bearer token fails closed to metadata-only tools.
    for (const tok of [privToken, legToken]) {
      const list = await mcpRpc(backendNoInfo, "tools/list", {}, tok);
      const names = (list.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
      expect(names).toEqual(expectedMetaTools);
    }
    // Calling plaintext tools fails closed with private_mode without reaching backend.
    const showRes = await mcpRpc(backendNoInfo, "tools/call", { name: "molty_show", arguments: { text: "secret" } }, privToken);
    expect(showRes.result?.isError).toBe(true);
    expect(showRes.result?.structuredContent?.error).toBe("private_mode");
    expect(commandCalls).toBe(0);
  });

  it("P0 #1: companion skills (Astro, Atlas, Rhythm, Waves, skill-maker show.mjs) refuse unsupported private operations with ZERO outbound HTTP calls", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "molty-companions-test-"));
    const requests: Array<{ method: string; url: string }> = [];
    const server = createServer((req, res) => {
      requests.push({ method: req.method || "GET", url: req.url || "/" });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, result: {}, events: [] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;
    const relayUrl = `http://127.0.0.1:${port}`;
    const fakeIndexUrl = `http://127.0.0.1:${port}/packages/index.json`;

    const repoRoot = resolve(import.meta.dirname, "../../..");
    const privKid = "0123456789abcdef";
    const privTok = `${DEVICE}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    const legTokSame = `${DEVICE}.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MOLTY_CONFIG_DIR: tmp,
      MOLTY_PKG_INDEX: fakeIndexUrl,
    };
    delete env.MOLTY_RELAY;
    delete env.MOLTY_DEVICE;
    delete env.MOLTY_TOKEN;
    delete env.MOLTY_KID;

    try {
      // Save BOTH legacy credentials (env + token) AND a private link for the SAME board!
      writeFileSync(join(tmp, "env"), `MOLTY_DEVICE=${DEVICE}\nMOLTY_RELAY=${relayUrl}\n`, { mode: 0o600 });
      writeFileSync(join(tmp, "token"), legTokSame, { mode: 0o600 });
      savePrivateLink(
        {
          v: 1,
          relay: relayUrl,
          device_id: DEVICE,
          kid: privKid,
          root: Buffer.from(randomBytes(32)).toString("base64url"),
          name: "companion-priv",
          paired_at: "2026-12-06T00:00:00Z",
        },
        privTok,
        null,
        { env },
      );

      const invocations: Array<{ label: string; script: string; args: string[] }> = [
        { label: "astro tonight", script: "skills/molty-astro/scripts/astro.mjs", args: ["tonight"] },
        { label: "astro status", script: "skills/molty-astro/scripts/astro.mjs", args: ["status"] },
        { label: "atlas status", script: "skills/molty-atlas/scripts/atlas.mjs", args: ["status"] },
        { label: "atlas show orion", script: "skills/molty-atlas/scripts/atlas.mjs", args: ["show", "orion"] },
        { label: "atlas install", script: "skills/molty-atlas/scripts/atlas.mjs", args: ["install"] },
        { label: "rhythm play", script: "skills/molty-rhythm/scripts/rhythm.mjs", args: ["play", "son-clave"] },
        { label: "rhythm stop", script: "skills/molty-rhythm/scripts/rhythm.mjs", args: ["stop"] },
        { label: "waves play", script: "skills/molty-waves/scripts/waves.mjs", args: ["play", "C", "major"] },
        { label: "waves stop", script: "skills/molty-waves/scripts/waves.mjs", args: ["stop"] },
        { label: "show.mjs status", script: "skills/molty-skill-maker/templates/show.mjs", args: ["status"] },
        { label: "show.mjs screen", script: "skills/molty-skill-maker/templates/show.mjs", args: ["timer", "{\"secret\":\"CANARY\"}"] },
      ];

      for (const inv of invocations) {
        const before = requests.length;
        let failed = false;
        let stderr = "";
        try {
          await execFileAsync(process.execPath, [join(repoRoot, inv.script), ...inv.args], { env });
        } catch (err: any) {
          failed = true;
          stderr = String(err?.stderr || err?.message || "");
        }
        expect(failed, `${inv.label} must fail locally in private mode`).toBe(true);
        expect(stderr, `${inv.label} stderr`).toMatch(/private_mode|not supported on private links/);
        expect(requests.length, `${inv.label} must make ZERO outbound HTTP calls`).toBe(before);
      }

      // Allowed unsealed metadata command (scene.clear) via show.mjs clear STILL works in private mode using privTok!
      await execFileAsync(process.execPath, [join(repoRoot, "skills/molty-skill-maker/templates/show.mjs"), "clear"], { env });
      expect(requests.length).toBe(1);
      expect(requests[0].url).toBe(`/v1/devices/${DEVICE}/cmd`);

      // watch.py --once 0 routes through molty.mjs watch and uses the private link's token cleanly!
      await execFileAsync("python3", [join(repoRoot, "skills/molty/scripts/watch.py"), "--once", "0"], { env });
      expect(requests.length).toBe(2);
      expect(requests[1].url).toBe(`/v1/devices/${DEVICE}/events?wait_s=0`);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Repo-wide structural guardrail: no raw HTTP clients outside approved transport modules in skills/, apps/cli/, and services/molty-voice/", () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const walkFiles = (dir: string, out: string[] = []): string[] => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "node_modules" || ent.name === "dist" || ent.name === ".git" || ent.name === "__pycache__" || ent.name === ".venv") continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walkFiles(full, out);
        else out.push(full);
      }
      return out;
    };

    const FORBIDDEN_JS_MODULES = /^(?:node:)?(?:https?|http2|net|tls|undici|node-fetch|axios|got|ws|superagent|cross-fetch|isomorphic-fetch)(?:\/|$)/;
    const scanJsAst = (filename: string, src: string): string[] => {
      const sf = ts.createSourceFile(filename, src, ts.ScriptTarget.Latest, true);
      const hits: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          const spec = node.moduleSpecifier;
          if (spec && ts.isStringLiteral(spec) && FORBIDDEN_JS_MODULES.test(spec.text)) {
            hits.push(`import ${spec.text}`);
          }
        }
        if (ts.isCallExpression(node)) {
          if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            hits.push("dynamic import()");
          }
          if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
            hits.push("require()");
          }
          if (ts.isIdentifier(node.expression) && node.expression.text === "createRequire") {
            const parent = node.parent;
            const isStaticRelativeVendor =
              ts.isCallExpression(parent) &&
              parent.expression === node &&
              parent.arguments.length === 1 &&
              ts.isStringLiteral(parent.arguments[0]) &&
              /^\.\.?\/.+\.(?:js|cjs|json)$/.test(parent.arguments[0].text);
            if (!isStaticRelativeVendor) hits.push("createRequire()");
          }
          if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "getBuiltinModule") {
            hits.push("process.getBuiltinModule()");
          }
        }
        if (ts.isIdentifier(node)) {
          const name = node.text;
          if (name === "fetch" || name === "WebSocket" || name === "XMLHttpRequest") {
            // Skip non-shorthand property keys like `{ fetch: 1 }`, but catch shorthand `{ fetch }` and destructuring `const { fetch: f } = globalThis`.
            const parent = node.parent;
            const isObjLiteralKey = ts.isPropertyAssignment(parent) && parent.name === node;
            if (!isObjLiteralKey) hits.push(`identifier ${name}`);
          }
        }
        if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
          const prop = node.argumentExpression.text;
          if (prop === "fetch" || prop === "WebSocket" || prop === "XMLHttpRequest") {
            hits.push(`element access [${prop}]`);
          }
        }
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          if (/^(?:curl|wget)$/.test(node.text.trim())) {
            hits.push(`exec literal ${node.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return hits;
    };

    const scanGoSource = (src: string): string[] => {
      // Strip block and line comments before structural import & alias analysis.
      const noComments = src
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/\/\/[^\n]*/g, "");
      const hits: string[] = [];
      const httpAliases = new Set<string>();
      let dotHttp = false;
      const singleImpRe = /\bimport\s+(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?"([^"]+)"/g;
      for (const m of noComments.matchAll(singleImpRe)) {
        if (m[2] === "net/http") {
          if (m[1] === ".") dotHttp = true;
          else if (m[1] !== "_") httpAliases.add(m[1] || "http");
        }
      }
      const blockImpRe = /\bimport\s*\(([\s\S]*?)\)/g;
      for (const bm of noComments.matchAll(blockImpRe)) {
        for (const line of bm[1].split("\n")) {
          const lm = /^\s*(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?"([^"]+)"/.exec(line);
          if (lm && lm[2] === "net/http") {
            if (lm[1] === ".") dotHttp = true;
            else if (lm[1] !== "_") httpAliases.add(lm[1] || "http");
          }
        }
      }
      if (dotHttp) hits.push("dot-import net/http");
      for (const alias of httpAliases) {
        const selRe = new RegExp(`\\b${alias}\\.([A-Za-z_][A-Za-z0-9_]*)`, "g");
        for (const sm of noComments.matchAll(selRe)) {
          const member = sm[1];
          if (member !== "Client" && !member.startsWith("Status")) {
            hits.push(`${alias}.${member}`);
          }
        }
      }
      if (/\.Do\s*\(/.test(noComments)) hits.push(".Do()");
      return hits;
    };

    const scanPythonAst = (files: Array<{ label: string; src: string }>): Record<string, string[]> => {
      const pyScript = `
import ast, json, sys
items = json.loads(sys.stdin.read())
FORBIDDEN_MODS = {"urllib", "urllib.request", "urllib.error", "http", "http.client", "requests", "httpx", "aiohttp", "urllib3", "pycurl"}
out = {}
for item in items:
    label, src = item["label"], item["src"]
    hits = []
    tree = ast.parse(src, filename=label)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.name
                if name in FORBIDDEN_MODS or name.startswith(("urllib.request", "http.client", "requests.", "httpx.", "aiohttp.", "urllib3.")):
                    hits.append(f"import {name}")
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if mod in ("urllib.request", "urllib.error", "http.client", "requests", "httpx", "aiohttp", "urllib3", "pycurl") or mod.startswith(("urllib.request.", "http.client.", "requests.", "httpx.", "aiohttp.", "urllib3.")):
                hits.append(f"from {mod} import ...")
            elif mod == "urllib":
                for alias in node.names:
                    if alias.name in ("request", "error", "*"):
                        hits.append(f"from urllib import {alias.name}")
            elif mod == "http":
                for alias in node.names:
                    if alias.name in ("client", "*"):
                        hits.append(f"from http import {alias.name}")
        elif isinstance(node, ast.Call):
            fn = node.func
            if isinstance(fn, ast.Name) and fn.id in ("__import__", "eval", "exec"):
                hits.append(f"dynamic {fn.id}()")
            elif isinstance(fn, ast.Attribute) and fn.attr == "import_module":
                hits.append("importlib.import_module()")
            for arg in node.args:
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str) and arg.value.strip() in ("curl", "wget"):
                    hits.append(f"exec {arg.value}")
                elif isinstance(arg, (ast.List, ast.Tuple)) and arg.elts:
                    first = arg.elts[0]
                    if isinstance(first, ast.Constant) and isinstance(first.value, str) and first.value.strip() in ("curl", "wget"):
                        hits.append(f"exec {first.value}")
    if hits:
        out[label] = hits
print(json.dumps(out))
`;
      const raw = execFileSync("python3", ["-c", pyScript], {
        input: JSON.stringify(files),
        encoding: "utf8",
      });
      return JSON.parse(raw);
    };

    // Self-check structural detectors against synthetic evasion techniques.
    expect(scanJsAst("evasion1.mjs", `const f = fetch; f("https://x.test");`).length).toBeGreaterThan(0);
    expect(scanJsAst("evasion2.mjs", `const { fetch: f } = globalThis; f("https://x.test");`).length).toBeGreaterThan(0);
    expect(scanJsAst("evasion3.mjs", `globalThis["fetch"]("https://x.test");`).length).toBeGreaterThan(0);
    expect(scanJsAst("evasion4.mjs", `const m = "node:" + "http"; const h = await import(m);`).length).toBeGreaterThan(0);
    expect(scanJsAst("evasion5.mjs", `import { createRequire } from "node:module"; const r = createRequire(import.meta.url); r("node:http");`).length).toBeGreaterThan(0);
    expect(scanGoSource(`package p\nimport h "net/http"\nfunc f(){ h.Post("https://x.test", "", nil) }`).length).toBeGreaterThan(0);
    expect(scanGoSource(`package p\nimport . "net/http"\nfunc f(){ Get("https://x.test") }`).length).toBeGreaterThan(0);
    expect(
      Object.keys(
        scanPythonAst([
          { label: "ev1.py", src: "from urllib import request as r\nr.urlopen('https://x.test')\n" },
          { label: "ev2.py", src: "import requests as rq\nrq.post('https://x.test')\n" },
          { label: "ev3.py", src: "import http.client as hc\nhc.HTTPSConnection('x.test')\n" },
          { label: "ev4.py", src: "import importlib\nimportlib.import_module('urllib.request')\n" },
        ]),
      ).sort(),
    ).toEqual(["ev1.py", "ev2.py", "ev3.py", "ev4.py"]);

    // Approved transport modules across all three shipped roots.
    const approvedJsTransports = new Set(["skills/molty/scripts/lib/client.mjs"]);
    const approvedGoTransports = new Set([
      "apps/cli/internal/molty/relay.go",
      "apps/cli/internal/device/client.go",
      "apps/cli/internal/device/harness.go",
    ]);
    const approvedPyRelayTransports = new Set(["services/molty-voice/molty_voice/relay_transport.py"]);
    const approvedPyLocalLlm = new Set([
      "services/molty-voice/molty_voice/opener.py",
      "services/molty-voice/molty_voice/haru.py",
      "services/molty-voice/molty_voice/phone.py",
    ]);

    const shippedRoots = ["skills", "apps/cli", "services/molty-voice"];
    const jsViolations: string[] = [];
    const goViolations: string[] = [];
    const shViolations: string[] = [];
    const pyInputs: Array<{ label: string; src: string }> = [];
    const shellRawHttpRe = /\b(?:curl|wget|nc|ncat|socat)\b|\/dev\/tcp\/|\bfetch\s*\(|\burllib\b|\bhttp\.client\b|\bnode:https?\b/;

    for (const rootName of shippedRoots) {
      for (const full of walkFiles(join(repoRoot, rootName))) {
        const rel = relative(repoRoot, full);
        if (/\.test\.|_test\.go$|\/tests\/|^services\/molty-voice\/tests\/|^apps\/cli\/internal\/testdevice\//.test(rel)) continue;
        if (/\.(?:md|txt|json|yaml|yml|toml|lock|png|jpg|jpeg|gif|webp|wav|svg|ico|swift|service)$/.test(rel) || rel.endsWith("Dockerfile")) continue;
        const src = readFileSync(full, "utf8");
        const firstLine = src.split("\n", 1)[0] || "";
        const isJs = /\.(?:mjs|js|cjs|ts|mts|cts)$/.test(rel) || (firstLine.startsWith("#!") && /\bnode\b/.test(firstLine));
        const isGo = rel.endsWith(".go");
        const isPy = rel.endsWith(".py") || (firstLine.startsWith("#!") && /\bpython/.test(firstLine));
        const isSh = /\.(?:sh|bash|zsh)$/.test(rel) || (firstLine.startsWith("#!") && /\b(?:sh|bash|zsh)\b/.test(firstLine));

        if (isJs) {
          if (approvedJsTransports.has(rel)) continue;
          const hits = scanJsAst(rel, src);
          if (hits.length > 0) jsViolations.push(`${rel} (${hits.join(", ")})`);
        } else if (isGo) {
          if (approvedGoTransports.has(rel)) {
            if (rel.startsWith("apps/cli/internal/device/")) {
              expect(src, `${rel} must not target relay /v1/ endpoints`).not.toMatch(/\/v1\//);
              expect(src, `${rel} must not send Authorization headers`).not.toMatch(/Authorization/);
            }
            continue;
          }
          const hits = scanGoSource(src);
          if (hits.length > 0) goViolations.push(`${rel} (${hits.join(", ")})`);
        } else if (isPy) {
          if (approvedPyRelayTransports.has(rel)) continue;
          if (approvedPyLocalLlm.has(rel)) {
            // Local model clients must never touch relay /v1/ paths, Bearer tokens, or invites.
            expect(src, `${rel} must not target relay /v1/ endpoints`).not.toMatch(/\/v1\//);
            expect(src, `${rel} must not send Authorization headers`).not.toMatch(/Authorization|Bearer/i);
            expect(src, `${rel} must not handle link_code or invites`).not.toMatch(/link_code|mi1\./);
            continue;
          }
          pyInputs.push({ label: rel, src });
        } else if (isSh) {
          const uncommented = src
            .split("\n")
            .filter((ln) => !ln.trim().startsWith("#"))
            .join("\n");
          if (rel === "services/molty-voice/android/prepare.sh") {
            // The one-time Android installer fetches public model and SDK assets.
            expect(uncommented).not.toMatch(/\/v1\/|Authorization|Bearer|link_code|mi1\./i);
            continue;
          }
          if (shellRawHttpRe.test(uncommented)) {
            shViolations.push(rel);
          }
        }
      }
    }

    const pyViolationsMap = pyInputs.length > 0 ? scanPythonAst(pyInputs) : {};
    const pyViolations = Object.entries(pyViolationsMap).map(([f, h]) => `${f} (${h.join(", ")})`);

    expect(jsViolations, `unapproved JS/TS HTTP senders: ${jsViolations.join("; ")}`).toEqual([]);
    expect(goViolations, `unapproved Go HTTP senders: ${goViolations.join("; ")}`).toEqual([]);
    expect(pyViolations, `unapproved Python HTTP senders: ${pyViolations.join("; ")}`).toEqual([]);
    expect(shViolations, `unapproved shell HTTP senders: ${shViolations.join("; ")}`).toEqual([]);
  });

  it("P1 #3, #4 & P2 #7: two-board shell pairing preserves target over link.json, uses saved relay, prints 4-digit code, preserves flag-like talk text, and migrates molty-claude", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "molty-twoboard-test-"));
    const requests: Array<{ method: string; url: string; body: any; auth: string }> = [];
    const boardA = DEVICE;
    const boardB = OTHER_DEV;
    const tokA = `${boardA}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    const tokB = `${boardB}.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;
    let pairCalls = 0;

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const parsed = bodyStr ? JSON.parse(bodyStr) : {};
      requests.push({
        method: req.method || "GET",
        url: req.url || "/",
        body: parsed,
        auth: String(req.headers.authorization || ""),
      });
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/v1/pair") {
        pairCalls++;
        if (pairCalls === 1) {
          res.statusCode = 202;
          res.end(JSON.stringify({ ok: true, status: "pending", pair_id: "p_two_board", code: "4829" }));
          return;
        }
        res.end(JSON.stringify({ ok: true, status: "approved", device_id: parsed.device_id, agent_token: tokB, api_version: 1 }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/talk")) {
        res.end(JSON.stringify({ ok: true, result: { status: "done", heard: "hi", reason: "silence", ms: {} } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: {} }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;
    const customRelay = `http://127.0.0.1:${port}`;

    try {
      const cfgDir = join(tmp, "cfg");
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      // Existing CLI link.json points to Board A on an unreachable relay.
      writeFileSync(
        join(cfgDir, "link.json"),
        JSON.stringify({ relay: "http://127.0.0.1:1", device_id: boardA, agent_token: tokA }),
        { mode: 0o600 },
      );
      // Old shell env has customRelay saved (NO exported MOLTY_RELAY in process env!).
      writeFileSync(join(cfgDir, "env"), `MOLTY_DEVICE=${boardA}\nMOLTY_RELAY=${customRelay}\n`, { mode: 0o600 });

      const shellEnv: NodeJS.ProcessEnv = { ...process.env, MOLTY_CONFIG_DIR: cfgDir };
      delete shellEnv.MOLTY_RELAY;
      delete shellEnv.MOLTY_DEVICE;
      delete shellEnv.MOLTY_TOKEN;
      delete shellEnv.MOLTY_KID;

      // 1. Shell pair Board B: MUST use saved customRelay (not public default), print 4-digit code 4829, and save Board B.
      const pairOut = await execFileAsync(join(SCRIPTS_DIR, "pair.sh"), [boardB, LINK_CODE, "two-board-agent"], { env: shellEnv });
      expect(pairOut.stdout).toContain("4829");
      expect(pairOut.stdout).toContain("paired");
      expect(pairCalls).toBe(2);
      expect(requests[0].url).toBe("/v1/pair");
      expect(requests[0].body.device_id).toBe(boardB);

      // 2. Next shell invocation (talk.sh) MUST address Board B with tokB, NOT Board A from link.json!
      const talkOut = await execFileAsync(join(SCRIPTS_DIR, "talk.sh"), ["hello board B", "--no-listen"], { env: shellEnv });
      expect(talkOut.stdout).toContain("HEARD:");
      const talkReq = requests[requests.length - 1];
      expect(talkReq.url).toBe(`/v1/devices/${boardB}/talk`);
      expect(talkReq.auth).toBe(`Bearer ${tokB}`);
      expect(talkReq.body).toEqual({ say: "hello board B", listen: false });

      // 3. Flag-looking positional speech in talk.sh MUST remain literal speech!
      await execFileAsync(join(SCRIPTS_DIR, "talk.sh"), ["--no-listen"], { env: shellEnv });
      expect(requests[requests.length - 1].body).toEqual({ say: "--no-listen", listen: true });

      await execFileAsync(join(SCRIPTS_DIR, "talk.sh"), ["--unknown-flag", "--no-listen"], { env: shellEnv });
      expect(requests[requests.length - 1].body).toEqual({ say: "--unknown-flag", listen: false });

      // 4. Legacy ~/.config/molty-claude migration when MOLTY_CONFIG_DIR is unset.
      const fakeHome = join(tmp, "home");
      const oldDir = join(fakeHome, ".config", "molty-claude");
      mkdirSync(oldDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(oldDir, "env"), `MOLTY_DEVICE=${boardB}\nMOLTY_RELAY=${customRelay}\n`, { mode: 0o600 });
      writeFileSync(join(oldDir, "token"), tokB, { mode: 0o600 });

      const migEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome };
      delete migEnv.MOLTY_CONFIG_DIR;
      delete migEnv.MOLTY_RELAY;
      delete migEnv.MOLTY_DEVICE;
      delete migEnv.MOLTY_TOKEN;
      delete migEnv.MOLTY_KID;

      const moodOut = await execFileAsync(join(SCRIPTS_DIR, "mood.sh"), ["happy"], { env: migEnv });
      expect(moodOut.stderr).toContain("config copied from");
      expect(readFileSync(join(fakeHome, ".config", "molty", "token"), "utf8")).toBe(tokB);
      expect(readFileSync(join(oldDir, "token"), "utf8")).toBe(tokB); // old dir kept untouched
      expect(requests[requests.length - 1].url).toBe(`/v1/devices/${boardB}/cmd`);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Review 6 fixes: worker central refusal, job-id persistence, MCP unknown token, shell target, read bodies, watcher memory", () => {
  it("P0 #2 + P2 worker/MCP: failed MCP wait, central worker refusals, and unknown MCP tokens persist ZERO synthetic phrases across KV, DO storage, and activity", async () => {
    const { room, kv, privToken, legToken } = await setupPrivateAndLegacyTokens({ webhooksEnabled: true });

    // Build a real WorkerEnv whose DO stub delegates every RPC to the real DeviceRoom and counts handler invocations.
    const spyCalls: string[] = [];
    const doStub = {
      pair: (_id: string, req: any) => { spyCalls.push("pair"); return room.pair(req); },
      command: (_id: string, tok: string, name: string, args: unknown) => { spyCalls.push(`command:${name}`); return room.command(tok, name, args); },
      job: (_id: string, tok: string, job: string, waitMs: number) => { spyCalls.push("job"); return room.job(tok, job, waitMs); },
      revoke: (_id: string, tok: string) => { spyCalls.push("revoke"); return room.revoke(tok); },
      events: (_id: string, tok: string, req: any) => { spyCalls.push("events"); return room.events(tok, req); },
      webhook: (_id: string, tok: string, req: any) => { spyCalls.push("webhook"); return room.webhook(tok, req); },
      talk: (_id: string, tok: string, req: unknown) => { spyCalls.push("talk"); return room.talk(tok, req); },
      ask: (_id: string, tok: string, req: unknown) => { spyCalls.push("ask"); return room.ask(tok, req); },
      updates: (_id: string, tok: string) => { spyCalls.push("updates"); return room.updates(tok); },
      update: (_id: string, tok: string, req: unknown) => { spyCalls.push("update"); return room.update(tok, req); },
      activityLog: (_id: string, tok: string, req: unknown) => { spyCalls.push("activityLog"); return room.activityLog(tok, req); },
      draft: (_id: string, tok: string, req: unknown) => { spyCalls.push("draft"); return room.draft(tok, req); },
      react: (_id: string, tok: string, req: unknown) => { spyCalls.push("react"); return room.react(tok, req); },
      notes: (_id: string, tok: string, req: any) => { spyCalls.push("notes"); return room.notes(tok, req); },
      phrases: (_id: string, tok: string, req: unknown) => { spyCalls.push("phrases"); return room.phrases(tok, req); },
      burnInvite: (_id: string, invId: string) => room.burnInvite(invId),
      tokenInfo: (_id: string, tok: string) => room.tokenInfo(tok),
      fetch: (_req: Request) => { spyCalls.push("do.fetch"); return Promise.resolve(new Response("upgraded", { status: 200 })); },
    };
    const workerEnv = {
      DEVICE: { idFromName: (id: string) => id, get: () => doStub },
      VOICE_PROVIDER: "box",
    } as any;
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const callWorker = (path: string, init: RequestInit = {}) =>
      worker.fetch(new Request(`https://relay.test${path}`, init), workerEnv, ctx);

    const canaryPhrase = "SYNTHETIC_PRIVATE_PHRASE_REVIEW6_CANARY";
    const jobCanaryShort = "CANARYJOBPHRASE99";

    // 1. Failed private MCP molty_wait with unrestricted caller string AND syntactically valid nonexistent job ID.
    const waitBad = await callWorker("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${privToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "molty_wait", arguments: { job: canaryPhrase, timeout_s: 0 } },
      }),
    });
    const waitBadBody = (await waitBad.json()) as any;
    expect(waitBadBody.result.isError).toBe(true);
    expect(waitBadBody.result.structuredContent.error).toBe("not_found");

    const waitValidSyntaxMissing = await callWorker("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${privToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "molty_wait", arguments: { job: `${DEVICE}.j_${jobCanaryShort}`, timeout_s: 0 } },
      }),
    });
    const waitMissingBody = (await waitValidSyntaxMissing.json()) as any;
    expect(waitMissingBody.result.isError).toBe(true);
    expect(waitMissingBody.result.structuredContent.error).toBe("not_found");

    // Also hit room.job directly with unrestricted string and nonexistent valid job ID.
    expect(await room.job(privToken, canaryPhrase, 0)).toMatchObject({ ok: false, error: "not_found" });
    expect(await room.job(privToken, `${DEVICE}.j_${jobCanaryShort}`, 0)).toMatchObject({ ok: false, error: "not_found" });

    // 2. Central worker private refusal BEFORE any route handler or DO room handler runs.
    spyCalls.length = 0;
    const workerRefusals: Array<{ path: string; method: string; body?: unknown; headers?: Record<string, string> }> = [
      { path: `/v1/devices/${DEVICE}/talk`, method: "POST", body: { say: canaryPhrase } },
      { path: `/v1/devices/${DEVICE}/draft`, method: "POST", body: { turn_id: "t1", based_on: 1, opener: canaryPhrase } },
      { path: `/v1/devices/${DEVICE}/react`, method: "POST", body: { turn_id: "t1", mood: "happy" } },
      { path: `/v1/devices/${DEVICE}/phrases`, method: "POST", body: { phrases: [{ id: "p1", text: canaryPhrase }] } },
      { path: "/v1/webhook", method: "PUT", body: { url: "https://example.org/hook", body: canaryPhrase } },
      { path: "/v1/notes", method: "PUT", body: { key: "k", value: canaryPhrase } },
      { path: `/v1/voice?device_id=${DEVICE}`, method: "GET", headers: { upgrade: "websocket" } },
      { path: `/v1/unclassified-route/${canaryPhrase}`, method: "POST", body: { text: canaryPhrase } },
    ];
    for (const tc of workerRefusals) {
      const r = await callWorker(tc.path, {
        method: tc.method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${privToken}`,
          ...(tc.headers ?? {}),
        },
        ...(tc.body !== undefined ? { body: JSON.stringify(tc.body) } : {}),
      });
      expect(r.status, `${tc.method} ${tc.path} must be refused centrally with 409`).toBe(409);
      const j = (await r.json()) as any;
      expect(j.error, `${tc.method} ${tc.path} error`).toBe("private_mode");
    }
    // NONE of the room handlers or DO fetch may have been invoked!
    expect(spyCalls, "central worker refusal must block before any room/DO handler runs").toEqual([]);

    // 3. Unknown / revoked MCP token: discovery shows the anonymous list (it must still find
    // molty_pair to re-pair; listing reveals no content), and every content call is refused.
    const unknownToken = `${DEVICE}.${"Q".repeat(43)}`;
    const unknownListRes = await callWorker("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${unknownToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    const unknownList = (await unknownListRes.json()) as any;
    const anonymousTools = Object.keys(MCP_TOOL_POLICY).sort();
    expect((unknownList.result.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(anonymousTools);

    spyCalls.length = 0;
    const unknownTalkRes = await callWorker("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${unknownToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "molty_talk", arguments: { say: canaryPhrase } },
      }),
    });
    const unknownTalk = (await unknownTalkRes.json()) as any;
    expect(unknownTalk.result.isError).toBe(true);
    expect(unknownTalk.result.structuredContent.error).toBe("unauthorized");
    expect(spyCalls, "unknown MCP token must not reach room talk handler").toEqual([]);

    // Revoke legToken: discovery falls back to the anonymous list, like an unknown token.
    await room.revoke(legToken);
    const revokedListRes = await callWorker("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${legToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }),
    });
    const revokedList = (await revokedListRes.json()) as any;
    expect((revokedList.result.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(anonymousTools);

    // 4. Assert synthetic phrases are absent from EVERY persisted row (KV, DO storage dump, and activity log).
    const allKv = await kv.list("");
    for (const [k, v] of allKv.entries()) {
      const serialized = JSON.stringify({ k, v });
      expect(serialized, `KV key ${k} leaked canaryPhrase`).not.toContain(canaryPhrase);
      expect(serialized, `KV key ${k} leaked jobCanaryShort`).not.toContain(jobCanaryShort);
    }
    const act = await room.activityLog(privToken, {});
    expect(JSON.stringify(act)).not.toContain(canaryPhrase);
    expect(JSON.stringify(act)).not.toContain(jobCanaryShort);
  });

  it("P1 #3: selected shell device is persisted and honored in both directions while preserving private precedence for the same device", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "molty-shell-target-"));
    const requests: Array<{ method: string; url: string; body: any; auth: string }> = [];
    const boardA = DEVICE;
    const boardB = OTHER_DEV;
    const tokAPriv = `${boardA}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    const tokALeg = `${boardA}.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC`;
    const tokBLeg = `${boardB}.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;
    const kidA = "0123456789abcdef";

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? JSON.parse(raw) : {};
      requests.push({
        method: req.method || "GET",
        url: req.url || "/",
        body: parsed,
        auth: String(req.headers.authorization || ""),
      });
      res.setHeader("content-type", "application/json");
      if (req.url === `/v1/devices/${boardB}/ask`) {
        res.end(JSON.stringify({ ok: true, result: { answer: "yes", index: 0 } }));
        return;
      }
      if (req.url === `/v1/devices/${boardB}/talk`) {
        res.end(JSON.stringify({ ok: true, result: { status: "done", heard: "ok", reason: "silence", ms: {} } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: {} }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const relay = `http://127.0.0.1:${(server.address() as any).port}`;

    try {
      const cfgDir = join(tmp, "cfg");
      const env: NodeJS.ProcessEnv = { ...process.env, MOLTY_CONFIG_DIR: cfgDir };
      delete env.MOLTY_RELAY;
      delete env.MOLTY_DEVICE;
      delete env.MOLTY_TOKEN;
      delete env.MOLTY_KID;

      const linkA = {
        v: 1,
        relay,
        device_id: boardA,
        kid: kidA,
        root: Buffer.alloc(32, 7).toString("base64url"),
        name: "priv-a",
        paired_at: "2026-12-06T00:00:00Z",
      };

      // Direction 1: Private A saved, then Legacy B saved -> unqualified resolves Legacy B, NOT Private A.
      savePrivateLink(linkA, tokAPriv, null, { env });
      saveLegacyShellLink(relay, boardB, tokBLeg, { env });

      const t1 = resolveTarget({ env });
      expect(t1.device).toBe(boardB);
      expect(t1.token).toBe(tokBLeg);
      expect(t1.privateLink).toBeNull();

      // ask.sh and talk.sh both target Board B (never Private A!).
      const askB = await execFileAsync(join(SCRIPTS_DIR, "ask.sh"), ["Ship it?", "yes", "no"], { env });
      expect(askB.stdout).toContain("ANSWER: yes");
      expect(requests[requests.length - 1].url).toBe(`/v1/devices/${boardB}/ask`);
      expect(requests[requests.length - 1].auth).toBe(`Bearer ${tokBLeg}`);

      const talkB = await execFileAsync(join(SCRIPTS_DIR, "talk.sh"), ["hello B", "--no-listen"], { env });
      expect(talkB.stdout).toContain("HEARD:");
      expect(requests[requests.length - 1].url).toBe(`/v1/devices/${boardB}/talk`);

      // Direction 2: Now Private A saved again -> unqualified resolves Private A; talk.sh refuses with zero sends.
      savePrivateLink(linkA, tokAPriv, null, { env });
      const t2 = resolveTarget({ env });
      expect(t2.device).toBe(boardA);
      expect(t2.token).toBe(tokAPriv);
      expect(t2.privateLink?.kid).toBe(kidA);

      const beforePrivTalk = requests.length;
      let talkFailed = false;
      try {
        await execFileAsync(join(SCRIPTS_DIR, "talk.sh"), ["should not send", "--no-listen"], { env });
      } catch (e: any) {
        talkFailed = true;
        expect(String(e.stderr || e.message)).toContain("private_mode");
      }
      expect(talkFailed).toBe(true);
      expect(requests.length).toBe(beforePrivTalk);

      // Same-device private precedence: saving legacy shell link for A STILL resolves Private A.
      saveLegacyShellLink(relay, boardA, tokALeg, { env });
      const tSame = resolveTarget({ env });
      expect(tSame.device).toBe(boardA);
      expect(tSame.token).toBe(tokAPriv);
      expect(tSame.privateLink?.kid).toBe(kidA);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P1 #4 & P2 watcher: Node relayJson rejects nonempty GET/HEAD bodies (including non-object JSON) and watch disables inbox buffering", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "molty-readbody-watch-"));
    try {
      const cfgDir = join(tmp, "cfg");
      const env: NodeJS.ProcessEnv = { ...process.env, MOLTY_CONFIG_DIR: cfgDir };
      const privTok = `${DEVICE}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
      const legTok = `${OTHER_DEV}.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;
      const relay = "https://relay.example";
      savePrivateLink(
        {
          v: 1,
          relay,
          device_id: DEVICE,
          kid: "0123456789abcdef",
          root: Buffer.alloc(32, 3).toString("base64url"),
          name: "priv",
          paired_at: "2026-12-06T00:00:00Z",
        },
        privTok,
        null,
        { env },
      );

      let fetchCalls = 0;
      const countingFetch: typeof fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify({ ok: true, events: [{ id: "e1", type: "tap", data: {} }], next: "e1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      // Every nonempty body (object, empty object, string, array, number, bool, null) on GET/HEAD is refused with zero fetch calls.
      const badBodies: unknown[] = [{ text: "CANARY" }, {}, "CANARY", ["CANARY"], 42, true, null];
      for (const method of ["GET", "HEAD"] as const) {
        for (const body of badBodies) {
          await expect(
            relayJson(countingFetch, relay, `/v1/devices/${DEVICE}/events?wait_s=0`, {
              method,
              token: privTok,
              deviceId: DEVICE,
              body,
              env,
            }),
          ).rejects.toMatchObject({ code: "private_guard" });
          await expect(
            relayJson(countingFetch, relay, `/v1/devices/${OTHER_DEV}/events?wait_s=0`, {
              method,
              token: legTok,
              deviceId: OTHER_DEV,
              body,
              env,
            }),
          ).rejects.toMatchObject({ code: "invalid_args" });
        }
      }
      expect(fetchCalls).toBe(0);

      // Watcher memory (P2): bufferInbox: false never accumulates events across polls; default true still does.
      const unbuffered = createSkillSession({ env, fetchImpl: countingFetch, bufferInbox: false });
      for (let i = 0; i < 5; i++) {
        const page = await unbuffered.pollEvents({ waitS: 0 });
        expect(page.events.length).toBe(1);
      }
      expect(unbuffered.inbox.length).toBe(0);

      const buffered = createSkillSession({ env, fetchImpl: countingFetch });
      await buffered.pollEvents({ waitS: 0 });
      await buffered.pollEvents({ waitS: 0 });
      expect(buffered.inbox.length).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
