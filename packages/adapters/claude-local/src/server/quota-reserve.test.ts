import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { refreshProfileQuota } from "./quota.js";

it("preserves fractional OAuth percentages and millisecond resets, and retains a weekly hold", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "claude-meter-test-"));
  const account = "meter-test";
  const gate = createRequire(import.meta.url)("../../bin/archive-reader-gate.cjs");
  const reset = new Date(Date.now() + 600000);
  reset.setUTCMilliseconds(123);
  try {
    await writeFile(path.join(root, "policy.json"), JSON.stringify({profileDirectory: root, account, reservePercent: 25, stopped: false}));
    await writeFile(path.join(root, ".claude.json"), JSON.stringify({oauthAccount: {accountUuid: account}}));
    await writeFile(path.join(root, ".credentials.json"), JSON.stringify({claudeAiOauth: {accessToken: "offline-fixture"}}));
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      five_hour: {utilization: 0.8, resets_at: reset.toISOString()},
      seven_day: {utilization: 10, resets_at: reset.toISOString()},
    })));
    vi.stubGlobal("fetch", fetch);
    await refreshProfileQuota(root, account, root);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(() => gate.checkWindow(root, account)).not.toThrow();
    const five_hour = {utilization: 0.1, resetsAt: Math.floor(reset.getTime()/1000)};
    gate.observe(root, account, {type: "rate_limit_event", rate_limit_info: {unifiedWindows: {
      five_hour, seven_day: {...five_hour, utilization: 1},
    }}});
    gate.observe(root, account, {type: "rate_limit_event", rate_limit_info: {unifiedWindows: {five_hour}}});
    expect(() => gate.checkWindow(root, account)).toThrow();
  } finally {
    vi.unstubAllGlobals();
    await rm(root, {force: true, recursive: true});
  }
});
