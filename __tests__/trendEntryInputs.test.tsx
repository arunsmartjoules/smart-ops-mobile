/**
 * Regression tests for three trend sheet input bugs, through the real entry
 * screens (same stubs as trendEntryScreens.test.tsx):
 * - re-saving Electricity must not send a carried opening reading as "typed"
 *   (the server keeps a typed opening as a meter swap);
 * - a DG figure worked out from the other side is never the text a keystroke
 *   is added to;
 * - a decimal comma ("12,5") is read as a decimal, not dropped.
 */
import React from "react";
import { Keyboard, TextInput } from "react-native";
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
  const { Pressable: P, Text: T, View: V } = require("react-native");
  const Box = (p: any) => R.createElement(V, null, p.children);
  const Button = ({ label, onPress, busy }: any) =>
    R.createElement(P, { onPress, disabled: !!busy, accessibilityRole: "button", accessibilityLabel: label }, R.createElement(T, null, label));
  const theme = new Proxy({}, { get: () => "#000" });
  return {
    Card: Box,
    JoPage: Box,
    PrimaryButton: Button,
    SecondaryButton: Button,
    IconButton: ({ label, onPress }: any) => R.createElement(P, { onPress, accessibilityLabel: label }),
    EmptyState: ({ title, sub }: any) => R.createElement(T, null, `${title} ${sub ?? ""}`),
    Shimmer: () => null,
    f: { d: () => ({}), t: () => ({}), m: () => ({}) },
    useJoTheme: () => theme,
  };
});

jest.mock("@/components/sitelogs/LogsKit", () => {
  const R = require("react");
  const { Text: T, TextInput: TI, View: V } = require("react-native");
  return {
    EntryHeader: ({ title, sub }: any) => R.createElement(T, null, `${title} · ${sub ?? ""}`),
    NumberField: ({ label, value, onChangeText, onBlur, editable }: any) =>
      R.createElement(TI, { accessibilityLabel: label, value, onChangeText, onBlur, editable }),
    FormSheet: ({ visible, title, children, footer }: any) =>
      visible ? R.createElement(V, null, R.createElement(T, null, `Sheet: ${title}`), children, footer) : null,
    ReadOnlyEntry: ({ what }: any) => R.createElement(T, null, `View-only mode: ${what}`),
  };
});

jest.mock("@/contexts/AttendanceGateContext", () => ({ useAttendanceGate: () => ({ canEdit: true }) }));
jest.mock("@/contexts/PermissionsContext", () => ({
  usePermissions: () => ({ canView: () => true, can: () => true }),
}));
jest.mock("@/services/SyncEngine", () => ({
  __esModule: true,
  default: { holdPulls: () => () => {}, flushQueue: jest.fn(async () => {}) },
}));
jest.mock("@/services/UpdateService", () => ({ __esModule: true, default: { checkForUpdate: jest.fn(), fetchUpdate: jest.fn() } }));
jest.mock("@/services/StoreUpdateService", () => ({ __esModule: true, default: { check: jest.fn(async () => false) } }));
jest.mock("@/utils/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/utils/istDate", () => ({ istTodayString: () => "2026-11-15" }));
jest.mock("@/hooks/useNetworkStatus", () => ({
  useNetworkStatus: () => ({ isConnected: true, isInternetReachable: true }),
}));

let mockView: any = null;
const mockSaveCategory = jest.fn(async (..._args: any[]) => ({}));
let mockListeners: (() => void)[] = [];
jest.mock("@/services/TrendSheetService", () => ({
  __esModule: true,
  default: {
    viewFromCache: jest.fn(async () => mockView),
    fetchDay: jest.fn(async () => ({ ok: true, data: {} })),
    saveCategory: (...args: any[]) => mockSaveCategory(...args),
    enteredDatesOnPhone: jest.fn(async () => new Set<string>()),
    deleteEntry: jest.fn(async () => ({ ok: true, deleted: true })),
  },
  subscribeTrendSheet: (listener: () => void) => {
    mockListeners.push(listener);
    return () => {
      mockListeners = mockListeners.filter((l) => l !== listener);
    };
  },
  isTrendCalcOutdated: () => false,
}));

import TrendElectricity from "../app/trend-electricity";
import TrendDg from "../app/trend-dg";
import TrendFuel from "../app/trend-fuel";
import { groupedText } from "../components/trend/ReadingField";
import { setRouteParams } from "../utils/routeParams";
import { previewSave, viewOfContext, type TrendDayContext, type TrendDayView, type TrendSaveBody } from "../utils/trendSheet";

const SITE = "APLMAIN";
const DAY = "2026-11-15";

