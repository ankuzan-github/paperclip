import {
  asString,
  parseObject,
  parseJson,
} from "@paperclipai/adapter-utils/server-utils";

const CODEX_TRANSIENT_UPSTREAM_RE =
  /(?:we(?:'|’)re\s+currently\s+experiencing\s+high\s+demand|temporary\s+errors|rate[-\s]?limit(?:ed)?|too\s+many\s+requests|\b429\b|server\s+overloaded|service\s+unavailable|try\s+again\s+later)/i;
const CODEX_REMOTE_COMPACTION_RE = /remote\s+compact\s+task/i;
// Codex varies the text between the limit and the reset clock (model switch,
// plan upgrade with URLs); only the clock tells the scheduler when to retry.
const CODEX_USAGE_LIMIT_RE =
  /(?:you(?:'|’)ve hit your usage limit|usage limit (?:reached|exceeded))\b[^\n]*?\btry again at\s+([^.!\n]+)(?:[.!]|\n|$)/i;
const CODEX_PROVIDER_QUOTA_RE =
  /(?:you(?:'|’)ve hit your usage limit|usage limit|model (?:is )?at capacity|at capacity for this model|capacity limit)/i;
const CODEX_REFRESH_TOKEN_REUSED_RE =
  /(?:refresh[_\s-]?token[_\s-]?reused|refresh token (?:has )?already been used|token reuse detected)/i;
const CODEX_REFRESH_TOKEN_EXPIRED_RE =
  /(?:refresh[_\s-]?token[_\s-]?expired|refresh token (?:has )?expired|expired refresh token)/i;
const CODEX_REFRESH_TOKEN_INVALIDATED_RE =
  /(?:refresh[_\s-]?token[_\s-]?(?:invalidated|revoked|invalid)|refresh token (?:has been )?(?:invalidated|revoked|invalid)|invalid refresh token|missing bearer)/i;
const CODEX_OAUTH_INVALID_GRANT_RE = /\binvalid_grant\b/i;
const CODEX_CONTEXTUAL_REFRESH_AUTH_INVALIDATED_RE =
  /(?:(?:oauth|refresh|access[_\s-]?token|bearer|credential).{0,80}(?:\b401\b|unauthori[sz]ed|\binvalid[\s-]grant\b)|(?:\b401\b|unauthori[sz]ed|\binvalid[\s-]grant\b).{0,80}(?:oauth|refresh|access[_\s-]?token|bearer|credential))/i;

export type CodexAuthRefreshFailureClass =
  | "refresh_token_reused"
  | "refresh_token_expired"
  | "refresh_token_invalidated";

export function parseCodexJsonl(stdout: string) {
  return createCodexJsonlParser()(stdout);
}

/** Consume complete JSONL records once, retaining protocol accounting state. */
export function createCodexJsonlParser() {
  let sessionId: string | null = null;
  let finalMessage: string | null = null;
  let errorMessage: string | null = null;
  let sawProtocolEvent = false;
  let sawProtocolTerminalEvent = false;
  let usageReported = false;
  let usageComplete = false;
  const usage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
  };

  return (stdout: string) => {
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;

      const event = parseJson(line);
      if (!event) continue;

      const type = asString(event.type, "");
      if (type) sawProtocolEvent = true;
      if (type === "error" || type === "turn.completed" || type === "turn.failed") {
        sawProtocolTerminalEvent = true;
        const reported = parseObject(event.usage);
        const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
        const cached = reported.cached_input_tokens ?? 0;
        usageComplete = validCount(reported.input_tokens) && validCount(reported.output_tokens)
          && validCount(cached) && cached <= reported.input_tokens;
        if (usageComplete) {
          usage.inputTokens = reported.input_tokens as number;
          usage.cachedInputTokens = cached as number;
          usage.outputTokens = reported.output_tokens as number;
          usageReported = true;
        }
      }
      if (type === "turn.started") usageComplete = false;
      if (type === "thread.started") {
        sessionId = asString(event.thread_id, sessionId ?? "") || sessionId;
        continue;
      }

      if (type === "error") {
        const msg = asString(event.message, "").trim();
        if (msg) errorMessage = msg;
        continue;
      }

      if (type === "item.completed") {
        const item = parseObject(event.item);
        if (item.type === "error") {
          const message = asString(item.message, "").trim();
          if (message) errorMessage = message;
        }
        if (asString(item.type, "") === "agent_message") {
          const text = asString(item.text, "");
          if (text) finalMessage = text;
        }
        continue;
      }

      if (type === "turn.failed") {
        const err = parseObject(event.error);
        const msg = asString(err.message, "").trim();
        if (msg) errorMessage = msg;
      }
    }

    return {
      sessionId,
      summary: finalMessage?.trim() ?? "",
      // Codex includes cache hits in input_tokens; Paperclip stores them separately.
      usage: { ...usage, inputTokens: Math.max(0, usage.inputTokens - usage.cachedInputTokens) },
      usageBasis: "per_run" as const,
      errorMessage,
      sawProtocolEvent,
      sawProtocolTerminalEvent,
      usageReported,
      usageComplete,
    };
  };
}

/**
 * Structural crash detection: the codex CLI can only report an agent-level
 * failure through the JSONL protocol (an `error` event, `turn.failed`, or a
 * finished `turn.completed` followed by a nonzero exit). A nonzero exit after
 * the protocol stream started but before any terminal event means the process
 * died out from under the agent (MCP transport crash, worker panic, killed
 * tool server) — retriable infrastructure, not agent behavior. This
 * deliberately does not match error text: transport failure strings vary, and
 * stdout/stderr can quote agent output that merely discusses network errors.
 */
export function isCodexHarnessCrash(input: {
  exitCode: number | null;
  sawProtocolEvent: boolean;
  sawProtocolTerminalEvent: boolean;
}): boolean {
  if ((input.exitCode ?? 0) === 0) return false;
  return input.sawProtocolEvent && !input.sawProtocolTerminalEvent;
}

export function isCodexUnknownSessionError(stdout: string, stderr: string): boolean {
  const haystack = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  return /unknown (session|thread)|session .* not found|thread .* not found|conversation .* not found|missing rollout path for thread|state db missing rollout path|state db returned stale rollout path|no rollout found for thread id/i.test(
    haystack,
  );
}

// Work items echo whatever the agent read or wrote (source files, logs, its own
// prose); a "401" or "refresh token" there is not Codex failing, and reading it
// as such parks the task behind a reconnect card instead of a quota wait.
function isCodexWorkItemLine(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    const event = JSON.parse(line) as { type?: unknown; item?: { type?: unknown } };
    return typeof event.type === "string" && event.type.startsWith("item.") && event.item?.type !== "error";
  } catch {
    return false;
  }
}

function buildCodexErrorHaystack(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): string {
  const stdout = (input.stdout ?? "")
    .split(/\r?\n/)
    .filter((line) => !isCodexWorkItemLine(line.trim()))
    .join("\n");
  return [
    input.errorMessage ?? "",
    stdout,
    input.stderr ?? "",
  ]
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

export function classifyCodexAuthRefreshFailure(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): CodexAuthRefreshFailureClass | null {
  // A usage-limit verdict on the turn means the backend authenticated the
  // request; auth noise elsewhere (the background model-list refresh logs a
  // 401 to stderr) is stale and must not park the run behind a reconnect card.
  if (input.errorMessage && CODEX_PROVIDER_QUOTA_RE.test(input.errorMessage)) return null;

  // JSONL items contain untrusted agent text and command output. A source-code
  // review may quote an application error such as "expired refresh token";
  // treating that as a provider failure would revoke a healthy shared account.
  // Use only the last protocol error, plus process diagnostics. Retain plain
  // stdout support for CLI failures that occur before the protocol starts.
  const parsed = parseCodexJsonl(input.stdout ?? "");
  const haystack = buildCodexErrorHaystack({
    ...input,
    stdout: parsed.sawProtocolEvent ? parsed.errorMessage : input.stdout,
  });

  if (CODEX_REFRESH_TOKEN_REUSED_RE.test(haystack)) return "refresh_token_reused";
  if (CODEX_REFRESH_TOKEN_EXPIRED_RE.test(haystack)) return "refresh_token_expired";
  if (CODEX_REFRESH_TOKEN_INVALIDATED_RE.test(haystack)) return "refresh_token_invalidated";
  if (CODEX_OAUTH_INVALID_GRANT_RE.test(haystack)) return "refresh_token_invalidated";
  if (CODEX_CONTEXTUAL_REFRESH_AUTH_INVALIDATED_RE.test(haystack)) return "refresh_token_invalidated";
  return null;
}

function readTimeZoneParts(date: Date, timeZone: string) {
  const values = new Map(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return {
    year: Number.parseInt(values.get("year") ?? "", 10),
    month: Number.parseInt(values.get("month") ?? "", 10),
    day: Number.parseInt(values.get("day") ?? "", 10),
    hour: Number.parseInt(values.get("hour") ?? "", 10),
    minute: Number.parseInt(values.get("minute") ?? "", 10),
  };
}

function normalizeResetTimeZone(timeZoneHint: string | null | undefined): string | null {
  const normalized = timeZoneHint?.trim();
  if (!normalized) return null;
  if (/^(?:utc|gmt)$/i.test(normalized)) return "UTC";

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: normalized }).format(new Date(0));
    return normalized;
  } catch {
    return null;
  }
}

function dateFromTimeZoneWallClock(input: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  timeZone: string;
}): Date | null {
  let candidate = new Date(Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0));
  const targetUtc = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = readTimeZoneParts(candidate, input.timeZone);
    const actualUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
    const offsetMs = targetUtc - actualUtc;
    if (offsetMs === 0) break;
    candidate = new Date(candidate.getTime() + offsetMs);
  }

  const verified = readTimeZoneParts(candidate, input.timeZone);
  if (
    verified.year !== input.year ||
    verified.month !== input.month ||
    verified.day !== input.day ||
    verified.hour !== input.hour ||
    verified.minute !== input.minute
  ) {
    return null;
  }

  return candidate;
}

