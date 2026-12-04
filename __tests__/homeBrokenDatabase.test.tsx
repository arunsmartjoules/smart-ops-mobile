/**
 * Home on a phone whose local database will not open (4 Dec 2026: an install of
 * 1.2.0 without libexpo-sqlite.so, so `db` stayed undefined). Home must still
 * ask the server for the session and sites, and a "check out first" refusal
 * must leave the operator looking at that open session, not "Not punched in".
 */
import React from "react";
import renderer, { act } from "react-test-renderer";
import { Alert } from "react-native";
import Dashboard from "../app/(tabs)/dashboard";
import { cacheManager } from "@/services/CacheManager";

const mockApiFetch = jest.fn();
const mockMarkPunchedIn = jest.fn();
let mockHero: { label: string; cta: { label: string; onPress: () => void } } | null = null;
let mockHeader: string | null = null;

jest.mock("@/utils/apiHelper", () => ({ apiFetch: (...a: unknown[]) => mockApiFetch(...a) }));
jest.mock("@/constants/api", () => ({ API_BASE_URL: "https://api.test", BACKEND_URL: "https://api.test" }));
jest.mock("@/utils/logger", () => ({
  __esModule: true,
  default: { activity: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock("@/utils/authEvents", () => ({ authEvents: { emitUnauthorized: jest.fn() } }));
// The broken phone: the module loads, but the connection was never assigned.
jest.mock("@/database", () => ({ db: undefined, userSites: {}, attendanceLogs: {} }));
// CacheManager.write logs and swallows database errors, it never throws.
jest.mock("@/services/CacheManager", () => ({
  cacheManager: { write: jest.fn(async () => {}), enqueue: jest.fn(async () => {}) },
}));
jest.mock("@/services/SiteResolver", () => ({
  isJouleCoolSite: () => true,
  siteResolver: { getSites: () => [], refresh: jest.fn(async () => {}) },
}));
jest.mock("drizzle-orm", () => ({ eq: () => null, and: () => null, desc: () => null }));
jest.mock("@react-native-community/netinfo", () => ({
  __esModule: true,
  default: { fetch: jest.fn(async () => ({ isConnected: true })), addEventListener: jest.fn(() => () => {}) },
}));
jest.mock("expo-location", () => ({
  Accuracy: { High: 4, BestForNavigation: 6 },
  getForegroundPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  requestForegroundPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  getCurrentPositionAsync: jest.fn(async () => ({ coords: { latitude: 20, longitude: 73.7 } })),
}));
jest.mock("@expo/ui/community/datetime-picker", () => ({ __esModule: true, default: () => null }));
jest.mock("expo-router", () => ({ router: { push: jest.fn(), replace: jest.fn() }, useIsFocused: () => true }));
jest.mock("expo-linear-gradient", () => ({ LinearGradient: () => null }));
jest.mock("@/services/LaunchHold", () => ({ useLaunchHold: () => {} }));
jest.mock("@/services/SiteSelection", () => ({ useSelectedSiteCode: () => [null, jest.fn()] }));
jest.mock("@/services/OpsDateRange", () => ({
  useOpsDateFloor: () => null,
  clampToFloor: (r: unknown) => r,
}));
jest.mock("@/services/HomeDashboardService", () => ({
  __esModule: true,
  default: {
    getSummary: jest.fn(async () => ({ data: null, fromCache: false })),
    getTeamToday: jest.fn(async () => ({ data: null })),
    getSla: jest.fn(async () => ({ data: null })),
  },
}));
jest.mock("@/services/SiteLogService", () => ({ __esModule: true, default: { runCleanup: jest.fn() } }));
jest.mock("@/services/NotificationService", () => ({
  fetchNotificationFeed: jest.fn(async () => ({ unread: 0, items: [] })),
}));
const mockAuth = { user: { user_id: "u1", id: "u1", role: "technician", name: "Op" }, signOut: jest.fn() };
jest.mock("@/contexts/AuthContext", () => ({ useAuth: () => mockAuth }));
jest.mock("@/contexts/AttendanceGateContext", () => ({
  useAttendanceGate: () => ({ isPrivileged: false, isPunchedIn: false, markPunchedIn: mockMarkPunchedIn }),
}));
jest.mock("@/contexts/PermissionsContext", () => ({ usePermissions: () => ({ canView: () => true }) }));
jest.mock("@/hooks/useAutoSync", () => {
  const { useEffect } = jest.requireActual("react");
  return { useAutoSync: (fn: () => void) => useEffect(() => void fn(), [fn]) };
});
jest.mock("@/hooks/useJoTheme", () => ({
  useJoTheme: () => new Proxy({}, { get: () => "#000000" }),
  makeJoStyles: () => () => ({}),
}));
jest.mock("@/components/jo/ui", () => ({
  DateButton: () => null,
  JoPage: ({ children }: { children: unknown }) => children,
  JoSheet: () => null,
  PrimaryButton: () => null,
  SheetOption: () => null,
  Shimmer: () => null,
  f: new Proxy({}, { get: () => () => ({}) }),
}));
jest.mock("@/components/jo/navInsets", () => ({ useNavInsets: () => ({ clearance: 0 }) }));
jest.mock("@/components/ReportPickerModal", () => ({ ReportPickerModal: () => null }));
jest.mock("@/components/home/RatingPromptCard", () => ({ RatingPromptCard: () => null }));
jest.mock("@/components/home/JoulePaysHome", () => ({ JoulePaysHome: () => null }));
jest.mock("@/components/home/HomeUI", () => ({
  BreachBanner: () => null,
  EfficiencyCard: () => null,
  HomeHeader: (p: { siteName: string }) => {
    mockHeader = p.siteName;
    return null;
  },
  OpsHero: () => null,
  ShiftHero: (p: NonNullable<typeof mockHero>) => {
    mockHero = p;
    return null;
  },
  SlaScoreCard: () => null,
  TeamCard: () => null,
  TechTiles: () => null,
  TicketCategoryCard: () => null,
}));

const openSession = () => ({
  id: "b73fcae0",
  user_id: "u1",
  site_code: "JCL-KIMSNASHIK",
  date: "2026-12-04",
  status: "Present",
  check_in_time: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
  check_out_time: null,
});

const respond = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const refusal = () =>
  respond(
    {
      success: false,
      error: "Please check out from your current session before checking in again",
      requiresCheckout: true,
      data: openSession(),
    },
    400,
  );

/** `today` is what GET …/today answers: the open session, or nothing. */
function server(today: () => unknown) {
  mockApiFetch.mockImplementation(async (url: string) => {
    if (url.endsWith("/today")) return respond({ success: true, data: today() });
    if (url.includes("/api/site-users/user/"))
      return respond({ success: true, data: [{ site_code: "JCL-KIMSNASHIK", site_name: "KIMS, Nashik" }] });
    if (url.includes("/validate-location/"))
      return respond({ success: true, data: { isValid: true, isWFH: false, allowedSites: [{ site_code: "JCL-KIMSNASHIK" }] } });
    if (url.endsWith("/check-in")) return refusal();
    return respond({ success: false });
  });
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  });

const alertMock = jest.spyOn(Alert, "alert").mockImplementation(() => {});
let tree: renderer.ReactTestRenderer | null = null;
async function mount() {
  await act(async () => {
    tree = renderer.create(<Dashboard />);
  });
  await flush();
}

beforeEach(() => {
  mockApiFetch.mockReset();
  mockMarkPunchedIn.mockClear();
  alertMock.mockClear();
  mockHero = null;
  mockHeader = null;
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

describe("Home with a local database that will not open", () => {
  it("shows the server's site name", async () => {
    server(openSession);
    await mount();
    expect(mockHeader).toBe("KIMS, Nashik");
  });

  it("offers End Day for the server's open session", async () => {
    server(openSession);
    await mount();
    expect(mockHero?.cta.label).toBe("End Day");
  });
});

describe("Start Day refused because a session is already open", () => {
  async function tapStartDayWhileStale() {
    server(() => null);
    await mount();
    await act(async () => {
      mockHero!.cta.onPress();
    });
    await flush();
  }

  it("switches Home to End Day", async () => {
    await tapStartDayWhileStale();
    expect(mockHero?.cta.label).toBe("End Day");
  });

  it("unlocks the app as punched in", async () => {
    await tapStartDayWhileStale();
    expect(mockMarkPunchedIn).toHaveBeenCalled();
  });

  it("saves the server's open session on the phone", async () => {
    await tapStartDayWhileStale();
    expect(cacheManager.write).toHaveBeenCalledWith("attendance", [
      expect.objectContaining({ id: "b73fcae0", check_out_time: undefined }),
    ]);
  });

  it("tells the operator they are already checked in", async () => {
    await tapStartDayWhileStale();
    expect(alertMock.mock.calls.at(-1)?.[0]).toBe("Already checked in");
  });
});