const blockOf = (extra: any) => ({
  name: extra.block_id,
  entry_mode: "readings",
  typed: null,
  opening_reading: null,
  opening_date: null,
  final_reading: null,
  mf: null,
  add_adjustment: 0,
  deduct_adjustment: 0,
  carried_from: null,
  quantity: null,
  litres: null,
  mismatch: null,
  ...extra,
});

const categoryOf = (extra: any) => ({
  label: extra.category,
  unit: "kWh",
  kind: "meter",
  entered: false,
  entered_by_name: null,
  entered_at: null,
  pending_inputs: [],
  consumption: null,
  adjustment: 0,
  saving: null,
  saving_pct: null,
  not_used: false,
  provisional: false,
  blocks: [],
  ...extra,
});

/** One Electricity meter carried from yesterday, a DG at 3.2 kWh per litre, and Diesel. */
function day(mainOpening = 53064.46): TrendDayContext {
  return {
    site_code: SITE,
    date: DAY,
    is_sunday: true,
    cycle_month: "2026-11",
    status: "missing",
    categories_expected: 3,
    categories_entered: 0,
    editable: true,
    calc_version: 1,
    categories: [
      categoryOf({
        category: "electricity",
        label: "Electricity",
        baseline: 35988.88,
        target_pct: 21,
        manual_allowed: false,
        blocks: [
          blockOf({ block_id: "main", name: "Main Block", opening_reading: mainOpening, opening_date: "2026-11-14", mf: 3000, carried_from: "2026-11-14" }),
        ],
      }),
      categoryOf({ category: "dg", label: "DG", kind: "dg", dg_factor: 3.2, blocks: [blockOf({ block_id: "dg1", name: "Main Block", entry_mode: null })] }),
      categoryOf({
        category: "diesel",
        label: "Diesel",
        unit: "L",
        kind: "fuel",
        baseline: 287.6,
        blocks: [blockOf({ block_id: "boiler", name: "Boiler", entry_mode: null })],
      }),
    ],
  } as TrendDayContext;
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

async function open(Screen: React.ComponentType, route: string, view: TrendDayView, params: Record<string, string> = {}) {
  mockView = view;
  setRouteParams(route, { siteCode: SITE, date: DAY, ...params });
  let tree!: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<Screen />);
    await settle();
  });
  return tree;
}

const field = (tree: renderer.ReactTestRenderer, label: string) =>
  tree.root.findAll((n) => (n.type as any) === TextInput && n.props.accessibilityLabel === label)[0];

const type = async (tree: renderer.ReactTestRenderer, label: string, value: string) => {
  await act(async () => {
    field(tree, label).props.onChangeText(value);
  });
};

const focus = async (tree: renderer.ReactTestRenderer, label: string) => {
  await act(async () => {
    field(tree, label).props.onFocus();
  });
};

const press = async (tree: renderer.ReactTestRenderer, label: string) => {
  const target = tree.root.findAll((n) => n.props.accessibilityLabel === label && typeof n.props.onPress === "function")[0];
  await act(async () => {
    target.props.onPress();
    await settle();
  });
};

/** What Save handed to the service for the first block. */
const sentBlock = () => mockSaveCategory.mock.calls[0]?.[3].blocks[0];

const FACTOR_SHEET = "Edit factor and adjustments for Main Block. × 3,000, no adjustment";

/** The Electricity form reopened from an entry this phone saved and has not sent. */
function unsent(body: TrendSaveBody, sync: "pending" | "failed" = "pending"): TrendDayView {
  const base = viewOfContext(day());
  const view = sync === "pending" ? previewSave(base, "electricity", body) : base;
  view.categories[0] = { ...view.categories[0]!, sync, sync_error: null, draft: body };
  return view;
}

beforeEach(() => {
  jest.spyOn(Keyboard, "addListener").mockImplementation((() => ({ remove: () => {} })) as any);
  mockListeners = [];
  mockSaveCategory.mockClear();
});

