// The JoulePays Home asks for "this billing month". The phone is never sent a
// site's Baseline cycle day, so when today's trend day does not name the month
// (a dashboard-only role) it places today from the server's dates for the
// calendar month (services/JoulePaysHomeService `billingMonthStep` and
// `placeToday`). Asking for the calendar month instead showed "This billing
// month has not started yet" on 3 Dec at a site whose month starts on the 8th.
//
// `today` is always injected: no wall clock.

const mockApiFetch = jest.fn();
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: { getItem: jest.fn(async () => null), setItem: jest.fn(async () => {}) },
}));
jest.mock("../utils/apiHelper", () => ({ apiFetch: (...args: any[]) => mockApiFetch(...args) }));
jest.mock("../constants/api", () => ({ API_BASE_URL: "https://api.test" }));
jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));

import JoulePaysHomeService, {
  billingMonthStep,
  electricityUnit,
  placeToday,
  type HomeLoaded,
} from "../services/JoulePaysHomeService";
import { istDateString } from "../utils/istDate";

/* ── The server's rules, copied from backend trendsheet/src/lib/cycle.ts as the oracle ── */

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const clamp = (y: number, m: number, d: number) => Math.min(d, daysIn(y, m));
const norm = (y: number, m: number) => {
  const i = y * 12 + (m - 1);
  return { y: Math.floor(i / 12), m: (i % 12) + 1 };
};
const addDays = (date: string, n: number) => {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + n * DAY_MS);
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
};
type Rule = { start: number | null; end: number | null };

/** Server `cycleMonth`, as "YYYY-MM". */
function serverCycleMonth(date: string, { start, end }: Rule): string {
  const [y, m, d] = date.split("-").map(Number);
  let shift = 0;
  if (start != null) {
    if (d < clamp(y, m, start)) shift = -1;
  } else if (end != null) {
    if (d > clamp(y, m, end)) shift = 1;
  }
  const n = norm(y, m + shift);
  return `${n.y}-${pad(n.m)}`;
}

/** Server `cycleBounds` for a month "YYYY-MM". */
function serverBounds(month: string, { start, end }: Rule): { first: string; last: string } {
  const [y, m] = month.split("-").map(Number);
  if (start != null) {
    const next = norm(y, m + 1);
    return { first: ymd(y, m, clamp(y, m, start)), last: addDays(ymd(next.y, next.m, clamp(next.y, next.m, start)), -1) };
  }
  if (end != null) {
    const prev = norm(y, m - 1);
    return { first: addDays(ymd(prev.y, prev.m, clamp(prev.y, prev.m, end)), 1), last: ymd(y, m, clamp(y, m, end)) };
  }
  return { first: ymd(y, m, 1), last: ymd(y, m, daysIn(y, m)) };
}

const monthBefore = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  const n = norm(y, m - 1);
  return `${n.y}-${pad(n.m)}`;
};
const nextMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  const n = norm(y, m + 1);
  return `${n.y}-${pad(n.m)}`;
};

/** A fake month fetch backed by the oracle: what the dashboard (no last day) or the day list would answer. */
function fakeServer(rule: Rule, fullDates: boolean) {
  const asked: string[] = [];
  const fetchMonth = async (month: string): Promise<HomeLoaded<{ first: string; last: string | null }>> => {
    asked.push(month);
    const b = serverBounds(month, rule);
    return { ok: true, data: { first: b.first, last: fullDates ? b.last : null }, isFromCache: false };
  };
  return { asked, fetchMonth, datesOf: (d: { first: string; last: string | null }) => d };
}

const START_8: Rule = { start: 8, end: null };

/* ── billingMonthStep ───────────────────────────────────────────────────── */

