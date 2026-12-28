/**
 * Unit tests for createDeliveryWorker shared resource lifecycle.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const sqlEndMock = vi.fn<() => Promise<void>>();
const queueCloseMock = vi.fn<() => Promise<void>>();
const workerCloseMock = vi.fn<(force?: boolean) => Promise<void>>();
const loggerErrorMock = vi.fn();

const postgresMock = vi.fn(() => {
  const sqlFn = () => Promise.resolve([]);
  return Object.assign(sqlFn, { end: sqlEndMock });
});

class MockQueue extends EventEmitter {
  close = queueCloseMock;
}

let lastQueue: MockQueue | null = null;
const createDeliveryQueueMock = vi.fn(() => {
  lastQueue = new MockQueue();
  return lastQueue;
});

class MockWorker extends EventEmitter {
  close = workerCloseMock;
  constructor(..._args: unknown[]) {
    super();
    lastWorker = this;
  }
}

let lastWorker: MockWorker | null = null;
const workerCtorImpl = vi.fn((...args: unknown[]) => new MockWorker(...args));

vi.mock("postgres", () => ({
  default: postgresMock,
}));

vi.mock("../../../src/delivery/queue.js", () => ({
  createDeliveryQueue: createDeliveryQueueMock,
}));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation((...args: unknown[]) => workerCtorImpl(...args)),
}));

vi.mock("../../../src/lib/logger.js", () => ({
  logger: {
    error: loggerErrorMock,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(() => ({
      error: loggerErrorMock,
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    })),
  },
}));

describe("createDeliveryWorker lifecycle (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lastQueue = null;
    lastWorker = null;
    sqlEndMock.mockResolvedValue(undefined);
    queueCloseMock.mockResolvedValue(undefined);
    workerCloseMock.mockResolvedValue(undefined);
    workerCtorImpl.mockImplementation((...args: unknown[]) => new MockWorker(...args));
  });

  it("attaches an error listener to the shared retry queue and logs errors", async () => {
    const { createDeliveryWorker } = await import(
      "../../../src/delivery/worker.js"
    );

    createDeliveryWorker({
      databaseUrl: "postgresql://unused",
      redisUrl: "redis://unused",
      concurrency: 4,
    });

    expect(lastQueue).not.toBeNull();
    expect(lastQueue!.listenerCount("error")).toBe(1);

    const redisErr = new Error("ECONNRESET");
    expect(() => lastQueue!.emit("error", redisErr)).not.toThrow();
    expect(loggerErrorMock).toHaveBeenCalledWith(
      { err: redisErr },
      "Shared delivery retry queue error"
    );
  });

  it("awaits shared queue and DB pool teardown before worker.close() resolves", async () => {
    const { createDeliveryWorker } = await import(
      "../../../src/delivery/worker.js"
    );

    let resolveQueueClose!: () => void;
    let resolveSqlEnd!: () => void;
    queueCloseMock.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveQueueClose = resolve;
      })
    );
    sqlEndMock.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveSqlEnd = resolve;
      })
    );

    const worker = createDeliveryWorker({
      databaseUrl: "postgresql://unused",
      redisUrl: "redis://unused",
    });

    let closeResolved = false;
    const closePromise = worker.close().then(() => {
      closeResolved = true;
    });

    // Wait for worker.close() to finish internal BullMQ close and start teardown
    await Promise.resolve();
    await Promise.resolve();

    expect(workerCloseMock).toHaveBeenCalledTimes(1);
    expect(queueCloseMock).toHaveBeenCalledTimes(1);
    expect(sqlEndMock).toHaveBeenCalledTimes(1);
    expect(closeResolved).toBe(false);

    // Emit 'closed' too — idempotent guard must not double-close
    lastWorker!.emit("closed");
    expect(queueCloseMock).toHaveBeenCalledTimes(1);
    expect(sqlEndMock).toHaveBeenCalledTimes(1);

    resolveQueueClose();
    await Promise.resolve();
    expect(closeResolved).toBe(false);

    resolveSqlEnd();
    await closePromise;
    expect(closeResolved).toBe(true);
  });

  it("closes shared queue and DB pool if Worker constructor throws", async () => {
    const { createDeliveryWorker } = await import(
      "../../../src/delivery/worker.js"
    );

    workerCtorImpl.mockImplementationOnce(() => {
      throw new Error("worker init boom");
    });

    expect(() =>
      createDeliveryWorker({
        databaseUrl: "postgresql://unused",
        redisUrl: "redis://unused",
      })
    ).toThrow("worker init boom");

    expect(queueCloseMock).toHaveBeenCalledTimes(1);
    expect(sqlEndMock).toHaveBeenCalledTimes(1);
  });

  it("closes shared DB pool if createDeliveryQueue throws", async () => {
    const { createDeliveryWorker } = await import(
      "../../../src/delivery/worker.js"
    );

    createDeliveryQueueMock.mockImplementationOnce(() => {
      throw new Error("queue init boom");
    });

    expect(() =>
      createDeliveryWorker({
        databaseUrl: "postgresql://unused",
        redisUrl: "redis://unused",
      })
    ).toThrow("queue init boom");

    expect(queueCloseMock).not.toHaveBeenCalled();
    expect(sqlEndMock).toHaveBeenCalledTimes(1);
  });
});
