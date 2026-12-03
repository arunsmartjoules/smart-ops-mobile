// Unsent trend sheet readings must never be lost by a save or a delete that
// did not go through. Regressions:
//  - deleteEntry dropped the phone's entry and its queue item before sending
//    the DELETE, so offline or on a refusal the readings were gone while the
//    screen said "Not deleted".
//  - saveCategory dropped the earlier queue item before queueing the new one,
//    so a failed queue write lost the earlier unsent save as well.
// The fake database below mirrors __tests__/trendSheetReplay.test.ts.

type Row = Record<string, any>;

const mockTables: Record<string, Map<string, Row>> = {
  trend_day_context: new Map(),
  trend_entries: new Map(),
};

jest.mock("drizzle-orm", () => {
  const actual = jest.requireActual("drizzle-orm");
  return {
    ...actual,
    eq: (col: any, val: any) => ({ op: "eq", col: col.name, val }),
    lt: (col: any, val: any) => ({ op: "lt", col: col.name, val }),
    lte: (col: any, val: any) => ({ op: "lte", col: col.name, val }),
    gt: (col: any, val: any) => ({ op: "gt", col: col.name, val }),
    inArray: (col: any, vals: any[]) => ({ op: "in", col: col.name, vals }),
    and: (...conds: any[]) => ({ op: "and", conds }),
    or: (...conds: any[]) => ({ op: "or", conds }),
  };
});

jest.mock("../database", () => {
  const column = (name: string) => ({ name });
  const table = (name: string, columns: string[], key: (r: Row) => string) => ({
    __name: name,
    __key: key,
    ...Object.fromEntries(columns.map((c) => [c, column(c)])),
  });
  const test = (row: Row, cond: any): boolean => {
    if (!cond) return true;
    if (cond.op === "and") return cond.conds.every((c: any) => test(row, c));
    if (cond.op === "or") return cond.conds.some((c: any) => test(row, c));
    if (cond.op === "in") return cond.vals.includes(row[cond.col]);
    if (cond.op === "lt") return row[cond.col] < cond.val;
    if (cond.op === "lte") return row[cond.col] <= cond.val;
    if (cond.op === "gt") return row[cond.col] > cond.val;
    return row[cond.col] === cond.val;
  };
  const matching = (t: any, cond: any) => [...mockTables[t.__name]!.values()].filter((r) => test(r, cond));
  const result = (rows: Row[]) => Object.assign(Promise.resolve(rows), { limit: async (n: number) => rows.slice(0, n) });
  const fakeDb = {
    select: () => ({ from: (t: any) => ({ where: (cond: any) => result(matching(t, cond)) }) }),
    update: (t: any) => ({
      set: (fields: Row) => ({
        where: async (cond: any) => {
          for (const r of matching(t, cond)) mockTables[t.__name]!.set(t.__key(r), { ...r, ...fields });
        },
      }),
    }),
    insert: (t: any) => ({
      values: (row: Row) => ({
        onConflictDoUpdate: async ({ set, setWhere }: { set: Row; setWhere?: any }) => {
          const key = t.__key(row);
          const existing = mockTables[t.__name]!.get(key);
          if (existing && setWhere && !test(existing, setWhere)) return;
          mockTables[t.__name]!.set(key, existing ? { ...existing, ...set } : row);
        },
      }),
    }),
    delete: (t: any) => ({
      where: async (cond: any) => {
        for (const r of matching(t, cond)) mockTables[t.__name]!.delete(t.__key(r));
      },
    }),
  };
  return {
    db: fakeDb,
    ensureDatabaseConnection: () => true,
    trendDayContext: table(
      "trend_day_context",
      ["site_code", "entry_date", "payload", "fetched_at"],
      (r) => `${r.site_code}|${r.entry_date}`,
    ),
    trendEntries: table(
      "trend_entries",
      ["id", "site_code", "entry_date", "category", "payload", "client_saved_at", "sync_status", "last_error", "updated_at"],
      (r) => r.id,
    ),
  };
});

let mockQueueSeq = 0;
const mockQueue: { id: string; payload: Row }[] = [];
const mockEnqueue = jest.fn(async (item: { payload: Row }): Promise<string | null> => {
  const id = `q-${++mockQueueSeq}`;
  mockQueue.push({ id, payload: item.payload });
  return id;
});
jest.mock("../services/CacheManager", () => ({
  __esModule: true,
  default: {
    enqueue: (item: any) => mockEnqueue(item),
    dequeue: jest.fn(async (id: string) => {
      const i = mockQueue.findIndex((q) => q.id === id);
      if (i >= 0) mockQueue.splice(i, 1);
    }),
    getPendingQueueItemsByType: jest.fn(async () => [...mockQueue]),
  },
}));

jest.mock("../services/SiteSelection", () => ({ getSelectedSiteCode: jest.fn(async () => "APLMAIN") }));
jest.mock("../services/SiteResolver", () => ({
  __esModule: true,
  default: { getSites: () => [{ site_code: "APLMAIN" }] },
}));
jest.mock("../services/TrendSheetSites", () => ({
  refreshTrendSites: jest.fn(async () => ({ sites: [], fresh: true })),
  trendSiteCodes: () => ["APLMAIN"],
}));