describe("billingMonthStep (dashboard dates: first day only)", () => {
  it("puts 3 Dec in November at a site whose month starts on the 8th", () => {
    expect(billingMonthStep("2026-12-03", "2026-12-08", null)).toBe(-1);
  });

  it("puts 7 Dec, the day before the start day, in November", () => {
    expect(billingMonthStep("2026-12-07", "2026-12-08", null)).toBe(-1);
  });

  it("puts 8 Dec, the start day itself, in December", () => {
    expect(billingMonthStep("2026-12-08", "2026-12-08", null)).toBe(0);
  });

  it("puts 31 Dec in December at a site whose month starts on the 8th", () => {
    expect(billingMonthStep("2026-12-31", "2026-12-08", null)).toBe(0);
  });

  it("puts 27 Feb in January when the start day is the 28th", () => {
    expect(billingMonthStep("2027-02-27", "2027-02-28", null)).toBe(-1);
  });

  it("puts 28 Feb in February when a start day of 31 is clamped to the month's end", () => {
    expect(billingMonthStep("2027-02-28", "2027-02-28", null)).toBe(0);
  });

  it("puts 29 Apr in March when a start day of 31 is clamped to 30 Apr", () => {
    expect(billingMonthStep("2027-04-29", "2027-04-30", null)).toBe(-1);
  });

  it("puts 8 Dec in January at a site whose month ends on the 7th", () => {
    expect(billingMonthStep("2026-12-08", "2026-11-08", null)).toBe(1);
  });

  it("puts 7 Dec in December at a site whose month ends on the 7th", () => {
    expect(billingMonthStep("2026-12-07", "2026-11-08", null)).toBe(0);
  });

  it("puts 28 Feb in February when an end day of 30 is clamped to the month's end", () => {
    // February 2027 at an end day of 30: 31 Jan to 28 Feb.
    expect(billingMonthStep("2027-02-28", "2027-01-31", null)).toBe(0);
  });

  it("keeps a day of a month starting on the 1st in it while it cannot have ended", () => {
    expect(billingMonthStep("2026-12-30", "2026-12-01", null)).toBe(0);
  });

  it("cannot tell on 31 Dec for a month starting on 1 Dec (an end day of 30 would end it)", () => {
    expect(billingMonthStep("2026-12-31", "2026-12-01", null)).toBeNull();
  });

  it("keeps the calendar month when the server sent no first day", () => {
    expect(billingMonthStep("2026-12-03", "", null)).toBe(0);
  });
});

describe("billingMonthStep (day list dates: first and last day)", () => {
  it("puts 8 Dec in January when the month's last day is 7 Dec", () => {
    expect(billingMonthStep("2026-12-08", "2026-11-08", "2026-12-07")).toBe(1);
  });

  it("puts 31 Dec in December for a calendar month", () => {
    expect(billingMonthStep("2026-12-31", "2026-12-01", "2026-12-31")).toBe(0);
  });
});

describe("billingMonthStep against the server's rules", () => {
  // Every date of 2026 to 2028 (2028 is a leap year), every start day, every
  // end day and the plain calendar month.
  const rules: Rule[] = [
    { start: null, end: null },
    ...Array.from({ length: 31 }, (_, i) => ({ start: i + 1, end: null })),
    ...Array.from({ length: 31 }, (_, i) => ({ start: null, end: i + 1 })),
  ];
  const dates: string[] = [];
  for (let d = "2026-01-01"; d <= "2028-12-31"; d = addDays(d, 1)) dates.push(d);

  /** Where the Home would land with these dates, asking for M+1 only when told to. */
  const placed = (today: string, rule: Rule, fullDates: boolean): string => {
    const month = today.slice(0, 7);
    const here = serverBounds(month, rule);
    const step = billingMonthStep(today, here.first, fullDates ? here.last : null);
    if (step === -1) return monthBefore(month);
    if (step === 1) return nextMonth(month);
    if (step === 0) return month;
    return today >= serverBounds(nextMonth(month), rule).first ? nextMonth(month) : month;
  };

  it("agrees with the server for every date and cycle day from the first day alone", () => {
    const wrong = rules.flatMap((rule) =>
      dates.filter((d) => placed(d, rule, false) !== serverCycleMonth(d, rule)).map((d) => `${JSON.stringify(rule)} ${d}`),
    );
    expect(wrong).toEqual([]);
  });

  it("agrees with the server for every date and cycle day from the full dates", () => {
    const wrong = rules.flatMap((rule) =>
      dates.filter((d) => placed(d, rule, true) !== serverCycleMonth(d, rule)).map((d) => `${JSON.stringify(rule)} ${d}`),
    );
    expect(wrong).toEqual([]);
  });

  it("only needs the next month's dates on the 29th to the 31st", () => {
    const days = new Set(
      rules.flatMap((rule) =>
        dates
          .filter((d) => billingMonthStep(d, serverBounds(d.slice(0, 7), rule).first, null) === null)
          .map((d) => Number(d.slice(8, 10))),
      ),
    );
    expect([...days].every((day) => day >= 29)).toBe(true);
  });
});

describe("today in IST decides the billing month", () => {
  it("is still 7 Dec, and November's month, at 23:59:59 IST", () => {
    const today = istDateString("2026-12-07T18:29:59.999Z");
    expect(billingMonthStep(today, serverBounds(today.slice(0, 7), START_8).first, null)).toBe(-1);
  });

  it("is 8 Dec, and December's month, at midnight IST (18:30 UTC the day before)", () => {
    const today = istDateString("2026-12-07T18:30:00.000Z");
    expect(billingMonthStep(today, serverBounds(today.slice(0, 7), START_8).first, null)).toBe(0);
  });
});

/* ── placeToday ─────────────────────────────────────────────────────────── */

