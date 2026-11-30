// The queue flush must send everything waiting, including items added while
// it runs (a photo queued during a sync, the "save this photo's link" update
// an upload queues). Before this, such items waited for the next foreground
// or the 15-minute timer — a PM's photos took 23–46 minutes to reach the web.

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
/** Called for each request the flush sends; tests swap it to add or fail. */
let mockOnSend: (body: any) => Promise<{ ok: boolean; status: number }> = async () => ({
  ok: true,
  status: 200,
});
const mockApiFetch = jest.fn(async (_url: string, init: any) =>
  mockOnSend(init?.body ? JSON.parse(init.body) : null),
);
const mockLoggerError = jest.fn();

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
    getQueue: jest.fn(async () =>
      mockQueue.filter((r) => r.status === "pending").map((r) => ({ ...r })),
    ),
    dequeue: jest.fn(async (id: string) => {
      const i = mockQueue.findIndex((r) => r.id === id);
      if (i >= 0) mockQueue.splice(i, 1);
    }),
    markQueueItemFailed: jest.fn(async (id: string, error: string) => {
      const row = mockQueue.find((r) => r.id === id);
      if (row) {
        row.retry_count += 1;
        row.last_error = error;
      }
    }),
    markQueueItemTransientFailed: jest.fn(async () => {}),
    deadLetterQueueItem: jest.fn(async (id: string) => {
      const row = mockQueue.find((r) => r.id === id);
      if (row) row.status = "dead_letter";
    }),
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
  default: {
    activity: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: (...a: any[]) => mockLoggerError(...a),
  },
}));
jest.mock("../database", () => ({ db: {}, attendanceLogs: {}, pmInstances: {} }));
jest.mock("@/utils/ticketSla", () => ({ slaDueToMs: jest.fn() }));

import syncEngine from "../services/SyncEngine";

const sentTags = () => mockApiFetch.mock.calls.map(([, init]) => JSON.parse(init.body).tag);

beforeAll(async () => {
  await syncEngine.initialize("u1");
});

afterAll(async () => {
  await syncEngine.cleanup();
});

beforeEach(() => {
  mockQueue.length = 0;
  mockApiFetch.mockClear();
  mockLoggerError.mockClear();
  mockOnSend = async () => ({ ok: true, status: 200 });
});

describe("SyncEngine queue flush", () => {
  it("sends an item added while the flush is sending", async () => {
    mockAdd({ tag: "answer" });
    mockOnSend = async (body) => {
      if (body.tag === "answer") mockAdd({ tag: "photo link" });
      return { ok: true, status: 200 };
    };
    await syncEngine.flushQueue();
    expect(sentTags()).toEqual(["answer", "photo link"]);
  });

  it("leaves nothing waiting after a follow-up item", async () => {
    mockAdd({ tag: "answer" });
    mockOnSend = async (body) => {
      if (body.tag === "answer") mockAdd({ tag: "photo link" });
      return { ok: true, status: 200 };
    };
    await syncEngine.flushQueue();
    expect(mockQueue).toHaveLength(0);
  });

  it("sends an item queued by a flush request made mid-flush", async () => {
    mockAdd({ tag: "first" });
    let joined: Promise<void> | null = null;
    mockOnSend = async (body) => {
      if (body.tag === "first") {
        mockAdd({ tag: "photo" });
        joined = syncEngine.flushQueue();
      }
      return { ok: true, status: 200 };
    };
    await syncEngine.flushQueue();
    await joined;
    expect(sentTags()).toEqual(["first", "photo"]);
  });

  it("sends each item once when two flushes are requested together", async () => {
    mockAdd({ tag: "a" });
    mockAdd({ tag: "b" });
    await Promise.all([syncEngine.flushQueue(), syncEngine.flushQueue()]);
    expect(sentTags()).toEqual(["a", "b"]);
  });

  it("tries a failing item only once per flush", async () => {
    mockAdd({ tag: "rejected" });
    mockOnSend = async () => ({ ok: false, status: 422 });
    await syncEngine.flushQueue();
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a failing item for the next flush", async () => {
    mockAdd({ tag: "rejected" });
    mockOnSend = async () => ({ ok: false, status: 422 });
    await syncEngine.flushQueue();
    expect(mockQueue.map((r) => r.status)).toEqual(["pending"]);
  });

  it("stops after a bounded number of passes when every send queues another", async () => {
    mockAdd({ tag: "loop" });
    mockOnSend = async () => {
      mockAdd({ tag: "loop" });
      return { ok: true, status: 200 };
    };
    await syncEngine.flushQueue();
    expect(mockApiFetch.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it("reports a change it gives up on to the server log", async () => {
    const row = mockAdd({ tag: "hopeless" });
    row.retry_count = 6;
    row.last_error = "422 Unprocessable";
    await syncEngine.flushQueue();
    expect(mockLoggerError).toHaveBeenCalledWith(
      "SyncEngine: item moved to dead_letter",
      expect.objectContaining({ id: row.id, entity_type: "pm_response_upsert", last_error: "422 Unprocessable" }),
    );
  });

  it("never logs a given-up change's payload", async () => {
    const row = mockAdd({ tag: "hopeless", remarks: "private note" });
    row.retry_count = 6;
    await syncEngine.flushQueue();
    expect(JSON.stringify(mockLoggerError.mock.calls)).not.toContain("private note");
  });
});
