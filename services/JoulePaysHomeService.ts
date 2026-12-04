/**
 * Data for the JoulePays Home (components/home/JoulePaysHome): the site's
 * billing month from the trend sheet, read-only.
 *
 * - `getMonth`: `GET /api/trend-sheet/entry/:site/days?month=` (the month
 *   screen's call, gated on `trend_sheet_entry`).
 * - `getContract`: the site's row of `GET /api/trend-sheet/dashboard`
 *   (gated on `trend_sheet_dashboard`; it carries revenue, so it is only
 *   asked for by roles that can see the savings dashboard).
 * - `getMonthNow` / `getContractNow`: the same, for the billing month that
 *   holds today. The phone is never sent a site's cycle day, so unless
 *   today's trend day names the month, the answer's own dates place today
 *   (`billingMonthStep`).
 *
 * Offline behaviour is "last good answer", as for the JouleCool Home
 * (HomeDashboardService): every successful answer is kept in AsyncStorage per
 * user + site + month and served back flagged `isFromCache` when the request
 * fails. AsyncStorage is wiped on sign-out, so a shared phone never shows the
 * previous person's figures.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { apiFetch } from "@/utils/apiHelper";
import { API_BASE_URL } from "@/constants/api";
import logger from "@/utils/logger";
import { pickContractSite, type JoulePaysContract } from "@/utils/joulePaysHome";
import type { TrendDayList } from "@/utils/trendSheet";

const MODULE = "JOULEPAYS_HOME";
const CACHE_PREFIX = "joulepays_home:v1:";

export type HomeLoaded<T> =
  | { ok: true; data: T; isFromCache: boolean }
  /** `offline`: no answer and nothing cached. */
  | { ok: false; offline: boolean; error: string };

