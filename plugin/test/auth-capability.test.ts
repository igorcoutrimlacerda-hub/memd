import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemdClient, MemdError } from "../src/client.ts";

interface MockState {
  issueCount: number;
  adminCount: number;
  adminBodies: Array<Record<string, unknown>>;
  rememberCaps: Array<string>;
  ledgerCaps: Array<string>;
  tokens: Set<string>;
  mode: "ok" | "expire_once" | "permission_denied" | "scope_denied" | "revoked";
  expiredOnceUsed: boolean;
}

function newState(): MockState {
  return {
    issueCount: 0,
    adminCount: 0,
    adminBodies: [],
    rememberCaps: [],
    ledgerCaps: [],
    tokens: new Set(),
    mode: "ok",
    expiredOnceUsed: false,
  };
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function startMock(state: MockState): Promise<{ baseUrl: string }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    if (method === "POST" && url.pathname === "/v1/capability/issue") {
      const body = await readBody(req);
      state.issueCount += 1;
      const token = `cap_${state.issueCount}`;
      state.tokens.add(token);
      send(res, 200, {
        ok: true,
        capability: token,
        capabilityID: `cid_${state.issueCount}`,
        expiresAt: Date.now() + 12 * 60 * 60 * 1000,
        permissions: ["memory:write", "evidence:append"],
        kind: "operational",
        sessionID: body.sessionID,
        projectID: body.projectID,
      });
      return;
    }
    if (method === "POST" && url.pathname === "/v1/capability/admin") {
      const body = await readBody(req);
      state.adminCount += 1;
      state.adminBodies.push(body);
      const token = `admin_${state.adminCount}`;
      send(res, 200, {
        ok: true,
        capability: token,
        capabilityID: `adminid_${state.adminCount}`,
        expiresAt: Date.now() + 5 * 60 * 1000,
        permissions: ["ledger:admin"],
        kind: "admin",
        purpose: body.purpose,
      });
      return;
    }
    if (method === "POST" && url.pathname === "/v1/remember") {
      const capability = String(req.headers["x-memd-capability"] ?? "");
      state.rememberCaps.push(capability);
      if (state.mode === "expire_once" && !state.expiredOnceUsed) {
        state.expiredOnceUsed = true;
        send(res, 401, { error: "capability_expirada" });
        return;
      }
      if (state.mode === "permission_denied") {
        send(res, 403, { error: "capability_permissao_negada" });
        return;
      }
      if (state.mode === "scope_denied") {
        send(res, 403, { error: "capability_escopo_invalido" });
        return;
      }
      if (state.mode === "revoked") {
        send(res, 401, { error: "capability_revogada" });
        return;
      }
      if (!state.tokens.has(capability)) {
        send(res, 401, { error: "capability_expirada" });
        return;
      }
      send(res, 200, { ok: true, note: { statement: "ok" } });
      return;
    }
    if (method === "POST" && url.pathname === "/v1/ledger/commit") {
      state.ledgerCaps.push(String(req.headers["x-memd-capability"] ?? ""));
      send(res, 200, { ok: true });
      return;
    }
    send(res, 404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${port}` };
}

function setupClient(baseUrl: string): MemdClient {
  const tmp = mkdtempSync(join(tmpdir(), "memd-plugin-authcap-"));
  const tokenFile = join(tmp, "token");
  writeFileSync(tokenFile, "token-teste");
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  return new MemdClient(baseUrl, tokenFile, 2000);
}

describe("E6 plugin — credenciais e renovação (T6.25/T6.26)", () => {
  test("T6.25 401 capability_expirada reemite operacional e repete uma vez com sucesso (sem admin)", async () => {
    const state = newState();
    const mock = await startMock(state);
    const client = setupClient(mock.baseUrl);
    expect(
      await client.ensureWriterCapability({
        sessionID: "ses_t625",
        agent: "software-engineer",
        projectID: "prj_t625",
      }),
    ).toBe(true);
    expect(state.issueCount).toBe(1);
    state.mode = "expire_once";
    const result = await client.remember({
      project: { id: "prj_t625", directory: "/tmp/prj_t625" },
      sessionID: "ses_t625",
      text: "nota t625",
    });
    expect(result.ok).toBe(true);
    expect(state.issueCount).toBe(2);
    expect(state.rememberCaps).toEqual(["cap_1", "cap_2"]);
    expect(state.adminCount).toBe(0);
  });

  test("T6.26 403 permission/escopo e 401 revogada não renovam nem repetem", async () => {
    const state = newState();
    const mock = await startMock(state);
    const client = setupClient(mock.baseUrl);
    expect(
      await client.ensureWriterCapability({
        sessionID: "ses_t626",
        agent: "software-engineer",
        projectID: "prj_t626",
      }),
    ).toBe(true);
    expect(state.issueCount).toBe(1);

    state.mode = "permission_denied";
    let caught: unknown;
    try {
      await client.remember({
        project: { id: "prj_t626", directory: "/tmp/prj_t626" },
        sessionID: "ses_t626",
        text: "negada",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MemdError);
    expect((caught as MemdError).status).toBe(403);
    expect((caught as MemdError).code).toBe("capability_permissao_negada");
    expect(state.issueCount).toBe(1);
    expect(state.rememberCaps.length).toBe(1);

    state.mode = "scope_denied";
    caught = undefined;
    try {
      await client.remember({
        project: { id: "prj_t626", directory: "/tmp/prj_t626" },
        sessionID: "ses_t626",
        text: "escopo",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MemdError);
    expect((caught as MemdError).status).toBe(403);
    expect((caught as MemdError).code).toBe("capability_escopo_invalido");
    expect(state.issueCount).toBe(1);
    expect(state.rememberCaps.length).toBe(2);

    state.mode = "revoked";
    caught = undefined;
    try {
      await client.remember({
        project: { id: "prj_t626", directory: "/tmp/prj_t626" },
        sessionID: "ses_t626",
        text: "revogada",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MemdError);
    expect((caught as MemdError).status).toBe(401);
    expect((caught as MemdError).code).toBe("capability_revogada");
    expect(state.issueCount).toBe(1);
    expect(state.rememberCaps.length).toBe(3);
  });

  test("admin capability só é emitida explicitamente (confirm + purpose) e usada em rota admin", async () => {
    const state = newState();
    const mock = await startMock(state);
    const client = setupClient(mock.baseUrl);
    await expect(
      client.issueAdminCapability({
        sessionID: "ses_admin",
        projectID: "prj_admin",
        purpose: "ledger_admin",
      } as never),
    ).rejects.toMatchObject({ code: "confirmacao_administrativa_obrigatoria" });
    expect(state.adminCount).toBe(0);
    const admin = await client.issueAdminCapability({
      sessionID: "ses_admin",
      projectID: "prj_admin",
      purpose: "ledger_admin",
      confirmationID: "conf_admin_1",
      operation: "ledger:commit",
      resources: [],
    });
    expect(admin.capability).toBe("admin_1");
    expect(state.adminCount).toBe(1);
    expect(state.adminBodies[0]).toMatchObject({
      projectID: "prj_admin",
      sessionID: "ses_admin",
      agent: "software-engineer",
      purpose: "ledger_admin",
      confirmationID: "conf_admin_1",
      operation: "ledger:commit",
      resources: [],
    });
    await client.commitLedger("prj_admin", false, { sessionID: "ses_admin", confirmationID: "conf_admin_1" });
    expect(state.ledgerCaps).toEqual(["admin_1"]);
    expect(state.adminCount).toBe(1);
  });
});
