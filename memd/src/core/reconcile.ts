import type { Config } from "../config.ts";
import type { JobRow, SlotRow, Store } from "../db.ts";
import { jobRequiresOwner, legacyProjectIDForJob, recoverInterruptedJobs } from "../jobs.ts";
import { jobMatchesSlot } from "./ownership.ts";
import { projectEligibility as eligibilityOf } from "./eligibility.ts";
import { now, randomId } from "../util.ts";

export interface ReconcileSummary {
  scannedSlots: number;
  repairedTurns: number;
  revisionsWithoutJob: number;
  jobsRequeued: number;
  jobsObsolete: number;
  jobsOwnershipDiverged: number;
  jobsInconsistent: number;
  jobsOwnershipMissing: number;
  jobsTerminalFailed: number;
  skippedExcluded: number;
  skippedMissingProject: number;
  pendingOldestAgeMs: number | null;
  revisionsInconsistent: number;
}

function parsePayload(job: Pick<JobRow, "payload">): { slotID?: unknown; revision?: unknown } {
  try {
    const parsed = JSON.parse(job.payload) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { slotID?: unknown; revision?: unknown })
      : {};
  } catch {
    return {};
  }
}

function findExtractJobForSlot(
  store: Store,
  slotID: string,
  revision: string,
  slot?: Pick<SlotRow, "project_id" | "session_id">,
): JobRow | undefined {
  const byDedupe = store.get<JobRow>(
    "SELECT * FROM jobs WHERE kind = 'extract_turn' AND dedupe_key = ? ORDER BY rowid ASC LIMIT 1",
    [`extract_turn:${slotID}:${revision}`],
  );
  if (byDedupe && (!slot || jobMatchesSlot(byDedupe, slot))) return byDedupe;
  const jobs = store.all<JobRow>("SELECT * FROM jobs WHERE kind = 'extract_turn' ORDER BY rowid ASC");
  for (const job of jobs) {
    if (slot && !jobMatchesSlot(job, slot)) continue;
    const payload = parsePayload(job);
    if (payload.slotID !== slotID) continue;
    if (typeof payload.revision === "string" && payload.revision !== revision) continue;
    return job;
  }
  return undefined;
}

function projectEligibility(
  store: Store,
  projectID: string,
  config?: Config,
): "ok" | "missing" | "excluded" {
  const eligibility = eligibilityOf(store, projectID, config);
  if (!eligibility.exists) return "missing";
  if (eligibility.excluded) return "excluded";
  return "ok";
}

function count(store: Store, sql: string, params: Array<string | number | null> = []): number {
  return store.get<{ n: number }>(sql, params)?.n ?? 0;
}