const mockApiFetch = jest.fn();
jest.mock("../utils/apiHelper", () => ({ apiFetch: (...args: any[]) => mockApiFetch(...args) }));
jest.mock("../constants/api", () => ({ API_BASE_URL: "https://api.test" }));
jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: { activity: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock("../utils/istDate", () => ({ istTodayString: () => "2026-11-15" }));

import TrendSheetService from "../services/TrendSheetService";
import type { TrendSaveBody } from "../utils/trendSheet";

const SITE = "APLMAIN";
const DAY = "2026-11-15";
const ENTRY_ID = `${SITE}|${DAY}|electricity`;

const respond = (status: number, json: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => json });
const entryRow = () => mockTables.trend_entries.get(ENTRY_ID);
const queuedReadings = () => mockQueue.map((q) => (q.payload.body as TrendSaveBody).blocks[0].final_reading);
const caught = async (p: Promise<unknown>): Promise<any> => p.then(() => null, (e) => e);

/** The day the server sends back after a delete; its contents do not matter here. */
const deletedDay = { site_code: SITE, date: DAY, calc_version: 1, categories: [] };

let clock = Date.parse("2026-11-15T04:00:00.000Z");

/** Each save gets its own `client_saved_at`, a second after the last. */
async function saveElectricity(final: number): Promise<void> {
  clock += 1000;
  jest.setSystemTime(clock);
  await TrendSheetService.saveCategory(SITE, DAY, "electricity", {
    blocks: [{ block_id: "m1", final_reading: final, opening_source: "carried" }],
  });
}

beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
});

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  mockTables.trend_day_context.clear();
  mockTables.trend_entries.clear();
  mockQueue.length = 0;
  mockApiFetch.mockReset();
  mockEnqueue.mockClear();
});

describe("deleteEntry: the server did not delete", () => {
  it("keeps an unsent entry on the phone when there is no connection", async () => {
    await saveElectricity(180);
    mockApiFetch.mockRejectedValueOnce(new TypeError("Network request failed"));
    await TrendSheetService.deleteEntry(SITE, DAY, "electricity");
    expect(entryRow()?.sync_status).toBe("pending");
  });

  it("keeps the unsent entry's queue item when there is no connection", async () => {
    await saveElectricity(180);
    mockApiFetch.mockRejectedValueOnce(new TypeError("Network request failed"));
    await TrendSheetService.deleteEntry(SITE, DAY, "electricity");
    expect(queuedReadings()).toEqual([180]);
  });

  it("says the delete did not reach the server when there is no connection", async () => {
    await saveElectricity(180);
    mockApiFetch.mockRejectedValueOnce(new TypeError("Network request failed"));
    const result = await TrendSheetService.deleteEntry(SITE, DAY, "electricity");
    expect(result).toEqual({ ok: false, error: "No connection", offline: true });
  });

  it("keeps an unsent entry and its queue item when the server refuses", async () => {
    await saveElectricity(180);
    mockApiFetch.mockResolvedValueOnce(respond(403, { success: false, error: "This day can no longer be edited" }));
    await TrendSheetService.deleteEntry(SITE, DAY, null);
    expect([entryRow()?.sync_status, queuedReadings()]).toEqual(["pending", [180]]);
  });

  it("reports the server's reason when it refuses", async () => {
    await saveElectricity(180);
    mockApiFetch.mockResolvedValueOnce(respond(403, { success: false, error: "This day can no longer be edited" }));
    const result = await TrendSheetService.deleteEntry(SITE, DAY, "electricity");
    expect(result).toEqual({ ok: false, error: "This day can no longer be edited", offline: false });
  });
});

describe("deleteEntry: the server deleted", () => {
  it("drops the phone's entry and its queue item", async () => {
    await saveElectricity(180);
    mockApiFetch.mockResolvedValueOnce(respond(200, { success: true, data: { deleted: true, day: deletedDay } }));
    await TrendSheetService.deleteEntry(SITE, DAY, "electricity");
    expect([entryRow(), mockQueue]).toEqual([undefined, []]);
  });

  it("keeps a save made while the delete was on its way", async () => {
    await saveElectricity(180);
    mockApiFetch.mockImplementationOnce(async () => {
      await saveElectricity(190);
      return respond(200, { success: true, data: { deleted: true, day: deletedDay } });
    });
    await TrendSheetService.deleteEntry(SITE, DAY, "electricity");
    expect(queuedReadings()).toEqual([190]);
  });
});

describe("saveCategory: the new save could not be queued", () => {
  it("keeps the earlier unsent save queued", async () => {
    await saveElectricity(180);
    mockEnqueue.mockResolvedValueOnce(null);
    await caught(saveElectricity(190));
    expect(queuedReadings()).toEqual([180]);
  });

  it("puts the earlier unsent save back in the entry", async () => {
    await saveElectricity(180);
    mockEnqueue.mockResolvedValueOnce(null);
    await caught(saveElectricity(190));
    expect(JSON.parse(entryRow()?.payload).blocks[0].final_reading).toBe(180);
  });

  it("still tells the screen the save failed", async () => {
    await saveElectricity(180);
    mockEnqueue.mockResolvedValueOnce(null);
    const err = await caught(saveElectricity(190));
    expect(err).toBeInstanceOf(Error);
  });
});

describe("saveCategory: ordering against a flush", () => {
  it("has the new save in the entry before its queue item exists", async () => {
    // A flush may send the item the moment it is queued; replaySave only
    // marks the entry when the row already holds that save.
    let rowAtEnqueue: string | undefined;
    mockEnqueue.mockImplementationOnce(async (item: { payload: Row }) => {
      rowAtEnqueue = entryRow()?.client_saved_at;
      mockQueue.push({ id: `q-${++mockQueueSeq}`, payload: item.payload });
      return `q-${mockQueueSeq}`;
    });
    await saveElectricity(180);
    expect(rowAtEnqueue).toBe(mockQueue[0]?.payload.body.client_saved_at);
  });

  it("leaves only the latest save queued", async () => {
    await saveElectricity(180);
    await saveElectricity(190);
    expect(queuedReadings()).toEqual([190]);
  });
});
