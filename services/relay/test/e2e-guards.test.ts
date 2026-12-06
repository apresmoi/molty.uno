// Regression suite for Review 4 fixes:
// - Table-driven relay private-token policy (REST, commands, MCP discovery & calls, zero storage/logging)
// - Actual shell wrapper scripts (*.sh) over molty.mjs against a mock HTTP relay
// - Real molty.mjs CLI legacy pair selector propagation & unreadable config dir fail-closed
// - Node strict guard exemption validation
import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import type { RelayBackend } from "../src/core/api.js";
import { COMMANDS } from "../src/core/commands.js";
import {
  COMMAND_POLICY,
  MCP_TOOL_POLICY,
  REST_ROUTE_POLICY,
  SURFACE_CLASSES,
} from "../src/core/private-policy.js";
import { handleRest } from "../src/surfaces/rest.js";
import { TOOLS, handleMcp } from "../src/surfaces/mcp.js";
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
  privatePair,
  relayJson,
  savePrivateLink,
  linkFilePath,
} from "../../../skills/molty/scripts/lib/client.mjs";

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

    // 1. Every REST route in rest.ts (static scan of route matchers + requireRestRoutePolicy calls).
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

    // Static check: every literal "/v1/..." route path matched in rest.ts must correspond to REST_ROUTE_POLICY.
    const literalPaths = new Set<string>();
    for (const m of restSrc.matchAll(/path === "(\/v1\/[^"]+)"/g)) {
      literalPaths.add(m[1]);
    }
    const policyPaths = new Set(Object.keys(REST_ROUTE_POLICY).map((k) => k.split(" ")[1]));
    for (const lp of literalPaths) {
      expect(policyPaths.has(lp), `unclassified literal REST route in rest.ts: ${lp}`).toBe(true);
    }
    // Every requireRestRoutePolicy("...") static string in rest.ts must exist in REST_ROUTE_POLICY.
    for (const m of restSrc.matchAll(/requireRestRoutePolicy\("([^"]+)"\)/g)) {
      expect(REST_ROUTE_POLICY[m[1]], `unclassified requireRestRoutePolicy call: ${m[1]}`).toBeDefined();
    }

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
