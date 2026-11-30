// Admission for company agents explicitly assigned to the local Claude subscription pilot.
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { agentWakeupRequests, companyMemberships, heartbeatRuns, type agents, type Db } from "@paperclipai/db";

type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;
type Gate = {
  readPolicy(directory: string): {account: string; stopped: boolean; profileDirectory: string};
  checkWindow(directory: string, account: string): {observed: number};
};
const load = createRequire(import.meta.url);
const refreshes = new Map<string, {until: number; pending: Promise<void>}>();

function pilotAgents(setting: string, companyId: string, agentId: string) {
  if (process.env[setting + "_COMPANY_ID"] !== companyId) return null;
  const ids = (process.env[setting + "_AGENT_IDS"] ?? "").split(",").map(id => id.trim()).filter(Boolean);
  return ids.includes(agentId) ? ids : null;
}

function progressOnlyPilot(companyId: string, agentId: string) {
  return pilotAgents("PAPERCLIP_ROOT_PROGRESS", companyId, agentId);
}

export function reservePilot(companyId: string, agentId: string) {
  if (progressOnlyPilot(companyId, agentId)) return null;
  return pilotAgents("PAPERCLIP_ROOT_RESERVE", companyId, agentId);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function configuredProfile(agent: Agent) {
  const entry = record(record(agent.adapterConfig).env).CLAUDE_CONFIG_DIR;
  if (typeof entry === "string") return entry;
  const value = record(entry);
  return value.type === "plain" && typeof value.value === "string" ? value.value : null;
}

function profileAccount(profile: string) {
  return record(JSON.parse(readFileSync(path.join(profile, ".claude.json"), "utf8")).oauthAccount).accountUuid;
}

/** Fetch outside the transaction, so a slow meter cannot hold a database or dispatch lock. */
export async function prepareSubscriptionMeter(agent: Agent, run: Run) {
  if (!reservePilot(run.companyId, run.agentId)) return;
  try {
    const directory = process.env.PAPERCLIP_ARCHIVE_ADMISSION_DIR;
    if (!directory || !path.isAbsolute(directory)) return;
    const gate = load("@paperclipai/adapter-claude-local/archive-reader-gate") as Gate;
    const config = gate.readPolicy(directory);
    const profile = configuredProfile(agent);
    if (typeof profile !== "string" || profile !== config.profileDirectory || !path.isAbsolute(profile)
        || config.stopped !== false || profileAccount(profile) !== config.account) return;
    try { gate.checkWindow(directory, config.account); return; } catch { /* Refresh the meter once per profile. */ }
    const key = JSON.stringify([directory, config.account, profile]);
    const prior = refreshes.get(key);
    if (prior && prior.until > Date.now()) return prior.pending;
    const pending = import("@paperclipai/adapter-claude-local/server").then(api =>
      api.refreshProfileQuota(directory, config.account, profile)).catch(() => {});
    refreshes.set(key, {until: Date.now() + 30000, pending});
    await pending;
  } catch { /* No verified observation leaves automatic work queued. */ }
}

async function ownerRequested(db: Db, run: Run) {
  if (!run.wakeupRequestId || run.retryOfRunId || run.scheduledRetryReason) return false;
  const [owner] = await db.select({id: agentWakeupRequests.id}).from(agentWakeupRequests)
    .innerJoin(companyMemberships, and(eq(companyMemberships.companyId, agentWakeupRequests.companyId),
      eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, agentWakeupRequests.requestedByActorId),
      eq(companyMemberships.status, "active"), eq(companyMemberships.membershipRole, "owner")))
    .where(and(eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
      eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.runId, run.id),
      eq(agentWakeupRequests.source, "on_demand"), eq(agentWakeupRequests.triggerDetail, "manual"),
      eq(agentWakeupRequests.requestedByActorType, "user"),
      sql`${agentWakeupRequests.payload}#>>'{taskRetry,initiatedBy}' is null`));
  return Boolean(owner);
}

