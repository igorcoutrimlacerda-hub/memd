import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const CLI_PATH = join(REPO_ROOT, "pilot-h/src/cli.ts");
const GATE = "DIGITAR PAPEL E PROBLEMA POR FAVOR";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pilot-h-e2e-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  expect(existsSync(join(REPO_ROOT, ".pilot-h"))).toBe(false);
});

interface RunOptions {
  env?: Record<string, string | undefined>;
  stdin?: string;
}

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  combined: string;
}

function runCli(args: string[], opts: RunOptions = {}): RunResult {
  const env: Record<string, string> = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const result = Bun.spawnSync([process.execPath, "run", CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin !== undefined ? Buffer.from(opts.stdin, "utf8") : undefined,
  });
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  return { exitCode: result.exitCode, stdout, stderr, combined: `${stdout}${stderr}` };
}

function readCurrent(dataDir: string): Buffer {
  return readFileSync(join(dataDir, "current.json"));
}

function readState(dataDir: string): any {
  return JSON.parse(readFileSync(join(dataDir, "current.json"), "utf8"));
}

function readHistory(dataDir: string): Array<Record<string, any>> {
  const historyPath = join(dataDir, "history.jsonl");
  if (!existsSync(historyPath)) return [];
  return readFileSync(historyPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

interface EnvelopeSpec {
  missionId: string;
  operationId: string;
  expectedVersion?: number;
  agentId?: string;
}

function matchEnvelope(spec: EnvelopeSpec): any {
  const version = spec.expectedVersion ?? 0;
  return {
    header: {
      contract_version: "1.0",
      agent_id: spec.agentId ?? "A-PROJETO-H",
      mission_id: spec.missionId,
      task_id: spec.missionId,
      operation_id: spec.operationId,
      cycle_id: 1,
      attempt_id: 1,
      prompt_manifest_id: `pm-${spec.operationId}`,
      expected_state_version: version,
    },
    operation_outcome: "MATCH",
    result: {
      type: "TASK_RESULT",
      schema_version: "1.0",
      summary: "Evidência sintética registrada.",
      payload: {},
    },
    evidence: [
      {
        evidence_id: "EV-E2E-1",
        type: "TEST_RESULT",
        claim: "Evidência sintética registrada.",
        source: "teste sintético e2e",
        epistemic_status: "FACT",
      },
    ],
    verification: {
      checks: [
        {
          check_id: "CHK1",
          criterion_id: "C1",
          method: "AUTOMATED_TEST",
          execution_status: "EXECUTED",
          result: "PASS",
          evidence_refs: ["EV-E2E-1"],
        },
      ],
      limitations: [],
    },
    state_proposal: {
      expected_version: version,
      completed: [],
      pending: [],
      blockers: [],
      checklist_updates: [],
    },
    memory_candidates: [],
    focus_proposal: {
      recommended_focus: "Verificar evidência sintética",
      recommended_strategy: "Teste determinístico",
      recommended_next_action: "Registrar conclusão",
      rationale: "Evidência validada.",
    },
    requests: [],
    control: { recommendation: "CONTINUE", reason: "evidência sintética registrada", halt: null },
  };
}

function failEnvelope(missionId: string, operationId: string): any {
  return {
    header: {
      contract_version: "1.0",
      agent_id: "A-PROJETO-H",
      mission_id: missionId,
      task_id: missionId,
      operation_id: operationId,
      cycle_id: 1,
      attempt_id: 1,
      prompt_manifest_id: `pm-${operationId}`,
      expected_state_version: 0,
    },
    operation_outcome: "MATCH",
    result: {
      type: "TASK_RESULT",
      schema_version: "1.0",
      summary: "Evidência sintética registrada.",
      payload: {},
    },
    evidence: [
      {
        evidence_id: "EV-H-1",
        type: "OBSERVATION",
        claim: "Evidência sintética de encerramento.",
        source: "teste sintético e2e",
        epistemic_status: "FACT",
      },
    ],
    verification: { checks: [], limitations: [] },
    state_proposal: {
      expected_version: 0,
      completed: [],
      pending: [],
      blockers: [],
      checklist_updates: [],
    },
    memory_candidates: [],
    focus_proposal: null,
    requests: [],
    control: {
      recommendation: "HALT",
      reason: "encerramento sintético",
      halt: {
        proposed_outcome: "SUCCESS",
        reason_code: "MISSION_COMPLETED",
        satisfied_criteria: ["C1"],
        unsatisfied_criteria: [],
        evidence_refs: ["EV-H-1"],
        incomplete_deliverables: [],
        unresolved_dependencies: [],
        known_failures: [],
        continuation_recommendations: [],
      },
    },
  };
}

function newMission(dir: string, role: string, problem: string, missionId: string): RunResult {
  return runCli([
    "new",
    "--role",
    role,
    "--problem",
    problem,
    "--mission-id",
    missionId,
    "--data-dir",
    dir,
  ]);
}

function writeEnvelope(dir: string, filename: string, envelope: unknown): string {
  const path = join(dir, filename);
  writeFileSync(path, JSON.stringify(envelope, null, 2), "utf8");
  return path;
}

function applyV0ToV1(dir: string): { proposalId: string; envelopePath: string } {
  const created = newMission(
    dir,
    "Analista de testes",
    "Validar o piloto Projeto H com dados sintéticos",
    "M-E2E-1",
  );
  expect(created.exitCode).toBe(0);

  const envelopePath = writeEnvelope(dir, "envelope-v0.json", matchEnvelope({
    missionId: "M-E2E-1",
    operationId: "op-e2e-1",
    expectedVersion: 0,
  }));
  const proposeRes = runCli(["propose", "--file", envelopePath, "--json", "--data-dir", dir]);
  expect(proposeRes.exitCode).toBe(0);
  const proposal = JSON.parse(proposeRes.stdout) as Record<string, any>;
  expect(proposal.valid).toBe(true);
  const proposalId = proposal.proposalId as string;
  expect(typeof proposalId).toBe("string");

  const applyRes = runCli([
    "apply",
    proposalId,
    "--next-b-description",
    "Registrar conclusão",
    "--next-b-expected",
    "estado v1",
    "--next-b-verify",
    "resume mostra v1",
    "--data-dir",
    dir,
  ]);
  expect(applyRes.exitCode).toBe(0);
  expect(readState(dir).stateVersion).toBe(1);
  return { proposalId, envelopePath };
}

describe("E8 — E2E sintético e isolado do piloto Projeto H (casos 2–5)", () => {
  test("Caso 2 — gate papel/problema pede só o item faltante e cria v0 imediatamente", () => {
    const dir = makeTempDir("pilot-h-e2e-case2-");

    const noArgs = runCli(["new", "--data-dir", dir]);
    expect(noArgs.exitCode).toBe(2);
    expect(noArgs.stdout.trim()).toBe(GATE);
    expect(existsSync(join(dir, "current.json"))).toBe(false);

    const onlyRole = runCli(["new", "--role", "Analista de testes", "--data-dir", dir]);
    expect(onlyRole.exitCode).toBe(2);
    expect(onlyRole.combined).toContain("PROBLEMA");
    expect(onlyRole.combined).not.toContain(GATE);
    expect(existsSync(join(dir, "current.json"))).toBe(false);

    const onlyProblem = runCli([
      "new",
      "--problem",
      "Validar o piloto H com dados sintéticos",
      "--data-dir",
      dir,
    ]);
    expect(onlyProblem.exitCode).toBe(2);
    expect(onlyProblem.combined).toContain("PAPEL");
    expect(onlyProblem.combined).not.toContain(GATE);
    expect(existsSync(join(dir, "current.json"))).toBe(false);

    const created = newMission(
      dir,
      "Analista de testes",
      "Validar o piloto Projeto H com dados sintéticos",
      "M-E2E-1",
    );
    expect(created.exitCode).toBe(0);
    expect(created.stdout).not.toContain(GATE);
    const state = readState(dir);
    expect(state.stateVersion).toBe(0);
    expect(state.missionId).toBe("M-E2E-1");
    expect(state.agentId).toBe("A-PROJETO-H");
    expect(state.phase).toBe("ACTIVE");
    expect(state.role).toBe("Analista de testes");
    expect(state.problem).toBe("Validar o piloto Projeto H com dados sintéticos");
    expect(state.criteria).toHaveLength(1);
    expect(state.criteria[0]).toMatchObject({
      id: "C1",
      mandatory: true,
      status: "OPEN",
      evidenceRefs: [],
    });
  });

  test("Caso 2/3 — render v0, proposta válida aplicada, retomada em nova sessão e estabilidade SC/TC", () => {
    const dir = makeTempDir("pilot-h-e2e-case3-");
    const created = newMission(
      dir,
      "Analista de testes",
      "Validar o piloto Projeto H com dados sintéticos",
      "M-E2E-1",
    );
    expect(created.exitCode).toBe(0);

    // Render v0: identidade/missão presentes, sem placeholders remanescentes.
    const renderV0Res = runCli(["render", "--json", "--data-dir", dir]);
    expect(renderV0Res.exitCode).toBe(0);
    const bundleV0 = JSON.parse(renderV0Res.stdout) as Record<string, string>;
    for (const key of ["systemCanonical", "systemDynamic", "starterCanonical", "starterDynamic"]) {
      expect(typeof bundleV0[key]).toBe("string");
    }
    const allV0 = [
      bundleV0.systemCanonical,
      bundleV0.systemDynamic,
      bundleV0.starterCanonical,
      bundleV0.starterDynamic,
    ].join("\n");
    expect(allV0).toContain("Analista de testes");
    expect(allV0).toContain("Validar o piloto Projeto H com dados sintéticos");
    expect(allV0).toContain("C1");
    expect(allV0).not.toContain("{{");
    expect(allV0).not.toContain("}}");

    const envelopePath = writeEnvelope(dir, "envelope-v0.json", matchEnvelope({
      missionId: "M-E2E-1",
      operationId: "op-e2e-1",
      expectedVersion: 0,
    }));

    // propose não altera o estado oficial (byte-idêntico).
    const beforePropose = readCurrent(dir);
    const proposeRes = runCli(["propose", "--file", envelopePath, "--json", "--data-dir", dir]);
    expect(proposeRes.exitCode).toBe(0);
    const proposal = JSON.parse(proposeRes.stdout) as Record<string, any>;
    expect(proposal.valid).toBe(true);
    expect(proposal.errors).toEqual([]);
    expect(readCurrent(dir).equals(beforePropose)).toBe(true);
    const proposalId = proposal.proposalId as string;
    expect(typeof proposalId).toBe("string");

    const applyRes = runCli([
      "apply",
      proposalId,
      "--next-b-description",
      "Registrar conclusão",
      "--next-b-expected",
      "estado v1",
      "--next-b-verify",
      "resume mostra v1",
      "--data-dir",
      dir,
    ]);
    expect(applyRes.exitCode).toBe(0);
    expect(applyRes.combined).toContain("APLICADO");

    const stateV1 = readState(dir);
    expect(stateV1.stateVersion).toBe(1);
    expect(stateV1.missionId).toBe("M-E2E-1");
    expect(stateV1.role).toBe("Analista de testes");
    expect(stateV1.problem).toBe("Validar o piloto Projeto H com dados sintéticos");
    const c1 = (stateV1.criteria as Array<Record<string, any>>).find((criterion) => criterion.id === "C1");
    expect(c1?.status).toBe("PASS");
    expect(c1?.evidenceRefs).toContain("EV-E2E-1");
    const evidence = (stateV1.evidence as Array<Record<string, any>>).find((ev) => ev.id === "EV-E2E-1");
    expect(evidence).toMatchObject({
      id: "EV-E2E-1",
      kind: "TEST_RESULT",
      source: "teste sintético e2e",
      epistemic: "FACT",
    });
    expect(stateV1.focus.current).toBe("Verificar evidência sintética");
    expect(stateV1.nextB).toMatchObject({
      description: "Registrar conclusão",
      expectedResult: "estado v1",
      verificationMethod: "resume mostra v1",
    });
    const historyV1 = readHistory(dir);
    expect(
      historyV1.some(
        (event) =>
          event.type === "apply.committed" &&
          event.proposalId === proposalId &&
          event.stateVersion === 1,
      ),
    ).toBe(true);

    // Retomada em novo subprocesso (nova sessão): somente leitura.
    const beforeResume = readCurrent(dir);
    const resumeRes = runCli(["resume", "--json", "--data-dir", dir]);
    expect(resumeRes.exitCode).toBe(0);
    const resumed = JSON.parse(resumeRes.stdout) as Record<string, any>;
    expect(resumed.ok).toBe(true);
    expect(resumed.missionId).toBe("M-E2E-1");
    expect(resumed.stateVersion).toBe(1);
    expect(resumed.role).toBe("Analista de testes");
    expect(resumed.problem).toBe("Validar o piloto Projeto H com dados sintéticos");
    expect(resumed.phase).toBe("ACTIVE");
    expect(resumed.focus.current).toBe("Verificar evidência sintética");
    expect(resumed.nextB).toMatchObject({
      description: "Registrar conclusão",
      expectedResult: "estado v1",
      verificationMethod: "resume mostra v1",
    });
    const resumedC1 = (resumed.criteria as Array<Record<string, any>>).find(
      (criterion) => criterion.id === "C1",
    );
    expect(resumedC1?.status).toBe("PASS");
    expect(readCurrent(dir).equals(beforeResume)).toBe(true);

    // SC/TC permanecem estáveis v0→v1; SD/TD refletem o novo estado.
    const renderV1Res = runCli(["render", "--json", "--data-dir", dir]);
    expect(renderV1Res.exitCode).toBe(0);
    const bundleV1 = JSON.parse(renderV1Res.stdout) as Record<string, string>;
    expect(bundleV1.systemCanonical).toBe(bundleV0.systemCanonical);
    expect(bundleV1.starterCanonical).toBe(bundleV0.starterCanonical);
    expect(bundleV1.systemDynamic).not.toBe(bundleV0.systemDynamic);
    expect(bundleV1.starterDynamic).not.toBe(bundleV0.starterDynamic);
    expect(bundleV1.systemDynamic).toContain("State version: 1");
    expect(bundleV1.starterDynamic).toContain("State version: 1");
    expect(bundleV1.starterDynamic).toContain("Verificar evidência sintética");
    expect(readCurrent(dir).equals(beforeResume)).toBe(true);

    // new no mesmo data-dir continua recusando sobrescrever a missão.
    const beforeNew = readCurrent(dir);
    const newAgain = runCli([
      "new",
      "--role",
      "Outro papel",
      "--problem",
      "Outro problema",
      "--mission-id",
      "M-OUTRO",
      "--data-dir",
      dir,
    ]);
    expect(newAgain.exitCode).toBe(1);
    expect(readCurrent(dir).equals(beforeNew)).toBe(true);
    const afterNew = readState(dir);
    expect(afterNew.missionId).toBe("M-E2E-1");
    expect(afterNew.stateVersion).toBe(1);
    expect(afterNew.role).toBe("Analista de testes");
  });

  test("Caso 4 — proposta obsoleta/inválida não vira estado oficial e mantém current.json byte-idêntico", () => {
    const dir = makeTempDir("pilot-h-e2e-case4-");
    const { proposalId } = applyV0ToV1(dir);
    const baseline = readCurrent(dir);

    // (a) Reaplicar a proposta v0 já aplicada → rejeitado por SV06.
    const staleRes = runCli(["apply", proposalId, "--data-dir", dir]);
    expect(staleRes.exitCode).toBe(1);
    expect(staleRes.combined).toContain("SV06");
    expect(readCurrent(dir).equals(baseline)).toBe(true);
    const historyStale = readHistory(dir);
    expect(
      historyStale.some(
        (event) => event.type === "apply.rejected" && event.proposalId === proposalId,
      ),
    ).toBe(true);

    // (b) Envelope com campo extra no topo → armazenado como inválido, apply rejeita.
    const extraEnv = matchEnvelope({
      missionId: "M-E2E-1",
      operationId: "op-e2e-extra",
      expectedVersion: 1,
    });
    extraEnv.grant_admin_permission = true;
    const extraPath = writeEnvelope(dir, "envelope-extra.json", extraEnv);
    const extraProposeRes = runCli(["propose", "--file", extraPath, "--json", "--data-dir", dir]);
    expect(extraProposeRes.exitCode).toBe(0);
    const extraProposal = JSON.parse(extraProposeRes.stdout) as Record<string, any>;
    expect(extraProposal.valid).toBe(false);
    expect((extraProposal.errors as unknown[]).length).toBeGreaterThan(0);
    expect(readCurrent(dir).equals(baseline)).toBe(true);
    const extraProposalId = extraProposal.proposalId as string;

    const extraApplyRes = runCli(["apply", extraProposalId, "--data-dir", dir]);
    expect(extraApplyRes.exitCode).toBe(1);
    expect(extraApplyRes.combined).toContain("REJEITADO");
    expect(extraApplyRes.combined).toContain("grant_admin_permission");
    expect(readCurrent(dir).equals(baseline)).toBe(true);
    const historyExtra = readHistory(dir);
    expect(
      historyExtra.some(
        (event) => event.type === "apply.rejected" && event.proposalId === extraProposalId,
      ),
    ).toBe(true);

    // (c) Check PASS referenciando evidência inexistente → SV09, estado intacto.
    const badRefEnv = matchEnvelope({
      missionId: "M-E2E-1",
      operationId: "op-e2e-badref",
      expectedVersion: 1,
    });
    badRefEnv.evidence = [];
    badRefEnv.verification.checks = [
      {
        check_id: "CHK-BADREF",
        criterion_id: "C1",
        method: "AUTOMATED_TEST",
        execution_status: "EXECUTED",
        result: "PASS",
        evidence_refs: ["EV-NAO-EXISTE"],
      },
    ];
    const badRefPath = writeEnvelope(dir, "envelope-badref.json", badRefEnv);
    const badRefProposeRes = runCli(["propose", "--file", badRefPath, "--json", "--data-dir", dir]);
    expect(badRefProposeRes.exitCode).toBe(0);
    const badRefProposal = JSON.parse(badRefProposeRes.stdout) as Record<string, any>;
    expect(badRefProposal.valid).toBe(false);
    expect(
      (badRefProposal.errors as Array<Record<string, any>>).some((issue) => issue.rule === "SV09"),
    ).toBe(true);
    expect(readCurrent(dir).equals(baseline)).toBe(true);
    const badRefProposalId = badRefProposal.proposalId as string;

    const badRefApplyRes = runCli(["apply", badRefProposalId, "--data-dir", dir]);
    expect(badRefApplyRes.exitCode).toBe(1);
    expect(badRefApplyRes.combined).toContain("SV09");
    expect(readCurrent(dir).equals(baseline)).toBe(true);

    const finalState = readState(dir);
    expect(finalState.stateVersion).toBe(1);
    expect(finalState.missionId).toBe("M-E2E-1");
  });

  test("Caso 5 — encerramento não declara SUCCESS com critério pendente; SUCCESS válido e PARTIAL", () => {
    const dirB = makeTempDir("pilot-h-e2e-case5-b-");
    const createdB = newMission(dirB, "Revisor", "Encerrar com critério pendente", "M-E2E-2");
    expect(createdB.exitCode).toBe(0);
    const initial = readState(dirB);
    expect(initial.criteria[0]).toMatchObject({ id: "C1", mandatory: true, status: "OPEN" });

    // (a) HALT SUCCESS sem check PASS e com C1 pendente → rejeitado (SV10).
    const beforeInvalid = readCurrent(dirB);
    const invalidPath = writeEnvelope(dirB, "halt-invalid.json", failEnvelope("M-E2E-2", "op-e2e-halt-1"));
    const invalidRes = runCli(["halt", "--file", invalidPath, "--data-dir", dirB]);
    expect(invalidRes.exitCode).toBe(1);
    expect(invalidRes.combined).toContain("REJEITADO");
    expect(invalidRes.combined).toMatch(/SV(10|04|08)/);
    expect(readCurrent(dirB).equals(beforeInvalid)).toBe(true);
    const afterInvalid = readState(dirB);
    expect(afterInvalid.stateVersion).toBe(0);
    expect(afterInvalid.phase).toBe("ACTIVE");
    expect(afterInvalid.haltOutcome).toBeNull();

    // (b) Check PASS com execution_status NOT_RUN → rejeitado por SV04.
    const notRunEnv = matchEnvelope({
      missionId: "M-E2E-2",
      operationId: "op-e2e-halt-2",
      expectedVersion: 0,
    });
    notRunEnv.evidence = [
      {
        evidence_id: "EV-H-NR",
        type: "OBSERVATION",
        claim: "Evidência sintética não executada.",
        source: "teste sintético e2e",
        epistemic_status: "FACT",
      },
    ];
    notRunEnv.verification = {
      checks: [
        {
          check_id: "CHK-H-NR",
          criterion_id: "C1",
          method: "AUTOMATED_TEST",
          execution_status: "NOT_RUN",
          result: "PASS",
          evidence_refs: ["EV-H-NR"],
        },
      ],
      limitations: [],
    };
    notRunEnv.state_proposal = {
      expected_version: 0,
      completed: [],
      pending: [],
      blockers: [],
      checklist_updates: [],
    };
    notRunEnv.focus_proposal = null;
    notRunEnv.control = {
      recommendation: "HALT",
      reason: "encerramento sintético",
      halt: {
        proposed_outcome: "SUCCESS",
        reason_code: "MISSION_COMPLETED",
        satisfied_criteria: ["C1"],
        unsatisfied_criteria: [],
        evidence_refs: ["EV-H-NR"],
        incomplete_deliverables: [],
        unresolved_dependencies: [],
        known_failures: [],
        continuation_recommendations: [],
      },
    };
    const beforeNotRun = readCurrent(dirB);
    const notRunPath = writeEnvelope(dirB, "halt-notrun.json", notRunEnv);
    const notRunRes = runCli(["halt", "--file", notRunPath, "--data-dir", dirB]);
    expect(notRunRes.exitCode).toBe(1);
    expect(notRunRes.combined).toContain("REJEITADO");
    expect(notRunRes.combined).toContain("SV04");
    expect(readCurrent(dirB).equals(beforeNotRun)).toBe(true);
    const afterNotRun = readState(dirB);
    expect(afterNotRun.stateVersion).toBe(0);
    expect(afterNotRun.phase).toBe("ACTIVE");
    expect(afterNotRun.haltOutcome).toBeNull();

    // (c) Variante válida: C1 verificado com PASS/EXECUTED + evidência EV-H-2 → DONE.
    const validEnv = matchEnvelope({
      missionId: "M-E2E-2",
      operationId: "op-e2e-halt-3",
      expectedVersion: 0,
    });
    validEnv.evidence = [
      {
        evidence_id: "EV-H-2",
        type: "OBSERVATION",
        claim: "Critério C1 verificado com evidência sintética.",
        source: "teste sintético e2e",
        epistemic_status: "FACT",
      },
    ];
    validEnv.verification = {
      checks: [
        {
          check_id: "CHK-H-2",
          criterion_id: "C1",
          method: "AUTOMATED_TEST",
          execution_status: "EXECUTED",
          result: "PASS",
          evidence_refs: ["EV-H-2"],
        },
      ],
      limitations: [],
    };
    validEnv.state_proposal = {
      expected_version: 0,
      completed: [],
      pending: [],
      blockers: [],
      checklist_updates: [],
    };
    validEnv.focus_proposal = null;
    validEnv.control = {
      recommendation: "HALT",
      reason: "missão concluída com evidência",
      halt: {
        proposed_outcome: "SUCCESS",
        reason_code: "MISSION_COMPLETED",
        satisfied_criteria: ["C1"],
        unsatisfied_criteria: [],
        evidence_refs: ["EV-H-2"],
        incomplete_deliverables: [],
        unresolved_dependencies: [],
        known_failures: [],
        continuation_recommendations: [],
      },
    };
    const validPath = writeEnvelope(dirB, "halt-valid.json", validEnv);
    const validRes = runCli(["halt", "--file", validPath, "--data-dir", dirB]);
    expect(validRes.exitCode).toBe(0);
    expect(validRes.combined).toContain("APLICADO");
    const stateDone = readState(dirB);
    expect(stateDone.phase).toBe("DONE");
    expect(stateDone.haltOutcome).toBe("SUCCESS");
    expect(stateDone.stateVersion).toBe(1);
    const doneC1 = (stateDone.criteria as Array<Record<string, any>>).find(
      (criterion) => criterion.id === "C1",
    );
    expect(doneC1?.status).toBe("PASS");
    expect(doneC1?.evidenceRefs).toContain("EV-H-2");
    expect(
      (stateDone.evidence as Array<Record<string, any>>).some((ev) => ev.id === "EV-H-2"),
    ).toBe(true);

    // (d) HALT PARTIAL com critério insatisfeito em novo data-dir → HALTED.
    const dirC = makeTempDir("pilot-h-e2e-case5-c-");
    const createdC = newMission(dirC, "Revisor", "Encerrar parcialmente com pendência", "M-E2E-3");
    expect(createdC.exitCode).toBe(0);
    const partialEnv = matchEnvelope({
      missionId: "M-E2E-3",
      operationId: "op-e2e-partial-1",
      expectedVersion: 0,
    });
    partialEnv.evidence = [
      {
        evidence_id: "EV-P-1",
        type: "OBSERVATION",
        claim: "Progresso sintético parcial.",
        source: "teste sintético e2e",
        epistemic_status: "FACT",
      },
    ];
    partialEnv.verification = { checks: [], limitations: [] };
    partialEnv.state_proposal = {
      expected_version: 0,
      completed: [],
      pending: ["entrega sintética"],
      blockers: [],
      checklist_updates: [],
    };
    partialEnv.focus_proposal = null;
    partialEnv.control = {
      recommendation: "HALT",
      reason: "encerramento parcial sintético",
      halt: {
        proposed_outcome: "PARTIAL",
        reason_code: "PARTIAL_COMPLETION",
        satisfied_criteria: [],
        unsatisfied_criteria: ["C1"],
        incomplete_deliverables: ["entrega sintética"],
        unresolved_dependencies: [],
        evidence_refs: ["EV-P-1"],
        known_failures: [],
        continuation_recommendations: [],
      },
    };
    const partialPath = writeEnvelope(dirC, "halt-partial.json", partialEnv);
    const partialRes = runCli(["halt", "--file", partialPath, "--data-dir", dirC]);
    expect(partialRes.exitCode).toBe(0);
    const statePartial = readState(dirC);
    expect(statePartial.phase).toBe("HALTED");
    expect(statePartial.haltOutcome).toBe("PARTIAL");
    expect(statePartial.stateVersion).toBe(1);
    expect(statePartial.pending).toEqual(["entrega sintética"]);
  });

  test("Isolamento — nenhum .pilot-h é criado na raiz do repositório", () => {
    expect(existsSync(join(REPO_ROOT, ".pilot-h"))).toBe(false);
  });
});