// A reset clock has minute precision. A failure within that minute may still
// precede the actual reset; retry shortly instead of parking it for another day.
function retryAfterResetMinute(retryAt: Date, now: Date): Date {
  const elapsedMs = now.getTime() - retryAt.getTime();
  return elapsedMs >= 0 && elapsedMs < 60_000
    ? new Date(now.getTime() + 60_000)
    : retryAt;
}

function nextClockTimeInTimeZone(input: {
  now: Date;
  hour: number;
  minute: number;
  timeZoneHint: string;
}): Date | null {
  const timeZone = normalizeResetTimeZone(input.timeZoneHint);
  if (!timeZone) return null;

  const nowParts = readTimeZoneParts(input.now, timeZone);
  let retryAt = dateFromTimeZoneWallClock({
    year: nowParts.year,
    month: nowParts.month,
    day: nowParts.day,
    hour: input.hour,
    minute: input.minute,
    timeZone,
  });
  if (!retryAt) return null;
  retryAt = retryAfterResetMinute(retryAt, input.now);

  if (retryAt.getTime() <= input.now.getTime()) {
    const nextDay = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1, 0, 0, 0, 0));
    retryAt = dateFromTimeZoneWallClock({
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour: input.hour,
      minute: input.minute,
      timeZone,
    });
  }

  return retryAt;
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

