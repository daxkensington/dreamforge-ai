/**
 * Keep a free preview the GPU already rendered instead of discarding it.
 *
 * A free preview is finished by the visitor's own page polling for it. When
 * they leave before it lands (a cold GPU start takes two to three minutes)
 * nothing collects the image, and fifteen minutes later the stale-job cron
 * marks the row failed. Measured over 28 days to 2026-12-08: 12 of 146 free
 * previews ended that way, for 11 people, 5 of whom never saw any image at all.
 * The render had been paid for; the visitor came back to an empty history.
 *
 * This is the cron's side of that: before failing a stale free preview, ask
 * the GPU queue once whether the job finished, and store it if so.
 *
 * It never starts a render. No fallback is passed to the collector, so a job
 * that is still queued or has failed is left for the cron to fail as before.
 */
import { and, eq } from "drizzle-orm";
import { generations } from "../../drizzle/schema";
import { getDb } from "../db";
import { collectUnfilteredImageJob } from "./imageGenerationUncensored";

export interface StaleFreePreviewRow {
  id: number;
  status: string;
  metadata: unknown;
}

/** True when the row is a free uncensored preview with a GPU job to ask about. */
export function isCollectableFreePreview(row: StaleFreePreviewRow): boolean {
  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  return (
    row.status === "generating" &&
    meta.free === true &&
    meta.uncensored === true &&
    typeof meta.runpodJobId === "string" &&
    meta.runpodJobId.length > 0
  );
}

/**
 * Returns true only when the finished image was stored AND this call moved the
 * row generating → completed (a concurrent poll that got there first wins).
 */
export async function storeFinishedFreePreview(row: StaleFreePreviewRow): Promise<boolean> {
  if (!isCollectableFreePreview(row)) return false;
  const jobId = (row.metadata as { runpodJobId: string }).runpodJobId;
  const result = await collectUnfilteredImageJob(jobId, { watermark: true });
  if (result.status !== "completed") return false;
  const db = await getDb();
  if (!db) return false;
  const claimed = await db
    .update(generations)
    .set({ status: "completed", imageUrl: result.url, thumbnailUrl: result.url, fileKey: result.key })
    .where(and(eq(generations.id, row.id), eq(generations.status, "generating")))
    .returning({ id: generations.id });
  return claimed.length > 0;
}
