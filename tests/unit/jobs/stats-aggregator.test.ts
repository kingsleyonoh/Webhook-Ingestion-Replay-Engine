/**
 * Unit tests for stats aggregator pipeline error handling.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const hsetMock = vi.fn();
const execMock = vi.fn();
const quitMock = vi.fn();
const endMock = vi.fn();
const queryMock = vi.fn();

vi.mock("ioredis", () => ({
  Redis: vi.fn().mockImplementation(() => ({
    pipeline: () => {
      const pipe = {
        hset: (...args: unknown[]) => {
          hsetMock(...args);
          return pipe;
        },
        exec: execMock,
      };
      return pipe;
    },
    quit: quitMock,
  })),
}));

vi.mock("../../../src/db/client.js", () => ({
  createSqlClient: vi.fn(() => {
    const sqlFn = (...args: unknown[]) => queryMock(...args);
    return Object.assign(sqlFn, { end: endMock });
  }),
}));

describe("runStatsAggregator (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    quitMock.mockResolvedValue("OK");
    endMock.mockResolvedValue(undefined);
    queryMock.mockResolvedValue([
      { source_id: "src-1", success_count: "4", failed_count: "1" },
      { source_id: "src-2", success_count: "0", failed_count: "2" },
    ]);
  });

  it("should throw when pipeline.exec() contains a command error tuple", async () => {
    execMock.mockResolvedValue([
      [null, 1],
      [new Error("READONLY"), null],
    ]);

    const { runStatsAggregator } = await import(
      "../../../src/jobs/stats-aggregator.js"
    );

    await expect(
      runStatsAggregator("postgresql://unused", "redis://unused")
    ).rejects.toThrow("READONLY");

    expect(hsetMock).toHaveBeenCalledTimes(2);
    expect(quitMock).toHaveBeenCalledTimes(1);
    expect(endMock).toHaveBeenCalledTimes(1);
  });

  it("should throw when pipeline.exec() returns null", async () => {
    execMock.mockResolvedValue(null);

    const { runStatsAggregator } = await import(
      "../../../src/jobs/stats-aggregator.js"
    );

    await expect(
      runStatsAggregator("postgresql://unused", "redis://unused")
    ).rejects.toThrow(/pipeline execution returned null/i);

    expect(quitMock).toHaveBeenCalledTimes(1);
    expect(endMock).toHaveBeenCalledTimes(1);
  });

  it("should return sourcesUpdated when all pipelined HSET commands succeed", async () => {
    execMock.mockResolvedValue([
      [null, 1],
      [null, 1],
    ]);

    const { runStatsAggregator } = await import(
      "../../../src/jobs/stats-aggregator.js"
    );

    const result = await runStatsAggregator(
      "postgresql://unused",
      "redis://unused"
    );

    expect(result).toEqual({ sourcesUpdated: 2 });
    expect(quitMock).toHaveBeenCalledTimes(1);
    expect(endMock).toHaveBeenCalledTimes(1);
  });
});