describe("placeToday", () => {
  it("answers with November on 3 Dec at a site whose month starts on the 8th", async () => {
    const s = fakeServer(START_8, false);
    const r = await placeToday("2026-12-03", s.fetchMonth, s.datesOf);
    expect(r.month).toBe("2026-11");
  });

  it("asks for December, then November, on 3 Dec at a site whose month starts on the 8th", async () => {
    const s = fakeServer(START_8, false);
    await placeToday("2026-12-03", s.fetchMonth, s.datesOf);
    expect(s.asked).toEqual(["2026-12", "2026-11"]);
  });

  it("asks once when today is in the month named after it", async () => {
    const s = fakeServer(START_8, false);
    await placeToday("2026-12-10", s.fetchMonth, s.datesOf);
    expect(s.asked).toEqual(["2026-12"]);
  });

  it("answers with January on 31 Dec at a site whose month ends on the 30th", async () => {
    const s = fakeServer({ start: null, end: 30 }, false);
    const r = await placeToday("2026-12-31", s.fetchMonth, s.datesOf);
    expect(r.month).toBe("2027-01");
  });

  it("answers with December on 31 Dec for a calendar month, after checking January", async () => {
    const s = fakeServer({ start: null, end: null }, false);
    const r = await placeToday("2026-12-31", s.fetchMonth, s.datesOf);
    expect([r.month, s.asked]).toEqual(["2026-12", ["2026-12", "2027-01"]]);
  });

  it("shows the calendar month when January cannot be read on 31 Dec", async () => {
    const fetchMonth = async (month: string): Promise<HomeLoaded<{ first: string; last: null }>> =>
      month === "2026-12"
        ? { ok: true, data: { first: "2026-12-01", last: null }, isFromCache: false }
        : { ok: false, offline: true, error: "No connection" };
    const r = await placeToday("2026-12-31", fetchMonth, (d) => d);
    expect([r.ok, r.month]).toEqual([true, "2026-12"]);
  });

  it("passes on a failure for the calendar month, named by it", async () => {
    const fetchMonth = async (): Promise<HomeLoaded<{ first: string; last: null }>> => ({
      ok: false,
      offline: false,
      error: "HTTP 403",
    });
    const r = await placeToday("2026-12-03", fetchMonth, (d) => d);
    expect(r).toEqual({ ok: false, offline: false, error: "HTTP 403", month: "2026-12" });
  });

  it("passes on a failure for the month before, named by that month", async () => {
    const fetchMonth = async (month: string): Promise<HomeLoaded<{ first: string; last: null }>> =>
      month === "2026-12"
        ? { ok: true, data: { first: "2026-12-08", last: null }, isFromCache: false }
        : { ok: false, offline: true, error: "No connection" };
    const r = await placeToday("2026-12-03", fetchMonth, (d) => d);
    expect([r.ok, r.month]).toEqual([false, "2026-11"]);
  });
});

/* ── The dashboard request (dashboard-only roles) ───────────────────────── */

const respond = (json: unknown) => ({ ok: true, status: 200, json: async () => json });
const dashboard = (month: string, from: string) => ({
  success: true,
  data: { period: "month", month, yesterday: "2026-12-02", sites: [{ site_code: "APLINDR", from, to: "2026-12-02", started: from <= "2026-12-02" }] },
});

describe("getContractNow", () => {
  beforeEach(() => mockApiFetch.mockReset());

  it("reads November's dashboard on 3 Dec at a site whose month starts on the 8th", async () => {
    mockApiFetch.mockImplementation(async (url: string) =>
      respond(url.includes("month=2026-12") ? dashboard("2026-12", "2026-12-08") : dashboard("2026-11", "2026-11-08")),
    );
    const r = await JoulePaysHomeService.getContractNow("u1", "APLINDR", "2026-12-03", null);
    expect([r.month, r.ok && r.data.site.from]).toEqual(["2026-11", "2026-11-08"]);
  });

  it("asks once for the month today's trend day names", async () => {
    mockApiFetch.mockImplementation(async () => respond(dashboard("2026-11", "2026-11-08")));
    await JoulePaysHomeService.getContractNow("u1", "APLINDR", "2026-12-03", "2026-11");
    expect(mockApiFetch.mock.calls.map((c) => c[0])).toEqual([
      "https://api.test/api/trend-sheet/dashboard?period=month&month=2026-11",
    ]);
  });
});

/* ── Electricity's unit ─────────────────────────────────────────────────── */

describe("electricityUnit", () => {
  it("is the unit the site records Electricity in", () => {
    expect(
      electricityUnit([
        { category: "dg", unit: "kWh" },
        { category: "electricity", unit: "kVAh" },
      ]),
    ).toBe("kVAh");
  });

  it("is null when the site list has no Electricity", () => {
    expect(electricityUnit([{ category: "dg", unit: "kWh" }])).toBeNull();
  });

  it("is null when the site list is not loaded", () => {
    expect(electricityUnit(undefined)).toBeNull();
  });

  it("is null for an empty unit", () => {
    expect(electricityUnit([{ category: "electricity", unit: " " }])).toBeNull();
  });
});
