/**
 * A free preview the GPU finished after the visitor left is stored by the
 * stale-job cron, not thrown away, and the cron never starts a render to do it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  collect: vi.fn(),
  claims: [] as { set: any }[],
  claimedRows: [{ id: 1 }] as { id: number }[],
  batches: [] as unknown[][],
  failAndRefund: vi.fn(),
}));

vi.mock("./_core/imageGenerationUncensored", () => ({
  collectUnfilteredImageJob: (...args: unknown[]) => mocks.collect(...args),
}));
vi.mock("./db", () => ({
  getDb: vi.fn(async () => {
    const chain: Record<string, unknown> = {};
    for (const name of ["select", "from", "where", "orderBy"]) chain[name] = () => chain;
    chain.limit = async () => mocks.batches.shift() ?? [];
    chain.update = () => ({
      set: (set: any) => ({
        where: () => ({
          returning: async () => {
            mocks.claims.push({ set });
            return mocks.claimedRows;
          },
        }),
      }),
    });
    return chain;
  }),
}));
vi.mock("./_core/walletAccounting", () => ({
  failLegacyJobAndRefund: (...args: unknown[]) => mocks.failAndRefund(...args),
}));
vi.mock("./_core/modelTraining", () => ({ sweepOwnedTrainingJobs: vi.fn(async () => ({ expired: 0, polled: 0, errors: 0 })) }));
vi.mock("./_core/imageAnimation", () => ({ sweepImageAnimations: vi.fn(async () => ({ checked: 0, completed: 0, failed: 0, pending: 0, errors: 0 })) }));
vi.mock("./_core/generationBilling", () => ({ sweepStaleGenerationRequests: vi.fn(async () => ({ kind: "swept", refunded: 0, reconciliation: 0 })) }));
vi.mock("./_core/generationBatchBilling", () => ({ sweepGenerationBatches: vi.fn(async () => {}) }));

import { isCollectableFreePreview, storeFinishedFreePreview } from "./_core/freePreviewRecovery";
import { GET } from "../app/api/cron/stale-generations/route";

const freeRow = (over: Record<string, unknown> = {}) => ({
  id: 41,
  userId: 7,
  mediaType: "image",
  status: "generating",
  metadata: { uncensored: true, free: true, runpodJobId: "job-41" },
  ...over,
});

const DONE = { status: "completed", url: "https://dreamforgex.ai/img/generations/late.png", key: "generations/late.png" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claims = [];
  mocks.claimedRows = [{ id: 41 }];
  mocks.batches = [[], []];
  mocks.failAndRefund.mockResolvedValue(true);
});

describe("storeFinishedFreePreview", () => {
  it("stores a job the GPU finished, watermarked, and claims generating → completed", async () => {
    mocks.collect.mockResolvedValue(DONE);
    expect(await storeFinishedFreePreview(freeRow())).toBe(true);
    expect(mocks.collect).toHaveBeenCalledWith("job-41", { watermark: true });
    expect(mocks.claims).toEqual([
      { set: { status: "completed", imageUrl: DONE.url, thumbnailUrl: DONE.url, fileKey: DONE.key } },
    ]);
  });

  it("never asks for a fallback render: the collector is given no prompt to render from", async () => {
    mocks.collect.mockResolvedValue({ status: "processing" });
    expect(await storeFinishedFreePreview(freeRow({ prompt: "a castle" }))).toBe(false);
    expect(mocks.collect.mock.calls[0][1]).toEqual({ watermark: true });
    expect(mocks.collect.mock.calls[0][1]).not.toHaveProperty("fallback");
    expect(mocks.claims).toHaveLength(0);
  });

  it("leaves a failed or still-queued job alone", async () => {
    mocks.collect.mockResolvedValue({ status: "failed", error: "CUDA OOM" });
    expect(await storeFinishedFreePreview(freeRow())).toBe(false);
    expect(mocks.claims).toHaveLength(0);
  });

  it("reports false when another poll finished the row first", async () => {
    mocks.collect.mockResolvedValue(DONE);
    mocks.claimedRows = [];
    expect(await storeFinishedFreePreview(freeRow())).toBe(false);
  });

  it("only touches free uncensored previews that recorded a GPU job", () => {
    expect(isCollectableFreePreview(freeRow())).toBe(true);
    expect(isCollectableFreePreview(freeRow({ status: "pending" }))).toBe(false);
    expect(isCollectableFreePreview(freeRow({ metadata: { uncensored: true, free: true } }))).toBe(false);
    // A paid render owns a debit; its refund path is the reaper's, not this.
    expect(isCollectableFreePreview(freeRow({ metadata: { uncensored: true, cost: 5, runpodJobId: "j" } }))).toBe(false);
    expect(isCollectableFreePreview(freeRow({ metadata: { uncensored: true, free: "true", runpodJobId: "j" } }))).toBe(false);
    expect(isCollectableFreePreview(freeRow({ metadata: null }))).toBe(false);
  });
});

describe("stale-generations cron — free previews", () => {
  const run = async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("CRON_SECRET", "local-test-only");
    const res = await GET(
      new Request("http://localhost/api/cron/stale-generations", { headers: { Authorization: "Bearer local-test-only" } }),
    );
    return res.json();
  };

  it("keeps a finished preview instead of failing it", async () => {
    mocks.batches[0] = [freeRow()];
    mocks.collect.mockResolvedValue(DONE);
    expect(await run()).toMatchObject({ ok: true, freePreviewsRecovered: 1, reaped: 0, refunded: 0 });
    expect(mocks.failAndRefund).not.toHaveBeenCalled();
  });

  it("fails a preview whose job did not finish, with no refund (it was never charged)", async () => {
    mocks.batches[0] = [freeRow()];
    mocks.collect.mockResolvedValue({ status: "processing" });
    expect(await run()).toMatchObject({ freePreviewsRecovered: 0, reaped: 1, refunded: 0 });
    expect(mocks.failAndRefund).toHaveBeenCalledWith(expect.objectContaining({ id: 41, amount: 0 }));
  });

  it("still fails the row when the GPU queue cannot be asked", async () => {
    mocks.batches[0] = [freeRow()];
    mocks.collect.mockRejectedValue(new Error("RunPod status 503"));
    expect(await run()).toMatchObject({ freePreviewsRecovered: 0, reaped: 1, errors: 0 });
    expect(mocks.failAndRefund).toHaveBeenCalledTimes(1);
  });

  it("does not ask the GPU queue about paid rows, and refunds them as before", async () => {
    mocks.batches[0] = [freeRow({ id: 42, metadata: { uncensored: true, cost: 5, runpodJobId: "job-42" } })];
    expect(await run()).toMatchObject({ freePreviewsRecovered: 0, reaped: 1, refunded: 1 });
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.failAndRefund).toHaveBeenCalledWith(expect.objectContaining({ id: 42, amount: 5 }));
  });

  it("asks about at most ten previews a run", async () => {
    mocks.batches[0] = Array.from({ length: 14 }, (_, i) => freeRow({ id: 100 + i }));
    mocks.collect.mockResolvedValue({ status: "processing" });
    expect(await run()).toMatchObject({ reaped: 14, freePreviewsRecovered: 0 });
    expect(mocks.collect).toHaveBeenCalledTimes(10);
  });
});