/** Recheck the actual window after workspace preparation. Pacing applies once, at claim. */
export async function subscriptionAllowsDispatch(db: Db, agent: Agent, run: Run) {
  if (!reservePilot(run.companyId, run.agentId) || await ownerRequested(db, run)) return true;
  await prepareSubscriptionMeter(agent, run);
  try {
    const dir = process.env.PAPERCLIP_ARCHIVE_ADMISSION_DIR;
    const profile = configuredProfile(agent);
    if (!dir || !path.isAbsolute(dir) || typeof profile !== "string" || !path.isAbsolute(profile)) return false;
    const gate = load("@paperclipai/adapter-claude-local/archive-reader-gate") as Gate;
    const policy = gate.readPolicy(dir);
    if (profile !== policy.profileDirectory || profileAccount(profile) !== policy.account) return false;
    gate.checkWindow(dir, policy.account);
    return true;
  } catch { return false; }
}

// Only durable task outputs count. Console activity, model usage and reading a file do
// not establish progress. Worktree-only changes can be resumed by an explicit owner request.
async function checkTaskProgress(db: Db, run: Run) {
  const issue = run.issueId ?? run.contextSnapshot?.issueId;
  if (typeof issue !== "string") return true;
  const rows = await db.execute<{fingerprint: string}>(sql`
    select md5(jsonb_build_array(
      (select jsonb_agg(jsonb_build_array(d.key, doc.latest_revision_id) order by d.key)
       from issue_documents d join documents doc on d.document_id = doc.id and doc.company_id = d.company_id
       where d.company_id = ${run.companyId} and d.issue_id::text = ${issue}),
      (select jsonb_agg(jsonb_build_array(w.id, w.external_id, w.status, w.review_state, w.url, w.summary)
       order by w.id) from issue_work_products w where w.company_id = ${run.companyId} and w.issue_id::text = ${issue})
    )::text) as fingerprint`);
  const fingerprint = rows[0].fingerprint;
  const last = await db.execute<{status: string; code: string | null; fingerprint: string | null}>(sql`
    select r.status, r.error_code as code,
      (select e.payload->>'fingerprint' from heartbeat_run_events e
        where e.run_id = r.id and e.company_id = r.company_id and e.event_type = 'reserve_task_checkpoint'
        order by e.seq desc limit 1) as fingerprint
    from heartbeat_runs r where r.company_id = ${run.companyId} and r.agent_id = ${run.agentId}
      and coalesce(r.issue_id::text, r.context_snapshot->>'issueId') = ${issue}
      and r.id <> ${run.id} and r.started_at is not null
    order by r.started_at desc, r.id desc limit 2`);
  const failures = new Set(["provider_quota", "claude_transient_upstream", "transient_upstream"]);
  if (last.length === 2 && last.every(row => row.fingerprint === fingerprint &&
      (row.status === "timed_out" || row.status === "interrupted" || (row.status === "failed" && failures.has(row.code ?? ""))))) {
    await db.update(heartbeatRuns).set({resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb)
      || '{"reserveHold":"two_failures_without_saved_progress"}'::jsonb`}).where(and(
      eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued"),
      sql`${heartbeatRuns.resultJson}->>'reserveHold' is distinct from 'two_failures_without_saved_progress'`));
    return false;
  }
  const existing = await db.execute<{found: boolean}>(sql`select exists(select 1 from heartbeat_run_events e
    where e.company_id = ${run.companyId} and e.run_id = ${run.id} and e.event_type = 'reserve_task_checkpoint'
      and e.payload->>'fingerprint' = ${fingerprint}) as found`);
  if (!existing[0].found) await appendHeartbeatRunEvent(db, {companyId: run.companyId, runId: run.id, agentId: run.agentId,
    eventType: "reserve_task_checkpoint", stream: "system", payload: {fingerprint}});
  if (record(run.resultJson).reserveHold) await db.update(heartbeatRuns)
    .set({resultJson: sql`${heartbeatRuns.resultJson} - 'reserveHold'`}).where(and(
      eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued")));
  return true;
}

async function recordMeterHold(db: Db, run: Run, meter: Record<string, unknown>) {
  // Record the first refusal for each reason and window. Repeated redrives should not
  // create new work or a stream of identical events.
  const key = JSON.stringify([meter.reason, meter.resets ?? null]);
  const details = {...meter, key, heldAt: Date.now()};
  const changed = await db.update(heartbeatRuns).set({resultJson: sql`
    coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || jsonb_build_object('reserveMeterHold', ${JSON.stringify(details)}::jsonb)`})
    .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued"),
      sql`${heartbeatRuns.resultJson}#>>'{reserveMeterHold,key}' is distinct from ${key}`)).returning({id: heartbeatRuns.id});
  if (changed.length) await appendHeartbeatRunEvent(db, {companyId: run.companyId, runId: run.id, agentId: run.agentId,
    eventType: "reserve_root_wait", stream: "system", payload: details});
  return false;
}

// Called under the same PostgreSQL transaction that changes queued to running. A denied run
// keeps its original ID, wake and retry budget. Existing queue redrive rechecks it after restart.
export async function subscriptionAllowsClaim(db: Db, agent: Agent, run: Run) {
  const ids = reservePilot(run.companyId, run.agentId);
  if (!ids && !progressOnlyPilot(run.companyId, run.agentId)) return true;
  if (await ownerRequested(db, run)) return true;
  if (!ids) return checkTaskProgress(db, run);

  const profile = configuredProfile(agent);
  const directory = process.env.PAPERCLIP_ARCHIVE_ADMISSION_DIR;
  if (agent.adapterType !== "claude_local" || typeof profile !== "string" || !path.isAbsolute(profile)
      || !directory || !path.isAbsolute(directory)) return recordMeterHold(db, run, {reason: "configuration"});
  const lock = await db.execute<{claimed: boolean}>(sql`select pg_try_advisory_xact_lock(hashtextextended(${"root-reserve:" + run.companyId}, 0)) as claimed`);
  if (!lock[0]?.claimed) return false;
  let observed: number;
  try {
    const gate = load("@paperclipai/adapter-claude-local/archive-reader-gate") as Gate;
    const policy = gate.readPolicy(directory);
    if (policy.stopped !== false) return recordMeterHold(db, run, {reason: "operator_stop"});
    if (!policy.account || policy.profileDirectory !== profile || profileAccount(profile) !== policy.account)
      return recordMeterHold(db, run, {reason: "profile_mismatch"});
    observed = gate.checkWindow(directory, policy.account).observed;
  } catch (error) {
    const meter = record(record(error).meter);
    return recordMeterHold(db, run, meter.reason ? meter : {reason: "meter_unavailable"});
  }

  // At most one automated claim per observation, and at most one every 15 seconds.
  // Include completed runs: quick failures must not start a burst of replacements.
  const recent = await db.execute<{busy: boolean}>(sql`select exists(
    select 1 from heartbeat_run_events e
    where e.company_id = ${run.companyId} and ${inArray(sql`e.agent_id`, ids)}
      and e.event_type = 'reserve_root_grant' and e.created_at >= now() - interval '2 minutes'
      and ((e.payload->>'observation')::bigint >= ${observed}
        or (e.payload->>'grantedAt')::bigint > ${Date.now() - 15000})
  ) as busy`);
  if (recent[0].busy) return false;

  // Prefer ready product work over an archive batch. A product that cannot claim for
  // two minutes (e.g. a blocker) must not starve the archive indefinitely.
  const ordering = await db.execute<{archive: boolean; product: boolean}>(sql`
    with recursive roots as (
      select d.issue_id as id from issue_documents d where d.company_id = ${run.companyId}
        and d.key = 'archive-reader-manifest'
      union
      select i.id from issues i join roots on i.parent_id = roots.id where i.company_id = ${run.companyId}
    ), queued as (
      select r.id, exists(select 1 from roots where roots.id::text =
        coalesce(r.issue_id::text, r.context_snapshot->>'issueId')) as archive
      from heartbeat_runs r where r.company_id = ${run.companyId} and r.status = 'queued'
        and ${inArray(sql`r.agent_id`, ids)}
    ) select exists(select 1 from queued where id = ${run.id} and archive) as archive,
      exists(select 1 from queued where not archive) as product`);
  if (ordering[0]?.archive && ordering[0].product) {
    const previous = record(run.resultJson).reserveProductWaitAt;
    if (typeof previous !== "number") {
      await db.update(heartbeatRuns).set({resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb)
        || jsonb_build_object('reserveProductWaitAt', ${Date.now()}::bigint)`})
        .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.status, "queued")));
      return false;
    }
    if (Date.now() - previous < 120000) return false;
  }
  return await checkTaskProgress(db, run) ? observed : false;
}

export async function recordSubscriptionGrant(db: Db, run: Run, observation: number) {
  await appendHeartbeatRunEvent(db, {companyId: run.companyId, runId: run.id, agentId: run.agentId,
    eventType: "reserve_root_grant", stream: "system", payload: {observation, grantedAt: Date.now()}});
}
