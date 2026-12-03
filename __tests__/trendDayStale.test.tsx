/**
 * useTrendDay (components/trend/TrendKit) with a day cached on the phone and
 * a refresh that fails. Regression: every failure showed the cached copy as
 * "No connection", including a server refusal (403/404) or a server error.
 * Only a request that never reached the server is "no connection" (`stale`).
 * Mocks mirror __tests__/trendEntryScreens.test.tsx.
 */
import React, { useEffect } from "react";
import { Text } from "react-native";
import renderer, { act } from "react-test-renderer";

jest.mock("expo-router", () => ({
  router: { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: () => true },
  useFocusEffect: () => {},
}));
jest.mock("expo-haptics", () => ({
  notificationAsync: jest.fn(async () => {}),
  NotificationFeedbackType: { Success: "success", Warning: "warning" },
}));
jest.mock("react-native-keyboard-controller", () => {
  const R = require("react");
  const { View: V } = require("react-native");
  return { KeyboardAvoidingView: (p: any) => R.createElement(V, null, p.children) };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock("@/components/jo/Bx", () => ({ Bx: () => null }));
jest.mock("@/components/jo/ui", () => {
  const R = require("react");
  const { View: V } = require("react-native");
  const Box = (p: any) => R.createElement(V, null, p.children);
  return {
    Card: Box,
    JoPage: Box,
    PrimaryButton: Box,
    SecondaryButton: Box,
    IconButton: Box,
    EmptyState: Box,
    Shimmer: () => null,
    f: { d: () => ({}), t: () => ({}), m: () => ({}) },
    useJoTheme: () => new Proxy({}, { get: () => "#000" }),
  };
});
jest.mock("@/components/sitelogs/LogsKit", () => ({}));
jest.mock("@/contexts/AttendanceGateContext", () => ({ useAttendanceGate: () => ({ canEdit: true }) }));
jest.mock("@/contexts/PermissionsContext", () => ({
  usePermissions: () => ({ canView: () => true, can: () => true }),
}));
jest.mock("@/services/SyncEngine", () => ({
  __esModule: true,
  default: { holdPulls: jest.fn(() => () => {}), flushQueue: jest.fn(async () => {}) },
}));
jest.mock("@/services/UpdateService", () => ({ __esModule: true, default: { checkForUpdate: jest.fn(), fetchUpdate: jest.fn() } }));
jest.mock("@/services/StoreUpdateService", () => ({ __esModule: true, default: { check: jest.fn(async () => false) } }));
jest.mock("@/utils/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/utils/istDate", () => ({ istTodayString: () => "2026-11-15" }));
jest.mock("@/hooks/useNetworkStatus", () => ({
  useNetworkStatus: () => ({ isConnected: true, isInternetReachable: true }),
}));

/** The phone's copy of the day; only its identity matters to the hook. */
const mockCached = { site_code: "APLMAIN", date: "2026-11-15", categories: [] };
const mockFetchDay = jest.fn();
let mockListeners: (() => void)[] = [];
jest.mock("@/services/TrendSheetService", () => ({
  __esModule: true,
  default: {
    viewFromCache: jest.fn(async () => mockCached),
    fetchDay: (...args: any[]) => mockFetchDay(...args),
  },
  subscribeTrendSheet: (listener: () => void) => {
    mockListeners.push(listener);
    return () => {
      mockListeners = mockListeners.filter((l) => l !== listener);
    };
  },
  isTrendCalcOutdated: () => false,
}));

import { useTrendDay, type TrendDayState } from "../components/trend/TrendKit";

let latest: TrendDayState | null = null;
const report = (state: TrendDayState) => {
  latest = state;
};
function Probe({ onState }: { onState: (state: TrendDayState) => void }) {
  const day = useTrendDay("APLMAIN", "2026-11-15");
  useEffect(() => onState(day));
  return <Text>{day.status}</Text>;
}

const flush = () => new Promise((r) => setImmediate(r));

let tree: renderer.ReactTestRenderer | null = null;

async function load(): Promise<TrendDayState> {
  await act(async () => {
    tree = renderer.create(<Probe onState={report} />);
    await flush();
  });
  await act(async () => {
    await flush();
  });
  return latest!;
}

afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

/** What the hook exposes, without the reload function. */
const shown = (s: TrendDayState) => ({ view: s.view ? "cached" : null, status: s.status, error: s.error, stale: s.stale });

beforeEach(() => {
  latest = null;
  mockListeners = [];
  mockFetchDay.mockReset();
});

describe("useTrendDay: the refresh failed and the day is cached", () => {
  it("shows the phone's copy as no connection when the request never reached the server", async () => {
    mockFetchDay.mockResolvedValue({ ok: false, error: "No connection", status: null });
    expect(shown(await load())).toEqual({ view: "cached", status: "ready", error: null, stale: true });
  });

  it("shows the server's refusal, not no connection, when the server refuses the day", async () => {
    mockFetchDay.mockResolvedValue({ ok: false, error: "You no longer have access to this site", status: 403 });
    expect(shown(await load())).toEqual({
      view: null,
      status: "error",
      error: "You no longer have access to this site",
      stale: false,
    });
  });

  it("keeps the phone's copy with the server's error, not no connection, when the server is failing", async () => {
    mockFetchDay.mockResolvedValue({ ok: false, error: "HTTP 503", status: 503 });
    expect(shown(await load())).toEqual({ view: "cached", status: "ready", error: "HTTP 503", stale: false });
  });

  it("keeps a refusal on screen when the cache changes afterwards", async () => {
    mockFetchDay.mockResolvedValue({ ok: false, error: "Site is not set up", status: 404 });
    await load();
    await act(async () => {
      mockListeners.forEach((l) => l());
      await flush();
    });
    expect(shown(latest!).status).toBe("error");
  });
});
