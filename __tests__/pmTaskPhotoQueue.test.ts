// A checklist task photo still on the phone (taken offline, or its upload
// failed) must go through the upload queue — never to the server as the
// phone's own file path. 503 answers on the server held such a path (May–Nov
// 2026), which the web can never show.
type Row = Record<string, any>;
const mockTables: Record<string, Row[]> = {
  pm_instances: [],
  pm_responses: [],
  pm_checklist_items: [],
  offline_queue: [],
};

jest.mock("drizzle-orm", () => {
  const actual = jest.requireActual("drizzle-orm");
  return {
    ...actual,
    eq: (col: any, val: any) => ({ op: "eq", col: col.name, val }),
    and: (...conds: any[]) => ({ op: "and", conds }),
    asc: (col: any) => col,
  };
});

jest.mock("../database", () => {
  const table = (name: string, cols: string[]) =>
    Object.assign({ __name: name }, Object.fromEntries(cols.map((c) => [c, { name: c }])));
  const test = (row: Row, cond: any): boolean =>
    !cond ? true : cond.op === "and" ? cond.conds.every((c: any) => test(row, c)) : row[cond.col] === cond.val;
  const rows = (name: string, cond: any) => mockTables[name]!.filter((r) => test(r, cond));
  const thenable = (list: Row[]) =>
    Object.assign(Promise.resolve(list), {
      orderBy: async () => list,
      limit: async (n: number) => list.slice(0, n),
    });
  const fakeDb = {
    select: () => ({
      from: (t: any) => ({ where: (cond: any) => thenable(rows(t.__name, cond)) }),
    }),
    update: (t: any) => ({
      set: (fields: Row) => ({
        where: async (cond: any) => {
          mockTables[t.__name] = mockTables[t.__name]!.map((r) => (test(r, cond) ? { ...r, ...fields } : r));
        },
      }),
    }),
    insert: (t: any) => ({
      values: async (v: Row | Row[]) => {
        mockTables[t.__name]!.push(...(Array.isArray(v) ? v : [v]));
      },
    }),
    delete: (t: any) => ({
      where: async (cond: any) => {
        mockTables[t.__name] = mockTables[t.__name]!.filter((r) => !test(r, cond));
      },
    }),
  };
  return {
    db: fakeDb,
    pmInstances: table("pm_instances", ["id", "site_code", "status"]),
    pmChecklistMaster: table("pm_checklist_master", ["id"]),
    pmChecklistItems: table("pm_checklist_items", ["id", "checklist_id", "sequence_no"]),
    pmResponses: table("pm_responses", ["id", "instance_id", "checklist_item_id"]),
    offlineQueue: table("offline_queue", ["id", "entity_type", "status"]),
  };
});

const mockQueueAttachment = jest.fn();
const mockFindByLocalUri = jest.fn();
jest.mock("../services/AttachmentQueueService", () => ({
  AttachmentQueueService: {
    queueAttachment: (...a: any[]) => mockQueueAttachment(...a),
    findByLocalUri: (...a: any[]) => mockFindByLocalUri(...a),
  },
}));
jest.mock("../services/CacheManager", () => ({
  __esModule: true,
  default: { enqueue: jest.fn(), dequeue: jest.fn(), write: jest.fn() },
}));
jest.mock("../services/localChangeGuard", () => ({ hasUnsyncedLocalChanges: jest.fn(async () => false) }));
jest.mock("../utils/apiHelper", () => ({ fetchWithTimeout: jest.fn(), apiFetch: jest.fn() }));
jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: { activity: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock("../constants/api", () => ({ API_BASE_URL: "https://api.test" }));
jest.mock("@react-native-community/netinfo", () => ({
  __esModule: true,
  default: { fetch: jest.fn(async () => ({ isConnected: false })) },
}));

import PMService from "../services/PMService";

const INSTANCE = "inst-1";
const TASK = "task-1";
const CAMERA_PHOTO = "file:///data/user/0/app/cache/ImagePicker/p.jpg";
const SAVED_COPY = "file:///data/user/0/app/files/attachments/copy.jpg";
const UPLOADED = "https://jouleops-attachments.s3.us-west-2.amazonaws.com/pm-checklists/x.jpg";

const save = (image_url: string | null) =>
  PMService.saveExecutionProgress(
    INSTANCE,
    [{ checklist_item_id: TASK, response_value: "Done", readings: null, remarks: null, image_url }],
    { awaitNetwork: true },
  );

const responsePayloads = () =>
  mockTables.offline_queue!
    .filter((q) => q.entity_type === "pm_response_upsert")
    .map((q) => JSON.parse(q.payload));

beforeEach(() => {
  mockTables.pm_instances = [{ id: INSTANCE, status: "In-progress", maintenance_id: "CK-1", instance_id: "PMS-1" }];
  mockTables.pm_responses = [];
  mockTables.pm_checklist_items = [{ id: TASK, checklist_id: "CK-1", sequence_no: 1 }];
  mockTables.offline_queue = [];
  mockQueueAttachment.mockReset().mockResolvedValue(SAVED_COPY);
  mockFindByLocalUri.mockReset().mockResolvedValue(null);
});

describe("checklist task photo on the phone", () => {
  it("is handed to the upload queue for the answer's record", async () => {
    await save(CAMERA_PHOTO);
    expect(mockQueueAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        localUri: CAMERA_PHOTO,
        relatedEntityType: "pm_response",
        relatedField: "image_url",
      }),
    );
  });

  it("is never sent to the server as a file path", async () => {
    await save(CAMERA_PHOTO);
    expect(responsePayloads()[0]).not.toHaveProperty("image_url");
  });

  it("still sends the answer itself", async () => {
    await save(CAMERA_PHOTO);
    expect(responsePayloads()[0]).toEqual(expect.objectContaining({ checklist_id: TASK, response_value: "Done" }));
  });

  it("is kept on the phone as the saved copy, not the camera's cache file", async () => {
    await save(CAMERA_PHOTO);
    expect(mockTables.pm_responses![0]!.image_url).toBe(SAVED_COPY);
  });

  it("is queued once when the screen passes the camera path back on the next save", async () => {
    await save(CAMERA_PHOTO);
    mockFindByLocalUri.mockResolvedValue({ status: "pending", uploaded_url: null, local_uri: SAVED_COPY });
    await save(CAMERA_PHOTO);
    expect(mockQueueAttachment).toHaveBeenCalledTimes(1);
  });

  it("is sent as its link once the upload has landed", async () => {
    mockFindByLocalUri.mockResolvedValue({ status: "completed", uploaded_url: UPLOADED, local_uri: SAVED_COPY });
    await save(CAMERA_PHOTO);
    expect(responsePayloads()[0]!.image_url).toBe(UPLOADED);
  });

  it("is sent as-is when it was already uploaded", async () => {
    await save(UPLOADED);
    expect(responsePayloads()[0]!.image_url).toBe(UPLOADED);
  });

  it("keeps an explicit clear as null", async () => {
    await save(null);
    expect(responsePayloads()[0]!.image_url).toBeNull();
  });
});
