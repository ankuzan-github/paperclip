import { and, eq, sql } from "drizzle-orm";
import { issueDocuments, type Db } from "@paperclipai/db";

/** Read metadata only. Task bodies and historical reader output must not enter the wake prompt. */
export async function archiveReaderContext(db: Db, companyId: string, issueId: string) {
  const [state] = await db.select({
    registered: sql<boolean>`bool_or(${issueDocuments.key} = 'archive-reader-manifest')`,
    parts: sql<number>`count(*) filter (where ${issueDocuments.key} ~ '^archive-reader-part-[0-9a-f]{24}-[0-9a-f]{2}$')::int`,
  }).from(issueDocuments).where(and(eq(issueDocuments.companyId, companyId), eq(issueDocuments.issueId, issueId)));
  if (!state?.registered) return null;
  return {
    parts: state.parts,
    guidance: `Archive checkpoint: ${state.parts} saved result shards. Before assigning or resuming readers, run ` +
      "`python3 agent/archive_readers.py next` in the task workspace. Its versioned pending keys supersede old counts in the handoff. " +
      "Use foreground readers with first prompt line `Archive batch <batch from next>`. Save each completed batch with `python3 agent/archive_readers.py save JOB.json ROWS.jsonl` before continuing. " +
      "Review previously read results against changed canon before publication.",
  };
}
