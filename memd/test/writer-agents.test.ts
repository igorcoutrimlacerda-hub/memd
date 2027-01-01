import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_WRITER_AGENTS,
  defaultConfig,
  normalizeWriterAgents,
} from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createApi } from "../src/http.ts";
import {
  createAdminConfirmation,
  isAdminAgent,
  isWriterAgent,
  issueAdminCapability,
  issueWriteCapability,
  verifyWriteCapability,
} from "../src/auth.ts";

interface ApiHarness {
  tmp: string;
  store: Store;
  project: { id: string; directory: string };
  post: (path: string, body: unknown, extra?: Record<string, string>) => Promise<Response>;
  close: () => Promise<void>;
}

async function startApi(writerAgents?: string[]): Promise<ApiHarness> {
  const tmp = mkdtempSync(join(tmpdir(), "memoria-writer-agents-"));
  const config = defaultConfig();
  if (writerAgents !== undefined) config.writerAgents = writerAgents;
  config.tokenFile = join(tmp, "token");
  config.embeddings = { ...config.embeddings, mode: "off" };
  const store = new Store(":memory:");
  const server = createApi({ store, config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const token = readFileSync(config.tokenFile, "utf8").trim();
  const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
      body: JSON.stringify(body),
    });
  return {
    tmp,
    store,
    project: { id: "prj_writer_agents", directory: join(tmp, "projeto") },
    post,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe("P3 memd — allow-list writerAgents para capability operacional", () => {
  test("config default e normalização preservam ['software-engineer']", () => {
    const config = defaultConfig();
    expect(config.writerAgents).toEqual(["software-engineer"]);
    expect([...DEFAULT_WRITER_AGENTS]).toEqual(["software-engineer"]);
    expect(normalizeWriterAgents(undefined)).toEqual(["software-engineer"]);
    expect(normalizeWriterAgents([])).toEqual(["software-engineer"]);
    expect(normalizeWriterAgents(["", "   "])).toEqual(["software-engineer"]);
    expect(normalizeWriterAgents(" nico , software-engineer , nico , ")).toEqual(["nico", "software-engineer"]);

    expect(isWriterAgent("software-engineer")).toBe(true);
    expect(isWriterAgent("nico")).toBe(false);
    expect(isWriterAgent("builder")).toBe(false);
    expect(isWriterAgent("software-engineer-worker")).toBe(false);
    expect(isWriterAgent(null)).toBe(false);
    expect(isWriterAgent("software-engineer", [])).toBe(true);
    expect(isWriterAgent("nico", ["software-engineer", "nico"])).toBe(true);
    expect(isAdminAgent("nico")).toBe(false);
    expect(isAdminAgent("software-engineer")).toBe(true);
  });

  test("default rejeita nico e builder e mantém software-engineer inalterado", async () => {
    const api = await startApi();
    try {
      for (const agent of ["nico", "builder", "build", "software-engineer-worker"]) {
        const denied = await api.post("/v1/capability/issue", {
          sessionID: `ses_${agent}`,
          agent,
          projectID: api.project.id,
        });
        expect(denied.status).toBe(403);
        expect(((await denied.json()) as { error?: string }).error).toBe("agente_sem_permissao_escrita");
      }

      const issued = await api.post("/v1/capability/issue", {
        sessionID: "ses_se",
        agent: "software-engineer",
        projectID: api.project.id,
      });
      expect(issued.status).toBe(200);
      const body = (await issued.json()) as { capability: string; permissions?: string[]; kind?: string };
      expect(body.permissions).toEqual(expect.arrayContaining(["memory:write", "evidence:append"]));
      expect(body.kind).toBe("operational");
      const capability = verifyWriteCapability(body.capability, { store: api.store });
      expect(capability?.agent).toBe("software-engineer");
      const row = api.store.get<{ agent: string }>(
        "SELECT agent FROM capabilities WHERE session_id = ? AND kind = 'operational'",
        ["ses_se"],
      );
      expect(row?.agent).toBe("software-engineer");

      const saved = await api.post(
        "/v1/remember",
        { project: api.project, sessionID: "ses_se", text: "Nota do software-engineer inalterada" },
        { "x-memd-capability": body.capability, "x-memd-agent": "software-engineer" },
      );
      expect(saved.status).toBe(200);

      // Direto (sem HTTP) o default também bloqueia nico.
      const direct = issueWriteCapability({ sessionID: "ses_nico", agent: "nico", projectID: api.project.id });
      expect(direct.ok).toBe(false);
      if (!direct.ok) expect(direct.error).toBe("agente_sem_permissao_escrita");
    } finally {
      await api.close();
    }
  });

  test("com writerAgents incluindo nico, sessão primária nico recebe capability com agent real e escreve", async () => {
    const api = await startApi(["software-engineer", "nico"]);
    try {
      const issued = await api.post("/v1/capability/issue", {
        sessionID: "ses_nico",
        agent: "nico",
        projectID: api.project.id,
      });
      expect(issued.status).toBe(200);
      const body = (await issued.json()) as {
        capability: string;
        permissions?: string[];
        kind?: string;
        capabilityID?: string;
      };
      expect(body.kind).toBe("operational");
      expect(body.permissions).toEqual(expect.arrayContaining(["memory:write", "evidence:append"]));
      expect(body.permissions).not.toContain("ledger:admin");
      expect(body.permissions).not.toContain("notes:purge");
      expect(body.permissions).not.toContain("backup:create");

      const capability = verifyWriteCapability(body.capability, { store: api.store });
      expect(capability?.agent).toBe("nico");
      expect(capability?.kind).toBe("operational");
      const row = api.store.get<{ agent: string }>(
        "SELECT agent FROM capabilities WHERE session_id = ? AND kind = 'operational'",
        ["ses_nico"],
      );
      expect(row?.agent).toBe("nico");

      const headers = { "x-memd-capability": body.capability, "x-memd-agent": "nico" };
      const remembered = await api.post(
        "/v1/remember",
        { project: api.project, sessionID: "ses_nico", text: "Nota escrita pelo nico primário" },
        headers,
      );
      expect(remembered.status).toBe(200);
      const rememberedBody = (await remembered.json()) as { note?: { statement?: string } };
      expect(rememberedBody.note?.statement).toContain("nico primário");

      const evidence = await api.post(
        "/v1/evidence",
        {
          project: api.project,
          sessionID: "ses_nico",
          tool: "memory_remember",
          status: "completed",
          input: { text: "Nota escrita pelo nico primário" },
          output: { ok: true },
        },
        headers,
      );
      expect(evidence.status).toBe(200);

      // software-engineer continua inalterado com a allow-list ampliada.
      const seIssued = await api.post("/v1/capability/issue", {
        sessionID: "ses_se2",
        agent: "software-engineer",
        projectID: api.project.id,
      });
      expect(seIssued.status).toBe(200);
      const seBody = (await seIssued.json()) as { capability: string };
      expect(verifyWriteCapability(seBody.capability, { store: api.store })?.agent).toBe("software-engineer");

      // builder continua bloqueado mesmo com a allow-list ampliada.
      const builderDenied = await api.post("/v1/capability/issue", {
        sessionID: "ses_builder2",
        agent: "builder",
        projectID: api.project.id,
      });
      expect(builderDenied.status).toBe(403);
      const directBuilder = issueWriteCapability({
        sessionID: "ses_builder2",
        agent: "builder",
        projectID: api.project.id,
        writerAgents: ["software-engineer", "nico"],
      });
      expect(directBuilder.ok).toBe(false);
    } finally {
      await api.close();
    }
  });

  test("subagente nico (parentID) é sempre rejeitado, mesmo com nico na allow-list", async () => {
    const api = await startApi(["software-engineer", "nico"]);
    try {
      const sub = await api.post("/v1/capability/issue", {
        sessionID: "ses_nico_sub",
        agent: "nico",
        projectID: api.project.id,
        parentID: "ses_parent",
      });
      expect(sub.status).toBe(403);
      expect(((await sub.json()) as { error?: string }).error).toBe("subagente_sem_escrita");

      const direct = issueWriteCapability({
        sessionID: "ses_nico_sub",
        agent: "nico",
        projectID: api.project.id,
        parentID: "ses_parent",
        writerAgents: ["software-engineer", "nico"],
      });
      expect(direct.ok).toBe(false);
      if (!direct.ok) expect(direct.error).toBe("subagente_sem_escrita");

      // Nem software-engineer subagente passa.
      const seSub = await api.post("/v1/capability/issue", {
        sessionID: "ses_se_sub",
        agent: "software-engineer",
        projectID: api.project.id,
        parentID: "ses_parent",
      });
      expect(seSub.status).toBe(403);
    } finally {
      await api.close();
    }
  });

  test("capabilities admin continuam restritas ao software-engineer mesmo com nico na allow-list", async () => {
    const api = await startApi(["software-engineer", "nico"]);
    try {
      const adminNico = await api.post("/v1/capability/admin", {
        projectID: api.project.id,
        sessionID: "ses_admin_nico",
        agent: "nico",
        purpose: "ledger_admin",
        confirmationID: "conf_inexistente",
        operation: "ledger:commit",
        resources: [],
      });
      expect(adminNico.status).toBe(403);
      expect(((await adminNico.json()) as { error?: string }).error).toBe("agente_sem_permissao_escrita");

      // Direto: confirmação válida não libera admin para nico.
      api.store.run("INSERT INTO sessions(id, project_id, directory, created_at) VALUES(?, ?, ?, ?)", [
        "ses_admin_nico",
        api.project.id,
        join(api.tmp, "ses_admin_nico"),
        Date.now(),
      ]);
      const confirmation = createAdminConfirmation({
        store: api.store,
        projectID: api.project.id,
        sessionID: "ses_admin_nico",
        purpose: "ledger_admin",
        operation: "ledger:commit",
        resources: [],
      });
      expect(confirmation.ok).toBe(true);
      if (!confirmation.ok) return;

      const denied = issueAdminCapability({
        projectID: api.project.id,
        sessionID: "ses_admin_nico",
        agent: "nico",
        purpose: "ledger_admin",
        confirmationID: confirmation.confirmation.id,
        operation: "ledger:commit",
        resources: [],
        store: api.store,
      });
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.error).toBe("agente_sem_permissao_escrita");

      const allowed = issueAdminCapability({
        projectID: api.project.id,
        sessionID: "ses_admin_nico",
        agent: "software-engineer",
        purpose: "ledger_admin",
        confirmationID: confirmation.confirmation.id,
        operation: "ledger:commit",
        resources: [],
        store: api.store,
      });
      expect(allowed.ok).toBe(true);
      if (allowed.ok) {
        const adminCap = verifyWriteCapability(allowed.capability, { store: api.store });
        expect(adminCap?.kind).toBe("admin");
        expect(adminCap?.agent).toBe("software-engineer");
      }
    } finally {
      await api.close();
    }
  });
});
