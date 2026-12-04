// Regression: sign-out waited for a running sync and the trend prefetch, but
// not for a queue flush started on its own (a trend save, the app going to
// the background). Such a flush could apply a server answer after
// clearDatabase() and write the previous user's trend day back for the next
// user. cleanup() must stop it between items and wait for it. Mocks mirror
// __tests__/syncFlushDrain.test.ts.

type Row = {
  id: string;
  entity_type: string;
  operation: string;
  payload: Record<string, any>;
  created_at: number;
  retry_count: number;
  transient_retry_count: number;
  last_error: string | null;
  status: string;
};

const mockQueue: Row[] = [];
let mockSeq = 0;
const mockAdd = (payload: Record<string, any> = {}): Row => {
  const row: Row = {
    id: `q${++mockSeq}`,
    entity_type: "pm_response_upsert",
    operation: "update",
    payload,
    created_at: mockSeq,
    retry_count: 0,
    transient_retry_count: 0,
    last_error: null,
    status: "pending",
  };
  mockQueue.push(row);
  return row;
};
let mockOnSend: (body: any) => Promise<{ ok: boolean; status: number }> = async () => ({ ok: true, status: 200 });
const mockApiFetch = jest.fn(async (_url: string, init: any) => mockOnSend(init?.body ? JSON.parse(init.body) : null));

jest.mock("expo-task-manager", () => ({ defineTask: jest.fn() }));
jest.mock("expo-background-task", () => ({
  BackgroundTaskResult: { Success: 1, Failed: 2 },
  registerTaskAsync: jest.fn(async () => {}),
  unregisterTaskAsync: jest.fn(async () => {}),
}));
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: { getItem: jest.fn(async () => null), setItem: jest.fn(), removeItem: jest.fn() },
}));
jest.mock("@react-native-community/netinfo", () => ({
  __esModule: true,
  default: { fetch: jest.fn(async () => ({ isConnected: false })), addEventListener: jest.fn(() => () => {}) },
}));
jest.mock("../utils/apiHelper", () => ({
  apiFetch: (url: string, init: any) => mockApiFetch(url, init),
}));
jest.mock("../constants/api", () => ({ API_BASE_URL: "https://api.test" }));
jest.mock("../services/CacheManager", () => ({
  __esModule: true,
  default: {
    read: jest.fn(async () => [{ site_code: "S1" }]),
    getQueue: jest.fn(async () => mockQueue.filter((r) => r.status === "pending").map((r) => ({ ...r }))),
    dequeue: jest.fn(async (id: string) => {
      const i = mockQueue.findIndex((r) => r.id === id);
      if (i >= 0) mockQueue.splice(i, 1);
    }),
    markQueueItemFailed: jest.fn(async () => {}),
    markQueueItemTransientFailed: jest.fn(async () => {}),
    deadLetterQueueItem: jest.fn(async () => {}),
    getLastSyncedAt: jest.fn(async () => Date.now()),
    getQueueCount: jest.fn(async () => mockQueue.filter((r) => r.status === "pending").length),
    getDeadLetterCount: jest.fn(async () => 0),
    stampSyncedAt: jest.fn(async () => {}),
  },
}));
jest.mock("../services/SiteLogService", () => ({ SiteLogService: {}, replayChillerReadingUpdate: jest.fn() }));
jest.mock("../services/PMService", () => ({ __esModule: true, default: {} }));
jest.mock("../services/AuthTokenManager", () => ({ getValidAuthToken: jest.fn(async () => null) }));
jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: { activity: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock("../database", () => ({ db: {}, attendanceLogs: {}, pmInstances: {} }));
jest.mock("@/utils/ticketSla", () => ({ slaDueToMs: jest.fn() }));

import syncEngine from "../services/SyncEngine";

const sentTags = () => mockApiFetch.mock.calls.map(([, init]) => JSON.parse(init.body).tag);
const tick = () => new Promise((r) => setImmediate(r));

/** Makes the send of `tag` wait until the returned function is called. */
function holdSendOf(tag: string): { release: () => void; started: () => boolean } {
  let release: () => void = () => {};
  let started = false;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  mockOnSend = async (body) => {
    if (body.tag === tag) {
      started = true;
      await gate;
    }
    return { ok: true, status: 200 };
  };
  return { release: () => release(), started: () => started };
}

async function untilStarted(hold: { started: () => boolean }): Promise<void> {
  while (!hold.started()) await tick();
}

beforeEach(async () => {
  mockQueue.length = 0;
  mockApiFetch.mockClear();
  mockOnSend = async () => ({ ok: true, status: 200 });
  await syncEngine.initialize("u1");
});

afterEach(async () => {
  await syncEngine.cleanup();
});

describe("SyncEngine sign-out during a queue flush", () => {
  it("does not finish cleanup while a flush is still sending", async () => {
    mockAdd({ tag: "a" });
    const hold = holdSendOf("a");
    const flush = syncEngine.flushQueue();
    await untilStarted(hold);

    let cleanedUp = false;
    const cleanup = syncEngine.cleanup().then(() => {
      cleanedUp = true;
    });
    await tick();
    const doneBeforeRelease = cleanedUp;
    hold.release();
    await Promise.all([cleanup, flush]);
    expect(doneBeforeRelease).toBe(false);
  });

  it("stops the flush after the item it is sending", async () => {
    mockAdd({ tag: "a" });
    mockAdd({ tag: "b" });
    mockAdd({ tag: "c" });
    const hold = holdSendOf("a");
    const flush = syncEngine.flushQueue();
    await untilStarted(hold);

    const cleanup = syncEngine.cleanup();
    hold.release();
    await Promise.all([cleanup, flush]);
    expect(sentTags()).toEqual(["a"]);
  });

  it("starts no flush for a caller that was waiting on the sync when sign-out began", async () => {
    mockAdd({ tag: "left behind" });
    let finishSync: () => void = () => {};
    (syncEngine as any).syncPromise = new Promise<void>((r) => {
      finishSync = r;
    });
    const flush = syncEngine.flushQueue();
    const cleanup = syncEngine.cleanup();
    finishSync();
    await Promise.all([cleanup, flush]);
    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  it("lets the next user's flush send after a cancelled one", async () => {
    mockAdd({ tag: "a" });
    mockAdd({ tag: "b" });
    const hold = holdSendOf("a");
    const flush = syncEngine.flushQueue();
    await untilStarted(hold);
    const cleanup = syncEngine.cleanup();
    hold.release();
    await Promise.all([cleanup, flush]);

    await syncEngine.initialize("u2");
    mockQueue.length = 0;
    mockApiFetch.mockClear();
    mockAdd({ tag: "next user" });
    await syncEngine.flushQueue();
    expect(sentTags()).toEqual(["next user"]);
  });
});