export function reconcileTurnPipeline(store: Store, config: Config = {} as Config, ts = now()): ReconcileSummary {
  const recovery = recoverInterruptedJobs(store, config, ts);
  const summary: ReconcileSummary = {
    scannedSlots: 0,
    repairedTurns: 0,
    revisionsWithoutJob: 0,
    jobsRequeued: recovery.requeued,
    jobsObsolete: 0,
    jobsOwnershipDiverged: 0,
    jobsInconsistent: 0,
    jobsOwnershipMissing: 0,
    jobsTerminalFailed: 0,
    skippedExcluded: 0,
    skippedMissingProject: 0,
    pendingOldestAgeMs: null,
    revisionsInconsistent: 0,
  };

  store.tx(() => {
    // 1) Turnos finalizados sem obrigação persistente.
    const slots = store.all<SlotRow>("SELECT * FROM slots WHERE end_hash IS NOT NULL ORDER BY rowid ASC");
    for (const slot of slots) {
      summary.scannedSlots++;
      const eligibility = projectEligibility(store, slot.project_id, config);
      if (eligibility === "missing") {
        summary.skippedMissingProject++;
        continue;
      }
      if (eligibility === "excluded") {
        summary.skippedExcluded++;
        continue;
      }
      const revision = slot.end_hash as string;
      const revisionRow = store.get<{ id: string; job_id: string | null }>(
        "SELECT id, job_id FROM turn_revisions WHERE slot_id = ? AND revision = ?",
        [slot.id, revision],
      );
      const job = findExtractJobForSlot(store, slot.id, revision, slot);
      if (!revisionRow) {
        const jobID =
          job?.id ??
          store.enqueue({
            kind: "extract_turn",
            projectID: slot.project_id,
            sessionID: slot.session_id || null,
            payload: { slotID: slot.id, revision },
            dedupeKey: `extract_turn:${slot.id}:${revision}`,
          });
        const maxSeq =
          store.get<{ max_seq: number }>(
            "SELECT COALESCE(MAX(revision_seq), 0) AS max_seq FROM turn_revisions WHERE slot_id = ?",
            [slot.id],
          )?.max_seq ?? 0;
        store.run(
          `INSERT INTO turn_revisions(id, slot_id, project_id, session_id, revision, revision_seq, effects_applied, job_id, created_at)
           VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [randomId("trv"), slot.id, slot.project_id, slot.session_id, revision, maxSeq + 1, jobID, ts],
        );
        summary.repairedTurns++;
      } else if (!job) {
        const jobID = store.enqueue({
          kind: "extract_turn",
          projectID: slot.project_id,
          sessionID: slot.session_id || null,
          payload: { slotID: slot.id, revision },
          dedupeKey: `extract_turn:${slot.id}:${revision}`,
        });
        store.run("UPDATE turn_revisions SET job_id = ? WHERE id = ?", [jobID, revisionRow.id]);
        summary.revisionsWithoutJob++;
      } else if (revisionRow.job_id !== job.id) {
        store.run("UPDATE turn_revisions SET job_id = ? WHERE id = ?", [job.id, revisionRow.id]);
        summary.revisionsWithoutJob++;
      }
    }

    // 2) Revisões: limpeza de obsoletas/ponteiros e obrigação da revisão corrente.
    const revisions = store.all<{
      id: string;
      slot_id: string;
      project_id: string;
      session_id: string | null;
      revision: string;
      revision_seq: number;
      job_id: string | null;
    }>("SELECT * FROM turn_revisions ORDER BY slot_id ASC, revision_seq ASC");
    for (const revisionRow of revisions) {
      const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [revisionRow.slot_id]);
      if (!slot) {
        summary.revisionsInconsistent++;
        continue;
      }
      const revisionEligibility = projectEligibility(store, slot.project_id || revisionRow.project_id, config);
      if (revisionEligibility === "missing") {
        summary.skippedMissingProject++;
        continue;
      }
      if (revisionEligibility === "excluded") {
        summary.skippedExcluded++;
        continue;
      }
      if (revisionRow.revision !== slot.end_hash) {
        if (revisionRow.job_id) {
          const job = store.get<JobRow>("SELECT * FROM jobs WHERE id = ?", [revisionRow.job_id]);
          if (job) {
            const payload = parsePayload(job);
            const belongsToRevision =
              payload.slotID === slot.id &&
              (typeof payload.revision !== "string" || payload.revision === revisionRow.revision);
            if (belongsToRevision && job.state === "pendente") {
              const changed = store.run(
                "UPDATE jobs SET state = 'concluido', last_error = 'revisao_obsoleta', updated_at = ? WHERE id = ? AND state = 'pendente'",
                [ts, job.id],
              ).changes;
              if (changed === 1) summary.jobsObsolete++;
            }
          }
          store.run("UPDATE turn_revisions SET job_id = NULL WHERE id = ?", [revisionRow.id]);
        }
        continue;
      }
      const currentJob = findExtractJobForSlot(store, slot.id, revisionRow.revision, slot);
      if (!currentJob) {
        const jobID = store.enqueue({
          kind: "extract_turn",
          projectID: slot.project_id,
          sessionID: slot.session_id || revisionRow.session_id,
          payload: { slotID: slot.id, revision: revisionRow.revision },
          dedupeKey: `extract_turn:${slot.id}:${revisionRow.revision}`,
        });
        store.run("UPDATE turn_revisions SET job_id = ? WHERE id = ?", [jobID, revisionRow.id]);
        summary.revisionsWithoutJob++;
      } else {
        if (revisionRow.job_id !== currentJob.id) {
          store.run("UPDATE turn_revisions SET job_id = ? WHERE id = ?", [currentJob.id, revisionRow.id]);
          summary.revisionsWithoutJob++;
        }
        const expectedDedupe = `extract_turn:${slot.id}:${revisionRow.revision}`;
        if (currentJob.state === "pendente" && currentJob.dedupe_key !== expectedDedupe) {
          try {
            store.run("UPDATE jobs SET dedupe_key = ? WHERE id = ?", [expectedDedupe, currentJob.id]);
          } catch {
            // conflito único com job legado: preserva estado atual
          }
        }
      }
    }

    // 3) Jobs obsoletos/inconsistentes/ownership divergente (somente extract_turn com revision).
    const jobs = store.all<JobRow>(
      "SELECT * FROM jobs WHERE kind = 'extract_turn' AND state IN ('pendente', 'rodando') ORDER BY rowid ASC",
    );
    for (const job of jobs) {
      const payload = parsePayload(job);
      const revision = typeof payload.revision === "string" ? payload.revision : undefined;
      if (!revision) continue;
      const slot = typeof payload.slotID === "string"
        ? store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [payload.slotID])
        : undefined;
      if (slot && !jobMatchesSlot(job, slot)) {
        const changed = store.run(
          "UPDATE jobs SET state = 'falhou', last_error = 'ownership_divergente', updated_at = ? WHERE id = ? AND state IN ('pendente', 'rodando')",
          [ts, job.id],
        ).changes;
        if (changed === 1) summary.jobsOwnershipDiverged++;
        continue;
      }
      const jobProjectID = job.project_id || slot?.project_id || "";
      if (jobProjectID) {
        const jobEligibility = projectEligibility(store, jobProjectID, config);
        if (jobEligibility === "missing") {
          summary.skippedMissingProject++;
          continue;
        }
        if (jobEligibility === "excluded") {
          summary.skippedExcluded++;
          continue;
        }
      }
      if (!slot) {
        const changed = store.run(
          "UPDATE jobs SET state = 'falhou', last_error = 'referencia_inconsistente', updated_at = ? WHERE id = ? AND state IN ('pendente', 'rodando')",
          [ts, job.id],
        ).changes;
        if (changed === 1) summary.jobsInconsistent++;
        continue;
      }
      // T6.21: normaliza jobs legados com dono nulo a partir do slot oficial (sem apagar).
      if (!job.project_id || !job.session_id) {
        store.run(
          `UPDATE jobs SET project_id = CASE WHEN project_id IS NULL OR project_id = '' THEN ? ELSE project_id END,
                           session_id = CASE WHEN session_id IS NULL OR session_id = '' THEN ? ELSE session_id END,
                           updated_at = ?
             WHERE id = ?`,
          [slot.project_id, slot.session_id || null, ts, job.id],
        );
        job.project_id = job.project_id || slot.project_id;
        job.session_id = job.session_id || slot.session_id;
      }
      if ((slot.end_hash ?? "") !== revision) {
        const changed = store.run(
          "UPDATE jobs SET state = 'concluido', last_error = 'revisao_obsoleta', updated_at = ? WHERE id = ? AND state IN ('pendente', 'rodando')",
          [ts, job.id],
        ).changes;
        if (changed === 1) summary.jobsObsolete++;
        store.run("UPDATE turn_revisions SET job_id = NULL WHERE slot_id = ? AND job_id = ?", [slot.id, job.id]);
        continue;
      }
      store.run("UPDATE turn_revisions SET job_id = NULL WHERE slot_id = ? AND job_id = ? AND revision <> ?", [
        slot.id,
        job.id,
        revision,
      ]);
    }

    // Jobs que exigem dono e não têm proprietário identificável não podem ser processados.
    const ownerless = store.all<JobRow>(
      "SELECT * FROM jobs WHERE state IN ('pendente','rodando') AND (project_id IS NULL OR project_id = '') ORDER BY rowid ASC",
    );
    for (const job of ownerless) {
      if (!jobRequiresOwner(job.kind)) continue;
      if (legacyProjectIDForJob(store, job)) continue;
      const changed = store.run(
        `UPDATE jobs SET state = 'falhou', last_error = 'ownership_ausente', outcome = 'descartado',
                  discard_reason = 'ownership_ausente', updated_at = ? WHERE id = ? AND state IN ('pendente','rodando')`,
        [ts, job.id],
      ).changes;
      if (changed === 1) {
        summary.jobsOwnershipMissing++;
        store.run(
          "INSERT INTO discard_log(id, project_id, session_id, ts, reason, payload) VALUES(?, ?, ?, ?, 'job_sem_owner', ?)",
          [randomId("disc"), job.project_id, job.session_id, ts, JSON.stringify({ kind: job.kind, error: "ownership_ausente" })],
        );
      }
    }

    summary.jobsTerminalFailed = count(store, "SELECT COUNT(*) AS n FROM jobs WHERE state = 'falhou'");
    const oldest = store.get<{ created_at: number | null }>(
      "SELECT MIN(created_at) AS created_at FROM jobs WHERE state = 'pendente'",
    );
    summary.pendingOldestAgeMs =
      typeof oldest?.created_at === "number" ? Math.max(0, ts - oldest.created_at) : null;

    const prev = store.metaJson<Record<string, unknown>>("pipeline_metrics", {});
    const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    store.metaSetJson("pipeline_metrics", {
      jobsRecovered: num(prev.jobsRecovered) + recovery.requeued + recovery.failed,
      jobsObsolete: num(prev.jobsObsolete) + summary.jobsObsolete,
      jobsOwnershipMissing: num(prev.jobsOwnershipMissing) + summary.jobsOwnershipMissing,
      ownershipDivergences: num(prev.ownershipDivergences) + summary.jobsOwnershipDiverged,
      // Contagem viva (não cumulativa): reconciliar repetidamente não infla.
      revisionsInconsistent: summary.revisionsInconsistent,
      auxResultsDiscarded: count(store, "SELECT COUNT(*) AS n FROM model_calls WHERE kind = 'aux' AND applied = 0"),
      lastReconcileAt: ts,
      lastSummary: { ...summary },
    });
  });

  return summary;
}

export interface PipelineDiagnostics {
  eligibleTurnsWithoutProcessing: number;
  jobsRecovered: number;
  jobsObsolete: number;
  jobsTerminalFailed: number;
  jobsOwnershipMissing: number;
  jobsDiscarded: number;
  jobsSuspended: number;
  ownershipDivergences: number;
  revisionsInconsistent: number;
  auxResultsDiscarded: number;
  oldestPendingJobAgeMs: number | null;
  lastReconcileAt: number | null;
}

export function pipelineDiagnostics(store: Store, config?: Config): PipelineDiagnostics {
  const metrics = store.metaJson<Record<string, unknown>>("pipeline_metrics", {});
  const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

  let eligibleTurnsWithoutProcessing = 0;
  const slots = store.all<SlotRow>("SELECT * FROM slots WHERE end_hash IS NOT NULL");
  for (const slot of slots) {
    if (projectEligibility(store, slot.project_id, config) !== "ok") continue;
    const revision = slot.end_hash as string;
    const revisionRow = store.get<{ id: string }>(
      "SELECT id FROM turn_revisions WHERE slot_id = ? AND revision = ?",
      [slot.id, revision],
    );
    const job = findExtractJobForSlot(store, slot.id, revision, slot);
    if (!revisionRow || !job) eligibleTurnsWithoutProcessing++;
  }

  let liveRevisionsInconsistent = 0;
  for (const revisionRow of store.all<{ slot_id: string }>("SELECT slot_id FROM turn_revisions")) {
    if (!store.get<{ id: string }>("SELECT id FROM slots WHERE id = ?", [revisionRow.slot_id])) {
      liveRevisionsInconsistent++;
    }
  }
  let liveOwnershipDivergences = 0;
  for (const job of store.all<JobRow>(
    "SELECT * FROM jobs WHERE kind = 'extract_turn' AND state IN ('pendente', 'rodando')",
  )) {
    const payload = parsePayload(job);
    if (typeof payload.slotID !== "string") continue;
    const slot = store.get<SlotRow>("SELECT * FROM slots WHERE id = ?", [payload.slotID]);
    if (slot && !jobMatchesSlot(job, slot)) liveOwnershipDivergences++;
  }

  const oldest = store.get<{ created_at: number | null }>(
    "SELECT MIN(created_at) AS created_at FROM jobs WHERE state = 'pendente'",
  );
  const ts = now();
  return {
    eligibleTurnsWithoutProcessing,
    jobsRecovered: num(metrics.jobsRecovered),
    jobsObsolete: num(metrics.jobsObsolete),
    jobsTerminalFailed: count(store, "SELECT COUNT(*) AS n FROM jobs WHERE state = 'falhou'"),
    jobsOwnershipMissing: num(metrics.jobsOwnershipMissing),
    jobsDiscarded: count(store, "SELECT COUNT(*) AS n FROM jobs WHERE outcome = 'descartado'"),
    jobsSuspended: count(store, "SELECT COUNT(*) AS n FROM jobs WHERE outcome = 'suspenso'"),
    ownershipDivergences: Math.max(num(metrics.ownershipDivergences), liveOwnershipDivergences),
    // Contagem viva das revisões órfãs (não soma acumulada).
    revisionsInconsistent: liveRevisionsInconsistent,
    auxResultsDiscarded: count(
      store,
      "SELECT COUNT(*) AS n FROM model_calls WHERE kind = 'aux' AND applied = 0",
    ),
    oldestPendingJobAgeMs: typeof oldest?.created_at === "number" ? Math.max(0, ts - oldest.created_at) : null,
    lastReconcileAt: typeof metrics.lastReconcileAt === "number" ? metrics.lastReconcileAt : null,
  };
}
