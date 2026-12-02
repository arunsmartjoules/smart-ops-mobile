// Moving a ticket into No Access stores where Resume goes back to on the
// phone. The local tickets table has no responded_at, so the screen passes it
// in. Without it, a responded-to ticket coming from a legacy Waiting status
// was stored as "Open" while the server says "Inprogress", and a Resume made
// before the next sync sent it to the wrong status.

let mockLocalRows: Record<string, unknown>[] = [];
const mockSetFields: Record<string, unknown>[] = [];
const mockApiFetch = jest.fn();

jest.mock("@react-native-community/netinfo", () => ({
  __esModule: true,
  default: { fetch: jest.fn(async () => ({ isConnected: false })), addEventListener: jest.fn(() => () => {}) },
}));
jest.mock("../utils/apiHelper", () => ({ apiFetch: (...a: unknown[]) => mockApiFetch(...a) }));
jest.mock("../constants/api", () => ({ API_BASE_URL: "https://api.test", BACKEND_URL: "https://api.test" }));
jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: { activity: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock("../services/StorageService", () => ({ StorageService: {} }));
jest.mock("../services/AttachmentQueueService", () => ({ AttachmentQueueService: {} }));
jest.mock("../services/CacheManager", () => ({
  __esModule: true,
  default: { enqueue: jest.fn(async () => "q1"), dequeue: jest.fn(async () => {}) },
}));
jest.mock("drizzle-orm", () => ({ and: (...a: unknown[]) => a, asc: (...a: unknown[]) => a, eq: (...a: unknown[]) => a }));
jest.mock("../database", () => {
  const table = () => new Proxy({}, { get: (_t, p) => String(p) });
  return {
    db: {
      select: () => ({ from: () => ({ where: async () => mockLocalRows }) }),
      update: () => ({
        set: (fields: Record<string, unknown>) => {
          mockSetFields.push(fields);
          return { where: async () => {} };
        },
      }),
    },
    areas: table(),
    categories: table(),
    tickets: table(),
    ticketUpdates: table(),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const TicketsService = (require("../services/TicketsService") as typeof import("../services/TicketsService")).default;

beforeEach(() => {
  mockLocalRows = [{ id: "t1", status: "Waiting", updated_at: 1764633600000 }];
  mockSetFields.length = 0;
  mockApiFetch.mockReset();
  mockApiFetch.mockRejectedValue(new Error("Network request failed"));
});

describe("updateTicket into No Access from a legacy Waiting status", () => {
  it("stores Inprogress when the ticket was responded to", async () => {
    await TicketsService.updateTicket("t1", { status: "No Access" }, { respondedAt: "2026-12-01T05:00:00.000Z" });
    expect(mockSetFields[0]?.resume_status).toBe("Inprogress");
  });

  it("stores Open when the ticket was never responded to", async () => {
    await TicketsService.updateTicket("t1", { status: "No Access" }, { respondedAt: null });
    expect(mockSetFields[0]?.resume_status).toBe("Open");
  });

  it("keeps responded_at off the request sent to the server", async () => {
    await TicketsService.updateTicket("t1", { status: "No Access" }, { respondedAt: "2026-12-01T05:00:00.000Z" });
    const body = JSON.parse(String(mockApiFetch.mock.calls[0]?.[1]?.body));
    expect(body.responded_at).toBeUndefined();
  });
});
