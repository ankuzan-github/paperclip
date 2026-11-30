// Local Claude foreground Agent admission for a single configured subscription.
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

function policy(directory) {
  if (!directory || !path.isAbsolute(directory)) throw Error("Archive admission is not configured.");
  return JSON.parse(fs.readFileSync(path.join(directory, "policy.json"), "utf8"));
}

function checkWindow(directory, account, now = Date.now()) {
  const config = policy(directory);
  if (!account || account !== config.account || config.stopped !== false ||
      !(config.reservePercent >= 0 && config.reservePercent < 100) || !Number.isFinite(config.reservePercent))
    throw Error("Archive paused: account or reserve not configured, or operator stop.");
  const db = new DatabaseSync(path.join(directory, "readers.sqlite"), {readOnly: true});
  try {
    const hold = db.prepare("SELECT until FROM holds WHERE account=?").get(account);
    const sample = db.prepare("SELECT * FROM quota WHERE account=?").get(account);
    const stale = !sample || sample.observed > now || now - sample.observed >= 60000 || now >= sample.resets;
    const reason = (hold && now < hold.until) || sample?.weeklyBlocked ? "provider_hold"
      : stale ? "stale" : sample.remaining <= config.reservePercent ? "reserve" : null;
    if (reason) {
      const meter = {reason, observed: sample?.observed, remaining: sample?.remaining,
        resets: sample?.resets, reserve: config.reservePercent};
      throw Object.assign(Error("Archive paused: reserve reached or quota observation stale."), {meter});
    }
    return {observed: sample.observed};
  } finally {
    db.close();
  }
}

function observe(directory, account, event, now = Date.now()) {
  if (event.type !== "rate_limit_event" || !account || policy(directory).account !== account) return;
  const info = event.rate_limit_info;
  const window = info?.unifiedWindows?.five_hour;
  const weekly = info?.unifiedWindows?.seven_day;
  const weeklyRejected = weekly?.status === "rejected" || weekly?.utilization >= 1;
  if (info?.status === "rejected" || window?.status === "rejected" || weeklyRejected) {
    const ends = [info?.status === "rejected" && info.resetsAt, window?.status === "rejected" && window.resetsAt,
      weeklyRejected && weekly.resetsAt].filter(t => Number.isSafeInteger(t) && t > 0);
    const until = ends.length ? Math.max(...ends) * 1000 : now + 60000;
    if (until > now) transaction(directory, db => db.prepare(
      "INSERT INTO holds VALUES(?,?) ON CONFLICT(account) DO UPDATE SET until=max(holds.until,excluded.until)"
    ).run(account, until));
  }
  if (!Number.isFinite(window?.utilization) || window.utilization < 0 || window.utilization > 1 ||
      !Number.isSafeInteger(window.resetsAt) || window.resetsAt * 1000 <= now) return;
  const remaining = [info.status, window.status].includes("rejected") ? 0 : (1 - window.utilization) * 100;
  const weeklyBlocked = weekly?.status === "rejected" || weekly?.utilization >= 1;
  transaction(directory, db => db.prepare(
    "INSERT INTO quota VALUES(?,?,?,?,?) ON CONFLICT(account) DO UPDATE SET observed=excluded.observed," +
    " remaining=CASE WHEN quota.resets=excluded.resets THEN min(quota.remaining,excluded.remaining) ELSE excluded.remaining END," +
    " resets=excluded.resets, weeklyBlocked=excluded.weeklyBlocked WHERE excluded.resets>=quota.resets AND excluded.observed>=quota.observed"
  ).run(account, now, window.resetsAt * 1000, Math.round(remaining * 1000) / 1000, Number(weeklyBlocked)));
}

function transaction(directory, action) {
  const db = new DatabaseSync(path.join(directory, "readers.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS holds(account TEXT PRIMARY KEY, until INTEGER);"+
      "CREATE TABLE IF NOT EXISTS quota (account TEXT PRIMARY KEY, observed INTEGER, resets INTEGER, remaining REAL, weeklyBlocked INTEGER);"+
      "CREATE TABLE IF NOT EXISTS runners (run TEXT PRIMARY KEY, pgid INTEGER NOT NULL, account TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS leases (run TEXT, call TEXT, batch TEXT NOT NULL, PRIMARY KEY(run,call)); BEGIN IMMEDIATE");
    for (const owner of db.prepare("SELECT run,pgid FROM runners").all()) {
      try {
        process.kill(-owner.pgid, 0);
      } catch (error) {
        if (error.code !== "ESRCH") continue;
        db.prepare("DELETE FROM leases WHERE run=?").run(owner.run);
        db.prepare("DELETE FROM runners WHERE run=?").run(owner.run);
      }
    }
    action(db);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function register(directory, run, group, account) {
  if (!Number.isSafeInteger(group) || group <= 1) throw Error("No verifiable local process group.");
  transaction(directory, db => db.prepare("INSERT INTO runners VALUES(?,?,?)").run(run, group, account));
}

function apply(directory, run, event) {
  const id = event.tool_use_id;
  if (!run || typeof id !== "string" || !id || !["Agent", "Task"].includes(event.tool_name))
    throw Error("Missing archive reader identity.");
  if (event.hook_event_name === "PreToolUse") {
    if (event.tool_input?.run_in_background || event.tool_input?.team_name || event.agent_id)
      throw Error("Only foreground archive readers may run.");
  }
  transaction(directory, db => {
    if (event.hook_event_name === "PostToolUse" || event.hook_event_name === "PostToolUseFailure") {
      // After interruption the foreground reader may still exist. The process-group sweep releases it.
      if (event.hook_event_name === "PostToolUseFailure" && event.is_interrupt) return;
      db.prepare("DELETE FROM leases WHERE run=? AND call=?").run(run, id);
    } else if (event.hook_event_name === "PreToolUse") {
      const runner = db.prepare("SELECT account FROM runners WHERE run=?").get(run);
      if (!runner) throw Error("Archive process group not registered.");
      checkWindow(directory, runner.account);
      const batch = /^Archive batch ([0-9a-f]{64})(?:\r?\n|$)/.exec(event.tool_input?.prompt || "")?.[1];
      if (!batch) throw Error("Start the reader prompt with 'Archive batch <batch from next>'.");
      const existing = db.prepare("SELECT batch FROM leases WHERE run=? AND call=?").get(run, id);
      if (existing?.batch === batch) return;
      if (existing) throw Error("Reader call already belongs to another batch.");
      const leases = db.prepare("SELECT run,batch FROM leases").all();
      if (leases.length >= 2 || leases.some(lease => lease.run !== run || lease.batch !== batch))
        throw Error("Another archive batch or two readers already hold the available slots.");
      db.prepare("INSERT INTO leases VALUES(?,?,?)").run(run, id, batch);
    } else {
      throw Error("Unexpected archive hook event.");
    }
  });
}

module.exports = {apply, checkWindow, register, observe, readPolicy: policy};
if (require.main === module) {
  try {
    apply(process.argv[2], process.argv[3], JSON.parse(fs.readFileSync(0, "utf8")));
  } catch (error) {
    process.stderr.write("Archive reader admission: " + error.message + "\n");
    process.exitCode = 2;
  }
}