describe("Electricity opening reading on re-save", () => {
  const carriedEntry: TrendSaveBody = {
    client_saved_at: "2026-11-15T06:00:00.000Z",
    calc_version: 1,
    blocks: [{ block_id: "main", final_reading: 53073.41, opening_source: "carried" }],
  };

  it("keeps a carried opening carried when the sheet of an unsent entry is saved untouched", async () => {
    const tree = await open(TrendElectricity, "/trend-electricity", unsent(carriedEntry));
    await press(tree, FACTOR_SHEET);
    await press(tree, "Save changes");
    await press(tree, "Save electricity");
    expect(sentBlock()).toEqual({ block_id: "main", final_reading: 53073.41, opening_source: "carried" });
  });

  it("keeps a carried opening carried when the sheet of a refused entry is saved untouched", async () => {
    const tree = await open(TrendElectricity, "/trend-electricity", unsent(carriedEntry, "failed"));
    await press(tree, FACTOR_SHEET);
    await press(tree, "Save changes");
    await press(tree, "Save electricity");
    expect(sentBlock()).toEqual({ block_id: "main", final_reading: 53073.41, opening_source: "carried" });
  });

  it("sends the new carried opening, not the old one, when the carry moves after only the factor was changed", async () => {
    const tree = await open(TrendElectricity, "/trend-electricity", viewOfContext(day()));
    await type(tree, "Today", "53080");
    await press(tree, FACTOR_SHEET);
    await type(tree, "Multiplying factor", "1500");
    await press(tree, "Save changes");
    // An earlier day synced and corrected yesterday's closing: the carry moves under the open form.
    mockView = viewOfContext(day(53070));
    await act(async () => {
      mockListeners.forEach((l) => l());
      await settle();
    });
    await press(tree, "Save electricity");
    expect(sentBlock()).toEqual({ block_id: "main", final_reading: 53080, opening_source: "carried", mf: 1500 });
  });

  it("sends an opening typed in an unsent entry as typed again", async () => {
    const swapped: TrendSaveBody = {
      ...carriedEntry,
      blocks: [{ block_id: "main", final_reading: 12.5, opening_source: "typed", initial_reading: 2, mf: 1500 }],
    };
    const tree = await open(TrendElectricity, "/trend-electricity", unsent(swapped));
    await press(tree, "Save electricity");
    expect(sentBlock()).toEqual({ block_id: "main", final_reading: 12.5, opening_source: "typed", initial_reading: 2, mf: 1500 });
  });

  it("sends an opening changed in the sheet as typed", async () => {
    const tree = await open(TrendElectricity, "/trend-electricity", viewOfContext(day()));
    await press(tree, FACTOR_SHEET);
    await type(tree, "Opening reading", "2");
    await press(tree, "Save changes");
    await type(tree, "Today", "12.5");
    await press(tree, "Save electricity");
    expect(sentBlock()).toEqual({ block_id: "main", final_reading: 12.5, opening_source: "typed", initial_reading: 2 });
  });
});

describe("DG calculated side", () => {
  const openDg = () => open(TrendDg, "/trend-dg", viewOfContext(day()));

  it("leaves the calculated litres out of the text being typed in", async () => {
    const tree = await openDg();
    await type(tree, "Units generated", "100");
    await focus(tree, "Diesel used, calculated");
    expect(field(tree, "Diesel used, calculated").props.value).toBe("");
  });

  it("shows the calculated litres as the placeholder while the field is typed in", async () => {
    const tree = await openDg();
    await type(tree, "Units generated", "100");
    await focus(tree, "Diesel used, calculated");
    expect(field(tree, "Diesel used, calculated").props.placeholder).toBe("31.25");
  });

  it("shows the calculated litres in the field while it is left", async () => {
    const tree = await openDg();
    await type(tree, "Units generated", "100");
    expect(field(tree, "Diesel used, calculated").props.value).toBe("31.25");
  });

  it("saves what was typed over the calculated litres, not the two run together", async () => {
    const tree = await openDg();
    await type(tree, "Units generated", "100");
    await focus(tree, "Diesel used, calculated");
    // The keystrokes land on an empty field, so the text handed on is only what was typed.
    await type(tree, "Diesel used, calculated", "35");
    await press(tree, "Save DG");
    expect(mockSaveCategory).toHaveBeenCalledWith(SITE, DAY, "dg", {
      not_used: false,
      blocks: [{ block_id: "dg1", litres: 35, quantity: 100 }],
    });
  });
});

describe("decimal comma", () => {
  it("saves a reading typed with a decimal comma as a decimal", async () => {
    const tree = await open(TrendFuel, "/trend-fuel", viewOfContext(day()), { category: "diesel" });
    await type(tree, "Diesel used", "12,5");
    await press(tree, "Save diesel");
    expect(mockSaveCategory).toHaveBeenCalledWith(SITE, DAY, "diesel", { not_used: false, blocks: [{ block_id: "boiler", quantity: 12.5 }] });
  });

  it("refuses a comma that is neither grouping nor a decimal comma", async () => {
    const tree = await open(TrendFuel, "/trend-fuel", viewOfContext(day()), { category: "diesel" });
    await type(tree, "Diesel used", "12,3456");
    await press(tree, "Save diesel");
    expect(mockSaveCategory).not.toHaveBeenCalled();
  });

  it("shows a decimal comma reading grouped with its decimals once the field is left", () => {
    expect(groupedText("1234,5")).toBe("1,234.5");
  });

  it("shows an Indian grouped reading unchanged once the field is left", () => {
    expect(groupedText("1,23,456")).toBe("1,23,456");
  });
});