// A reset past midnight comes with its date ("Oct 28th, 2026 12:32 AM"); an
// unparsed date drops the whole clock and the quota retries as transient.
function splitLeadingDate(clockText: string): { date: { year: number | null; month: number; day: number } | null; rest: string } {
  const match = clockText.match(/^([a-z]{3})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,?(?:\s+(\d{4}))?,?\s+(.*)$/i);
  const month = match ? MONTH_INDEX[(match[1] ?? "").toLowerCase()] : undefined;
  if (!match || month === undefined) return { date: null, rest: clockText };
  return {
    date: { year: match[3] ? Number.parseInt(match[3], 10) : null, month, day: Number.parseInt(match[2] ?? "", 10) },
    rest: match[4] ?? "",
  };
}

function parseLocalClockTime(clockText: string, now: Date): Date | null {
  const { date, rest } = splitLeadingDate(clockText.trim());
  const normalized = rest.trim();
  const match = normalized.match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?(?:\s*\(([^)]+)\)|\s+([A-Z]{2,5}))?$/i);
  if (!match) return null;

  const hour12 = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  if (!Number.isInteger(hour12) || hour12 < 1 || hour12 > 12) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour24 = hour12 % 12;
  if ((match[3] ?? "").toLowerCase() === "p") hour24 += 12;

  const timeZoneHint = match[4] ?? match[5];
  if (timeZoneHint) {
    const explicitRetryAt = nextClockTimeInTimeZone({
      now,
      hour: hour24,
      minute,
      timeZoneHint,
    });
    if (explicitRetryAt) return explicitRetryAt;
  }

  const retryAt = new Date(now);
  if (date) {
    retryAt.setFullYear(date.year ?? now.getFullYear(), date.month, date.day);
    retryAt.setHours(hour24, minute, 0, 0);
    return retryAt;
  }
  retryAt.setHours(hour24, minute, 0, 0);
  const minuteRetryAt = retryAfterResetMinute(retryAt, now);
  if (minuteRetryAt !== retryAt) return minuteRetryAt;
  if (retryAt.getTime() <= now.getTime()) {
    retryAt.setDate(retryAt.getDate() + 1);
  }
  return retryAt;
}

export function extractCodexRetryNotBefore(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}, now = new Date()): Date | null {
  const haystack = buildCodexErrorHaystack(input);
  const usageLimitMatch = haystack.match(CODEX_USAGE_LIMIT_RE);
  if (!usageLimitMatch) return null;
  return parseLocalClockTime(usageLimitMatch[1] ?? "", now);
}

export function isCodexTransientUpstreamError(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const haystack = buildCodexErrorHaystack(input);

  if (isCodexProviderQuotaError(input)) return false;
  if (!CODEX_TRANSIENT_UPSTREAM_RE.test(haystack)) return false;
  // Keep automatic retries scoped to the observed remote-compaction/high-demand
  // failure shape.
  return CODEX_REMOTE_COMPACTION_RE.test(haystack) || /high\s+demand|temporary\s+errors/i.test(haystack);
}

export function isCodexProviderQuotaError(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const haystack = buildCodexErrorHaystack(input);
  return CODEX_PROVIDER_QUOTA_RE.test(haystack) || extractCodexRetryNotBefore(input) != null;
}
