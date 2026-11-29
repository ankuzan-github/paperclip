import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { heartbeatService } from "../services/heartbeat.js";
import { readProcessStartedAt } from "../services/hot-restart.js";

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  return check();
}

// Cards (LEA-2235): a run adopted across a hot restart approves its own stage;
// the hand-off stops it. The new server has no child handle for it, so the Stop
// used to stay `requested`, the child kept running, and the task was parked for
// manual reconciliation: every wake of the next participant was skipped.
const support = await getEmbeddedPostgresTestSupport();
(support.supported && process.platform !== "win32" ? describe : describe.skip)("adopted run stopped on hand-off", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const children = new Set<ChildProcess>();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("adopted-reassignment-stop-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterEach(() => {
    for (const child of children) if (child.pid && alive(child.pid)) process.kill(-child.pid, "SIGKILL");
    children.clear();
  });
  afterAll(async () => { await database?.cleanup(); });

  async function seed(options: { recordedStart: (observed: Date) => Date; processHostHash?: string }) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    children.add(child);
    const pid = child.pid!;
    const observedAt = await readProcessStartedAt(pid);
    expect(observedAt).toBeTruthy();
    const observed = new Date(observedAt!);
    const companyId = randomUUID(), implementerId = randomUUID(), reviewerId = randomUUID();
    const issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Adopted stop", defaultResponsibleUserId: "board",
      issuePrefix: "A" + companyId.replaceAll("-", "") });
    await db.insert(agents).values([
      { id: implementerId, companyId, name: "Implementer", role: "engineer", adapterType: "claude_local", status: "running",
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } },
      { id: reviewerId, companyId, name: "Reviewer", role: "engineer", adapterType: "claude_local", status: "idle",
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Hand off after hot restart", status: "in_progress",
      assigneeAgentId: implementerId });
    const startedAt = new Date(Date.now() - 60_000);
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: implementerId, runtimeMode: "legacy", runtimeModeResolvedAt: startedAt,
      status: "running", startedAt, contextSnapshot: { issueId, taskId: issueId },
      processPid: pid, processGroupId: pid, processStartedAt: options.recordedStart(observed),
      processHostHash: options.processHostHash ?? currentProcessSpaceHash(),
      resultJson: { hotRestart: { adopted: true, adoptedAt: new Date().toISOString(), processPid: pid, processGroupId: pid } },
    });
    await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, issueId));
    return { companyId, implementerId, reviewerId, issueId, runId, pid };
  }

  async function stopForReassignment(heartbeat: ReturnType<typeof heartbeatService>, runId: string) {
    return heartbeat.cancelRun(runId, "Cancelled before issue reassignment", {
      errorCode: "issue_reassigned",
      resultJson: { reassignmentStopConfirmed: true, issueMutationStopId: randomUUID() },
      eventMessage: "run cancelled before issue reassignment",
    });
  }

  it("stops the adopted child, acknowledges the Stop and lets the next participant's wake queue", async () => {
    const f = await seed({ recordedStart: observed => observed });
    const heartbeat = heartbeatService(db);

    const cancelled = await stopForReassignment(heartbeat, f.runId);

    expect(await waitUntil(() => !alive(f.pid))).toBe(true);
    expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "issue_reassigned" });
    expect(cancelled!.resultJson).toMatchObject({
      executionCancellation: { state: "acknowledged", proof: "local_process_exit" },
      conversationContinuation: "continue_conversation_v1",
    });
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, f.companyId))).toHaveLength(0);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();

    // The hand-off lands on the reviewer, who is busy, so admission queues the
    // wake without launching a provider.
    await db.update(issues).set({ status: "in_review", assigneeAgentId: f.reviewerId }).where(eq(issues.id, f.issueId));
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.reviewerId, status: "running" });
    const wake = await heartbeat.wakeup(f.reviewerId, { source: "assignment", reason: "issue_assigned",
      triggerDetail: "system", payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_assigned" } });

    expect(wake?.status).toBe("queued");
    expect(await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.reason, "execution_reconciliation_required"),
    ))).toHaveLength(0);
  });

  it("never signals a process that only reuses the recorded PID", async () => {
    // The live process started an hour after the recorded child: the recorded
    // child is gone and this PID (and its group) belongs to someone else.
    const f = await seed({ recordedStart: observed => new Date(observed.getTime() - 3_600_000) });

    const cancelled = await stopForReassignment(heartbeatService(db), f.runId);

    expect(alive(f.pid)).toBe(true);
    expect(cancelled!.resultJson).toMatchObject({
      executionCancellation: { state: "acknowledged", proof: "local_process_exit" },
    });
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, f.companyId))).toHaveLength(0);
  });

  it("leaves the Stop unacknowledged and the process alone when its identity cannot be proven", async () => {
    // Recorded in another PID space: a live PID here says nothing about it.
    const f = await seed({ recordedStart: observed => observed, processHostHash: "0".repeat(32) });

    const cancelled = await stopForReassignment(heartbeatService(db), f.runId);

    expect(alive(f.pid)).toBe(true);
    expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "issue_reassigned" });
    expect(cancelled!.resultJson).toMatchObject({ executionCancellation: { state: "requested" } });
  });
});