async function readCache<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(CACHE_PREFIX + key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeCache(key: string, value: unknown): void {
  AsyncStorage.setItem(CACHE_PREFIX + key, JSON.stringify(value)).catch(() => {});
}

/**
 * One GET with the cache behind it. A 4xx answer (no access, site not set up)
 * is passed on as an error and never replaced by a cached copy: the cache is
 * for a missing network, not for a refusal.
 */
async function load<T>(
  cacheKey: string,
  url: string,
  read: (data: unknown) => T | null,
): Promise<HomeLoaded<T>> {
  try {
    const res = await apiFetch(url);
    const body = await res.json().catch(() => null);
    if (res.ok && body?.success) {
      const data = read(body.data);
      if (data != null) {
        writeCache(cacheKey, data);
        return { ok: true, data, isFromCache: false };
      }
      return { ok: false, offline: false, error: "The answer had nothing for this site." };
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      return { ok: false, offline: false, error: body?.error || `HTTP ${res.status}` };
    }
  } catch (error) {
    logger.warn("JoulePaysHomeService: request failed", { module: MODULE, url, error });
  }
  const cached = await readCache<T>(cacheKey);
  if (cached != null) return { ok: true, data: cached, isFromCache: true };
  return { ok: false, offline: true, error: "No connection" };
}

function isDayList(v: unknown): v is TrendDayList {
  if (!v || typeof v !== "object") return false;
  const d = v as Partial<TrendDayList>;
  return typeof d.from === "string" && typeof d.to === "string" && Array.isArray(d.days) && !!d.summary;
}

/** The site's billing month by name ("YYYY-MM"), day by day, with its Electricity summary. */
function getMonth(userId: string, siteCode: string, month: string): Promise<HomeLoaded<TrendDayList>> {
  return load(
    `${userId}:${siteCode}:days:${month}`,
    `${API_BASE_URL}/api/trend-sheet/entry/${encodeURIComponent(siteCode)}/days?month=${encodeURIComponent(month)}`,
    (data) => (isDayList(data) ? data : null),
  );
}

/** The site's contract figures for its billing month by name ("YYYY-MM"), up to yesterday. */
function getContract(userId: string, siteCode: string, month: string): Promise<HomeLoaded<JoulePaysContract>> {
  return load(
    `${userId}:${siteCode}:contract:${month}`,
    `${API_BASE_URL}/api/trend-sheet/dashboard?period=month&month=${encodeURIComponent(month)}`,
    (data) => pickContractSite(data, siteCode),
  );
}

/* ── Which billing month holds today ───────────────────────────────────── */

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const YM = /^\d{4}-\d{2}$/;
const pad2 = (n: number) => String(n).padStart(2, "0");
/** Days in a calendar month, `month` 1 to 12 (0 is December of the year before). */
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/**
 * Where `today` falls against the billing month named after today's calendar
 * month (call it M): -1 the month before M, 0 M itself, 1 the month after, or
 * null when these dates cannot tell (then M+1's first day decides).
 *
 * A billing month is named by the calendar month it is filed under, and the
 * server places a site's days by its Baseline cycle day (backend
 * trendsheet/src/lib/cycle.ts, `cycleBounds`), which the phone is never sent.
 * What the phone does get is M's dates: `first` is M's first day, and `last`
 * its last day when the answer gives it in full (the day list's `to`). The
 * dashboard caps `to` at yesterday, so it passes `last` as null and the rule
 * is read back from `first`:
 *
 * - `first` inside M: a start day rule. M runs into the next calendar month,
 *   so today is in M once `first` has come.
 * - `first` in the month before M: an end day rule, and `first` is exactly the
 *   day after the end day (a clamped end day would have given M's 1st). M
 *   ends on that day of M, or M's last day in a shorter month.
 * - `first` on M's 1st: a calendar month, start day 1, or an end day at or
 *   past the previous month's length. M then ends no earlier than the shorter
 *   of the two months' lengths; only a later day needs M+1's first day.
 *
 * `today` is the IST calendar date "YYYY-MM-DD". A `first` that is not a date
 * (a server without the field) cannot place today: the calendar month, as
 * before.
 */
export function billingMonthStep(today: string, first: string, last: string | null): -1 | 0 | 1 | null {
  if (!YMD.test(today) || !YMD.test(first)) return 0;
  if (today < first) return -1;
  if (last != null && YMD.test(last)) return today > last ? 1 : 0;

  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const day = Number(today.slice(8, 10));
  const monthStart = `${today.slice(0, 7)}-01`;
  if (first > monthStart) return 0;
  if (first < monthStart) {
    const endDay = Number(first.slice(8, 10)) - 1;
    return day > Math.min(endDay, daysInMonth(year, month)) ? 1 : 0;
  }
  return day <= Math.min(daysInMonth(year, month - 1), daysInMonth(year, month)) ? 0 : null;
}

/** "YYYY-MM" moved by whole months. */
function addMonths(month: string, by: number): string {
  const total = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + by;
  return `${Math.floor(total / 12)}-${pad2((total % 12) + 1)}`;
}

/** An answer together with the billing month it is for ("YYYY-MM"). */
export type Placed<T> = HomeLoaded<T> & { month: string };

/**
 * The answer for the billing month that holds `today`: ask for the month named
 * after today's calendar month, read where today falls from its dates, and
 * ask for the month before or after when today is not in it. At most two
 * requests (each with the cache behind it).
 */
export async function placeToday<T>(
  today: string,
  fetchMonth: (month: string) => Promise<HomeLoaded<T>>,
  datesOf: (data: T) => { first: string; last: string | null },
): Promise<Placed<T>> {
  const month = today.slice(0, 7);
  const here = await fetchMonth(month);
  if (!here.ok) return { ...here, month };
  const { first, last } = datesOf(here.data);
  const step = billingMonthStep(today, first, last);
  if (step === 0) return { ...here, month };

  const otherMonth = addMonths(month, step ?? 1);
  const other = await fetchMonth(otherMonth);
  if (step !== null) return { ...other, month: otherMonth };
  // M's dates could not tell: M+1 holds today once it has begun. With no
  // answer for M+1, M is the one to show: it is right for every site billed
  // by calendar month, and wrong only on the last day or two of a month for a
  // site whose end day equals the previous month's length.
  if (!other.ok) return { ...here, month };
  const nextFirst = datesOf(other.data).first;
  return YMD.test(nextFirst) && today >= nextFirst ? { ...other, month: otherMonth } : { ...here, month };
}

/**
 * The site's day list for the billing month that holds `today`. `known` is
 * that month by name when the phone already has it (today's trend day says
 * it); otherwise the day list's own dates place today.
 */
function getMonthNow(
  userId: string,
  siteCode: string,
  today: string,
  known: string | null,
): Promise<Placed<TrendDayList>> {
  if (known && YM.test(known)) return getMonth(userId, siteCode, known).then((r) => ({ ...r, month: known }));
  return placeToday(
    today,
    (m) => getMonth(userId, siteCode, m),
    (list) => ({ first: list.from, last: list.to }),
  );
}

/**
 * The site's contract figures for the billing month that holds `today`, for
 * roles that see only the dashboard (no trend day to name the month): the
 * site row's `from` places today.
 */
function getContractNow(
  userId: string,
  siteCode: string,
  today: string,
  known: string | null,
): Promise<Placed<JoulePaysContract>> {
  if (known && YM.test(known)) return getContract(userId, siteCode, known).then((r) => ({ ...r, month: known }));
  return placeToday(
    today,
    (m) => getContract(userId, siteCode, m),
    (contract) => ({ first: contract.site.from, last: null }),
  );
}

/**
 * The unit the site records Electricity in ("kVAh" or "kWh", set per site in
 * Baseline). Null when the phone does not know it: the figure then shows with
 * no unit rather than a wrong one.
 */
export function electricityUnit(
  categories: readonly { category: string; unit?: string | null }[] | null | undefined,
): string | null {
  const unit = categories?.find((c) => c.category === "electricity")?.unit;
  return typeof unit === "string" && unit.trim() ? unit.trim() : null;
}

const JoulePaysHomeService = { getMonth, getContract, getMonthNow, getContractNow };
export default JoulePaysHomeService;
