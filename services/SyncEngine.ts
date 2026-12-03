/**
 * SyncEngine — Background sync orchestrator for SmartOps offline architecture.
 *
 * Responsibilities:
 *  - Watch NetInfo + AppState to trigger syncs on foreground/online transitions
 *  - Flush the offline_queue before pulling fresh data
 *  - Pull each DataDomain in priority order, isolated per domain
 *  - Respect per-domain TTLs via CacheManager.getLastSyncedAt
 *  - Emit SyncStatus to all subscribers after every state change
 *  - Debounce concurrent syncNow() calls (return in-flight Promise)
 */

import NetInfo, { NetInfoState } from "@react-native-community/netinfo";
import { startOfDay, endOfDay, addDays } from "date-fns";
import { AppState, AppStateStatus, Alert } from "react-native";
import * as TaskManager from "expo-task-manager";
import * as BackgroundTask from "expo-background-task";
import { apiFetch as centralApiFetch } from "../utils/apiHelper";
import { API_BASE_URL } from "../constants/api";
import AsyncStorage from "@react-native-async-storage/async-storage";
import cacheManager, { DataDomain } from "./CacheManager";
import {
  SiteLogService,
  purgeForeignCategorySiteLogs,
  replayChillerReadingUpdate,
  replaySiteLogSubmit,
  replaySiteLogUpdate,
} from "./SiteLogService";
import {
  NO_LOG_TYPE_ACCESS_MESSAGE,
  canPullSiteLogCategory,
  replayError,
} from "./SiteLogCategoryAccess";
import PMService from "./PMService";
import TrendSheetService, { type TrendQueuePayload } from "./TrendSheetService";
import { isTrendSite, resetTrendSites } from "./TrendSheetSites";
import { normalizeSiteIdentity, subscribeSelectedSite } from "./SiteSelection";
import { isJouleCoolSite } from "./SiteResolver";
import logger from "../utils/logger";
import { getValidAuthToken } from "./AuthTokenManager";
import { db, attendanceLogs, pmInstances } from "../database";
import { eq } from "drizzle-orm";
import { slaDueToMs } from "@/utils/ticketSla";
import { cleanAssetList } from "@/utils/incidentAssets";

// ─── Background Fetch Task ────────────────────────────────────────────────────

export const BACKGROUND_SYNC_TASK = "BACKGROUND_SYNC_TASK";

/**
 * Global background task definition — MUST be in global scope.
 * This runs when the OS wakes the app in the background.
 */
TaskManager.defineTask(BACKGROUND_SYNC_TASK, async () => {
  try {
    const token = await getValidAuthToken();
    const userJson = await AsyncStorage.getItem("auth_user");
    const user = userJson ? JSON.parse(userJson) : null;

    if (!token || !user?.user_id) {
      logger.debug("BackgroundSync: skipping task — no active session or token", {
        module: "SYNC_ENGINE",
      });
      return BackgroundTask.BackgroundTaskResult.Success;
    }

    const userId = user.user_id;
    logger.info("BackgroundSync: task triggered", {
      module: "SYNC_ENGINE",
      userId,
    });

    // Android Reliability: Small delay for background tasks to allow native
    // modules (like SQLite) to fully initialize in the new process context.
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // Initialize the engine for this user session if needed
    await syncEngine.initialize(userId);

    // Run a full sync cycle
    await syncEngine.syncNow();

    logger.info("BackgroundSync: task completed successfully", {
      module: "SYNC_ENGINE",
      userId,
    });
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (error) {
    logger.error("BackgroundSync: task failed", {
      module: "SYNC_ENGINE",
      error,
    });
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

// ─── Public types ─────────────────────────────────────────────────────────────

export interface SyncStatus {
  connected: boolean;
  downloading: boolean;
  lastSyncedAt: string | null; // ISO 8601 timestamp
  pendingQueueCount: number;
  /**
   * Mutations that exhausted their retries and will never sync on their own
   * (dead-lettered). Non-zero means captured work the server permanently
   * rejected — surface it so it isn't silently lost (e.g. on logout wipe).
   */
  failedQueueCount: number;
}

export interface SyncEngine {
  initialize(userId: string): Promise<void>;
  cleanup(): Promise<void>;
  syncNow(): Promise<void>;
  /** Flush the offline queue without running domain pulls. */
  flushQueue(): Promise<void>;
  /**
   * Defer domain pulls while the operator is entering a log; returns the
   * release function. Queued saves still upload.
   */
  holdPulls(reason: string): () => void;
  /** What the engine is doing right now, for diagnostics. */
  readonly diagnostics: { sync_step: string | null; pulls_held: boolean };
  subscribe(listener: (status: SyncStatus) => void): () => void;
  get status(): SyncStatus;
}

// ─── Internal types ───────────────────────────────────────────────────────────

interface DomainSyncHandler {
  domain: DataDomain;
  ttlMs: number;
  sync(userId: string): Promise<void>;
}

// ─── TTL constants (ms) ───────────────────────────────────────────────────────

const TTL = {
  tickets: 10 * 60 * 1000,
  incidents: 10 * 60 * 1000,
  site_logs: 10 * 60 * 1000,
  pm_instances: 5 * 60 * 1000,
  attendance: 5 * 60 * 1000,
  chiller_readings: 15 * 60 * 1000,
  sites: 60 * 60 * 1000,
  reference: 120 * 60 * 1000,
  trend_sheet: 15 * 60 * 1000,
} as const;

// ─── Queue give-up thresholds ─────────────────────────────────────────────────
// An item dead-letters once EITHER counter exceeds its cap. 4xx means the server
// rejected the payload (unlikely to succeed on replay), so we give up quickly.
// 5xx means the server errored (often a transient outage), so we retry far more
// before concluding the payload itself is poison. Each counter increments at
// most once per flush cycle (~15 min / on reconnect / on foreground).
const MAX_4XX_RETRIES = 5;
const MAX_5XX_RETRIES = 50;
/**
 * Passes one drain makes over the queue. A pass only picks up items added
 * since the last one (follow-ups such as a photo's link), so this is a guard
 * against a runaway producer, not a retry count.
 */
const MAX_FLUSH_PASSES = 5;

// ─── Shared apiFetch helper ───────────────────────────────────────────────────

const apiFetch = async (endpoint: string, options: RequestInit = {}) => {
  return centralApiFetch(`${API_BASE_URL}${endpoint}`, options);
};

/**
 * Thrown inside a domain pull when cleanup() has asked the in-flight sync to
 * stop. Raised outside the per-site try/catch so it ends the handler instead
 * of being recorded as a site failure.
 */
class SyncCancelledError extends Error {
  constructor() {
    super("Sync cancelled");
    this.name = "SyncCancelledError";
  }
}

// ─── SyncEngine implementation ────────────────────────────────────────────────

class SyncEngineImpl implements SyncEngine {
  private _status: SyncStatus = {
    connected: false,
    downloading: false,
    lastSyncedAt: null,
    pendingQueueCount: 0,
    failedQueueCount: 0,
  };

  private listeners: Set<(status: SyncStatus) => void> = new Set();
  private userId: string | null = null;

  // Lifecycle handles
  private netUnsubscribe: (() => void) | null = null;
  private appStateSubscription: { remove: () => void } | null = null;
  private siteSelectionUnsubscribe: (() => void) | null = null;
  /** A trend sheet prefetch started by a site switch; cleanup() waits for it. */
  private trendPrefetchPromise: Promise<void> | null = null;
  /** What the running sync is doing — see `diagnostics`. */
  private currentSyncStep: string | null = null;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;

  // Debounce: in-flight sync promise
  private syncPromise: Promise<void> | null = null;
  /** In-flight queue flush — shared so two flushes never replay the same items. */
  private flushPromise: Promise<void> | null = null;
  /** A flush was asked for while one was running — run again when it ends. */
  private flushRequested = false;
  /** Chiller readings whose current state was pushed in the running flush. */
  private chillerStatePushedThisFlush = new Set<string>();
  /** Open entry screens holding off domain pulls (see holdPulls). */
  private pullHolds = new Set<symbol>();
  private siteLogStatePushedThisFlush = new Set<string>();
  private forceFullSyncOnce = false;
  private hasAttemptedEmptySitesRecovery = false;
  /**
   * Set by cleanup() so an in-flight pull stops at the next site boundary.
   * A full pull is ~8 sequential requests per site; without this, sign-out
   * waited for all of them even when the device had nothing to push.
   */
  private cancelRequested = false;
  /** Bumped by cleanup(), so work queued before a sign-out can tell it is stale. */
  private sessionEpoch = 0;

  // Track previous connectivity to detect offline→online transitions
  private wasConnected = false;

  // ── Domain handlers (priority order) ────────────────────────────────────

  private readonly domainHandlers: DomainSyncHandler[] = [
    // Priority 0: sites
    {
      domain: "sites",
      ttlMs: TTL.sites,
      sync: async (userId: string) => {
        const response = await apiFetch(`/api/site-users/user/${userId}`);
        if (!response.ok) throw new Error(`sites API ${response.status}`);
        const result = await response.json();
        const records = (result.data || []).map((r: any) => ({
          id: r.id || `${userId}_${r.site_code}`,
          user_id: userId,
          site_id: r.site_id || null,
          site_code: r.site_code,
          site_name: r.site_name || r.name || r.site_code,
          // JoulePays sites are in this list too (spec 0002, AC-52); screens
          // kept to JouleCool read this to leave them out, offline as well.
          project_type: r.project_type ?? null,
        }));
        await cacheManager.write("sites", records);
      },
    },

    // Priority 1: tickets
    {
      domain: "tickets",
      ttlMs: TTL.tickets,
      sync: async (_userId: string) => {
        // Fetch tickets only for the user's authorized sites. If the user has
        // no assigned sites, skip the sync entirely — never request "all".
        const sites = await cacheManager.read<{ site_code: string }>("sites");
        const siteCodes = [...new Set(sites.map((s) => s.site_code))].filter(
          (c) => typeof c === "string" && c.length > 0,
        );
        if (siteCodes.length === 0) {
          logger.debug("SyncEngine.tickets: skipped — user has no sites", {
            module: "SYNC_ENGINE",
          });
          return;
        }

        // Same gating as pm_instances: only stamp the domain fresh when every
        // site succeeded, so a transient per-site failure doesn't lock a
        // partial cache in for TTL.tickets (10 min).
        const failures: Array<{ siteCode: string; error: any }> = [];
        for (const siteCode of siteCodes) {
          this.throwIfCancelled();
          try {
            const response = await apiFetch(
              `/api/complaints/site/${siteCode}?limit=100`,
            );
            if (!response.ok) {
              const err: any = new Error(`tickets API ${response.status}`);
              err.statusCode = response.status;
              throw err;
            }
            const result = await response.json();
            const records = (result.data || []).map((t: any) => ({
              id: t.id,
              site_code: t.site_code || siteCode,
              ticket_number: t.ticket_no || t.ticket_number || "",
              title: t.title || "",
              description: t.internal_remarks || t.description || "",
              status: t.status || "",
              priority: t.priority || "",
              category: t.category || "",
              breakdown_type: t.breakdown_type ?? null,
              // Must stay in sync with the mapping in TicketsService.cacheTickets —
              // CacheManager builds its upsert SET clause from the record's keys, so
              // omitting these inserts NULL over values the server actually sent.
              before_temp: t.before_temp ?? null,
              after_temp: t.after_temp ?? null,
              sla: t.sla ?? null,
              sla_due_at: slaDueToMs(t.sla_due_at),
              resume_status: t.resume_status ?? null,
              area: t.area_asset || t.location || "",
              assigned_to: t.assigned_to || "",
              created_by: t.created_user || "",
              created_at: t.created_at ? new Date(t.created_at).getTime() : Date.now(),
              // Store the SERVER's updated_at (not the pull time) so it can serve
              // as the optimistic-concurrency baseline sent back on edits. Falls
              // back to now() only when the server omits it.
              updated_at: t.updated_at ? new Date(t.updated_at).getTime() : Date.now(),
            }));
            await cacheManager.write("tickets", records, { stampSync: false });
          } catch (error) {
            failures.push({ siteCode, error });
            logger.warn("SyncEngine.tickets: site sync failed", {
              module: "SYNC_ENGINE",
              siteCode,
              error,
            });
          }
        }

        if (failures.length > 0) {
          throw new Error(
            `tickets sync partial: ${failures.length}/${siteCodes.length} sites failed`,
          );
        }
        await cacheManager.stampSyncedAt("tickets");
      },
    },

    // Priority 1.5: incidents
    {
      domain: "incidents",
      ttlMs: TTL.incidents,
      sync: async (_userId: string) => {
        const sites = await cacheManager.read<{ site_code: string }>("sites");
        const siteCodes = [...new Set(sites.map((s) => s.site_code))].filter(
          (c) => typeof c === "string" && c.length > 0,
        );
        if (siteCodes.length === 0) {
          logger.debug("SyncEngine.incidents: skipped — user has no sites", {
            module: "SYNC_ENGINE",
          });
          return;
        }

        const failures: Array<{ siteCode: string; error: any }> = [];
        for (const siteCode of siteCodes) {
          this.throwIfCancelled();
          try {
            const response = await apiFetch(
              `/api/incidents?site_code=${encodeURIComponent(siteCode)}&limit=100`,
            );
            if (!response.ok) {
              const err: any = new Error(`incidents API ${response.status}`);
              err.statusCode = response.status;
              throw err;
            }
            const result = await response.json();
            const records = (result.data || []).map((i: any) => ({
              id: i.id,
              incident_id: i.incident_id || "",
              source: i.source || "Incident",
              ticket_id: i.ticket_id || null,
              site_code: i.site_code || siteCode,
              asset_location: i.asset_location || null,
              asset_locations: JSON.stringify(cleanAssetList(i.asset_locations)),
              raised_by: i.raised_by || null,
              created_by: i.created_by || null,
              incident_created_time: i.incident_created_time
                ? new Date(i.incident_created_time).getTime()
                : Date.now(),
              incident_updated_time: i.incident_updated_time
                ? new Date(i.incident_updated_time).getTime()
                : null,
              incident_resolved_time: i.incident_resolved_time
                ? new Date(i.incident_resolved_time).getTime()
                : null,
              fault_symptom: i.fault_symptom || "",
              fault_type: i.fault_type || "Others",
              severity: i.severity || "Moderate",
              operating_condition: i.operating_condition || null,
              immediate_action_taken: i.immediate_action_taken || null,
              attachments: JSON.stringify(i.attachments || []),
              rca_attachments: JSON.stringify(i.rca_attachments || []),
              remarks: i.remarks || null,
              status: i.status || "Open",
              rca_status: i.rca_status || "Open",
              assigned_by: i.assigned_by || null,
              assignment_type: i.assignment_type || null,
              vendor_tagged: i.vendor_tagged || null,
              rca_maker: i.rca_maker || null,
              rca_checker: i.rca_checker || null,
              assigned_to: JSON.stringify(i.assigned_to || []),
              created_at: i.created_at ? new Date(i.created_at).getTime() : Date.now(),
              updated_at: i.updated_at ? new Date(i.updated_at).getTime() : Date.now(),
            }));
            await cacheManager.write("incidents", records, { stampSync: false });
          } catch (error) {
            failures.push({ siteCode, error });
            logger.warn("SyncEngine.incidents: site sync failed", {
              module: "SYNC_ENGINE",
              siteCode,
              error,
            });
          }
        }

        if (failures.length > 0) {
          throw new Error(
            `incidents sync partial: ${failures.length}/${siteCodes.length} sites failed`,
          );
        }
        await cacheManager.stampSyncedAt("incidents");
      },
    },

    // Priority 2: site_logs
    {
      domain: "site_logs",
      ttlMs: TTL.site_logs,
      sync: async (_userId: string) => {
        const sites = await cacheManager.read<{ site_code: string }>("sites");
        const siteCodes = [...new Set(sites.map((s) => s.site_code))].filter(
          (c) => typeof c === "string" && c.length > 0,
        );
        if (siteCodes.length === 0) {
          logger.debug("SyncEngine.site_logs: skipped — user has no sites", {
            module: "SYNC_ENGINE",
          });
          return;
        }

        // Pull each log type separately to avoid the 500-record limit cutting off any type
        const fromDateObj = startOfDay(addDays(new Date(), -7));
        const toDateObj = endOfDay(addDays(new Date(), 7));

        // Skip the categories this role can't view: the server would only
        // answer them empty.
        const logTypes = ["Temp RH", "Water", "Chemical Dosing"].filter(
          canPullSiteLogCategory,
        );
        const failures: Array<{ siteCode: string; logName: string; error: any }> = [];
        for (const siteCode of siteCodes) {
          for (const logName of logTypes) {
            this.throwIfCancelled();
            try {
              await SiteLogService.pullSiteLogs(siteCode, {
                logName,
                fromDate: fromDateObj.getTime(),
                toDate: toDateObj.getTime(),
                stampSync: false,
                throwOnError: true,
              });
            } catch (error) {
              failures.push({ siteCode, logName, error });
              logger.warn("SyncEngine.site_logs: site/log pull failed", {
                module: "SYNC_ENGINE",
                siteCode,
                logName,
                error,
              });
            }
          }
        }

        try {
          await purgeForeignCategorySiteLogs();
        } catch (error) {
          logger.warn("SyncEngine.site_logs: foreign-category purge failed", {
            module: "SYNC_ENGINE",
            error,
          });
        }

        if (failures.length > 0) {
          throw new Error(
            `site_logs sync partial: ${failures.length} site/log pulls failed`,
          );
        }
        await cacheManager.stampSyncedAt("site_logs");
      },
    },

    // Priority 3: pm_instances
    {
      domain: "pm_instances",
      ttlMs: TTL.pm_instances,
      sync: async (_userId: string) => {
        const sites = await cacheManager.read<{ site_code: string }>("sites");
        const siteCodes = [...new Set(sites.map((s) => s.site_code))].filter(
          (c) => typeof c === "string" && c.length > 0,
        );
        if (siteCodes.length === 0) {
          logger.debug("SyncEngine.pm_instances: skipped — user has no sites", {
            module: "SYNC_ENGINE",
          });
          return;
        }

        const fromDate = new Date();
        fromDate.setDate(fromDate.getDate() - 30);
        const toDate = new Date();
        toDate.setDate(toDate.getDate() + 60);

        // Pull each site with `stampSync: false` so per-site cacheManager.write
        // does not mark the whole domain fresh. If any site fails, throw so
        // _runSync skips the final stamp — the next sync tick (TTL still
        // expired) re-attempts the failed site(s). Without this, a transient
        // failure on one site silently locks the domain "fresh" with a
        // partial cache for TTL.pm_instances (5 min).
        const failures: Array<{ siteCode: string; error: any }> = [];
        for (const siteCode of siteCodes) {
          this.throwIfCancelled();
          try {
            await PMService.fetchFromAPI(
              siteCode,
              500,
              0,
              fromDate,
              toDate,
              undefined,
              { stampSync: false, throwOnError: true },
            );
          } catch (error) {
            failures.push({ siteCode, error });
            logger.warn("SyncEngine.pm_instances: site sync failed", {
              module: "SYNC_ENGINE",
              siteCode,
              error,
            });
          }
        }

        if (failures.length > 0) {
          throw new Error(
            `pm_instances sync partial: ${failures.length}/${siteCodes.length} sites failed`,
          );
        }
        await cacheManager.stampSyncedAt("pm_instances");
      },
    },

    // Priority 4: attendance
    {
      domain: "attendance",
      ttlMs: TTL.attendance,
      sync: async (userId: string) => {
        const response = await apiFetch(
          `/api/attendance/user/${userId}?page=1&limit=100`,
        );
        if (!response.ok) throw new Error(`attendance API ${response.status}`);
        const result = await response.json();
        const records = (result.data || []).map((log: any) => ({
          id: log.id,
          user_id: log.user_id || userId,
          site_code: log.site_code || "",
          date: log.date || "",
          check_in_time: log.check_in_time
            ? new Date(log.check_in_time).getTime()
            : null,
          check_out_time: log.check_out_time
            ? new Date(log.check_out_time).getTime()
            : null,
          check_in_latitude: log.check_in_latitude ?? null,
          check_in_longitude: log.check_in_longitude ?? null,
          check_out_latitude: log.check_out_latitude ?? null,
          check_out_longitude: log.check_out_longitude ?? null,
          check_in_address: log.check_in_address ?? null,
          check_out_address: log.check_out_address ?? null,
          shift_id: log.shift_id ?? null,
          status: log.status || "Present",
          remarks: log.remarks ?? null,
          created_at: log.created_at ? new Date(log.created_at).getTime() : Date.now(),
          updated_at: log.updated_at ? new Date(log.updated_at).getTime() : Date.now(),
        }));
        await cacheManager.write("attendance", records);
      },
    },

    // Priority 5: chiller_readings
    {
      domain: "chiller_readings",
      ttlMs: TTL.chiller_readings,
      sync: async (_userId: string) => {
        const sites = await cacheManager.read<{ site_code: string; project_type?: string | null }>("sites");
        // Chiller is not used at JoulePays sites (spec 0002, AC-57), and the
        // server refuses readings there, so don't pull for them.
        const siteCodes = [
          ...new Set(sites.filter((s) => isJouleCoolSite(s)).map((s) => s.site_code)),
        ].filter((c) => typeof c === "string" && c.length > 0);
        if (siteCodes.length === 0) {
          logger.debug(
            "SyncEngine.chiller_readings: skipped — user has no JouleCool sites",
            { module: "SYNC_ENGINE" },
          );
          return;
        }
        // The server refuses chiller readings (403) to a role without the
        // Chiller category, so don't ask.
        if (!canPullSiteLogCategory("Chiller Logs")) {
          logger.debug(
            "SyncEngine.chiller_readings: skipped — Chiller not viewable for this role",
            { module: "SYNC_ENGINE" },
          );
          return;
        }

        const failures: Array<{ siteCode: string; error: any }> = [];
        for (const siteCode of siteCodes) {
          this.throwIfCancelled();
          try {
            await SiteLogService.pullChillerReadings(siteCode, {
              stampSync: false,
              throwOnError: true,
            });
          } catch (error) {
            failures.push({ siteCode, error });
            logger.warn("SyncEngine.chiller_readings: site sync failed", {
              module: "SYNC_ENGINE",
              siteCode,
              error,
            });
          }
        }

        if (failures.length > 0) {
          throw new Error(
            `chiller_readings sync partial: ${failures.length}/${siteCodes.length} sites failed`,
          );
        }
        await cacheManager.stampSyncedAt("chiller_readings");
      },
    },

    // Priority 6: reference (areas + categories + log_master)
    {
      domain: "areas", // used as the representative domain for TTL check
      ttlMs: TTL.reference,
      sync: async (_userId: string) => {
        // areas — per site. Write each site with `stampSync: false` so a single
        // site's write does not mark the whole `areas` domain fresh; only stamp
        // at the end when every site succeeded. Without this, a transient
        // failure on one site's /api/assets call silently locked `areas` fresh
        // for TTL.reference (2h) with a partial asset cache, so an offline
        // operator on the failed site couldn't pick an asset for a ticket or
        // incident. Same partial-fresh guard the other per-site domains use.
        const sites = await cacheManager.read<{ site_code: string }>("sites");
        const siteCodes = [...new Set(sites.map((s) => s.site_code))].filter(
          (c) => typeof c === "string" && c.length > 0,
        );
        const failures: Array<{ siteCode: string; error: any }> = [];
        for (const siteCode of siteCodes) {
          this.throwIfCancelled();
          try {
            const response = await apiFetch(`/api/assets/site/${siteCode}`);
            if (!response.ok) {
              throw new Error(`assets ${siteCode} HTTP ${response.status}`);
            }
            const result = await response.json();
            const records = (result.data || []).map((a: any) => ({
              id: a.id,
              site_code: a.site_code || siteCode,
              asset_id: a.asset_id ?? null,
              asset_name: a.asset_name || "",
              asset_type: a.asset_type ?? null,
              equipment_type: a.equipment_type ?? null,
              location: a.location ?? null,
              description: a.description ?? null,
              created_at: a.created_at ? new Date(a.created_at).getTime() : null,
              updated_at: a.updated_at ? new Date(a.updated_at).getTime() : null,
            }));
            await cacheManager.write("areas", records, { stampSync: false });
          } catch (error) {
            failures.push({ siteCode, error });
            logger.warn("SyncEngine.areas: site asset sync failed", {
              module: "SYNC_ENGINE",
              siteCode,
              error,
            });
          }
        }

        // Global reference data (categories, log_master) is independent of the
        // per-site asset pull — guard each so its failure doesn't abort the
        // areas stamp decision below.
        try {
          const catResponse = await apiFetch("/api/complaint-categories");
          if (catResponse.ok) {
            const catResult = await catResponse.json();
            const catRecords = (catResult.data || []).map((c: any) => ({
              id: c.id,
              category: c.category || "",
              description: c.description ?? null,
            }));
            await cacheManager.write("categories", catRecords);
          }
        } catch (error) {
          logger.warn("SyncEngine.areas: categories sync failed", {
            module: "SYNC_ENGINE",
            error,
          });
        }

        try {
          await SiteLogService.pullLogMaster();
        } catch (error) {
          logger.warn("SyncEngine.areas: log_master sync failed", {
            module: "SYNC_ENGINE",
            error,
          });
        }

        // Only mark the reference (areas) domain fresh when every site's assets
        // loaded; otherwise throw so _runSync skips the stamp and the next tick
        // (TTL still expired) re-attempts the failed site(s).
        if (failures.length > 0) {
          throw new Error(
            `reference sync partial: ${failures.length}/${siteCodes.length} sites failed`,
          );
        }
        await cacheManager.stampSyncedAt("areas");
      },
    },

    // Priority 7: Consumption Trend Sheet (JoulePays sites). The site list,
    // then yesterday, today and tomorrow for the selected site. Throws on a
    // partial pull, so the stamp below is skipped and the next tick retries.
    {
      domain: "trend_sheet",
      ttlMs: TTL.trend_sheet,
      sync: async (userId: string) => {
        await TrendSheetService.pull(userId, () => this.throwIfCancelled());
        await cacheManager.stampSyncedAt("trend_sheet");
      },
    },
  ];

  // ── Status helpers ────────────────────────────────────────────────────────

  get status(): SyncStatus {
    return { ...this._status };
  }

  private setStatus(patch: Partial<SyncStatus>): void {
    this._status = { ...this._status, ...patch };
    this.emit();
  }

  /** Refresh both the pending and dead-letter queue counts on the status. */
  private async refreshQueueCounts(
    extra: Partial<SyncStatus> = {},
  ): Promise<void> {
    const [pendingQueueCount, failedQueueCount] = await Promise.all([
      cacheManager.getQueueCount(),
      cacheManager.getDeadLetterCount(),
    ]);
    this.setStatus({ pendingQueueCount, failedQueueCount, ...extra });
  }

  private emit(): void {
    const snapshot = this.status;
    this.listeners.forEach((l) => {
      try {
        l(snapshot);
      } catch (e) {
        logger.warn("SyncEngine: subscriber threw", { module: "SYNC_ENGINE", error: e });
      }
    });
  }

  // ── subscribe ─────────────────────────────────────────────────────────────

  subscribe(listener: (status: SyncStatus) => void): () => void {
    this.listeners.add(listener);
    // Call immediately with current status (Req 7.2)
    try {
      listener(this.status);
    } catch (e) {
      logger.warn("SyncEngine: subscriber threw on immediate call", {
        module: "SYNC_ENGINE",
        error: e,
      });
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ── initialize ────────────────────────────────────────────────────────────

  async initialize(userId: string): Promise<void> {
    // If already initialized for the same user, skip to avoid stacking listeners
    if (this.userId === userId && this.netUnsubscribe !== null) {
      logger.debug("SyncEngine: already initialized for user, skipping", {
        module: "SYNC_ENGINE",
        userId,
      });
      return;
    }

    // Clean up any previous listeners before re-initializing for a new user
    if (this.netUnsubscribe !== null) {
      await this.cleanup();
    }

    this.userId = userId;
    this.hasAttemptedEmptySitesRecovery = false;

    logger.info("SyncEngine runtime config", {
      module: "SYNC_ENGINE",
      apiBaseUrl: API_BASE_URL,
      userId,
    });

    // Seed connected state
    const netState = await NetInfo.fetch();
    this.wasConnected = netState.isConnected === true;
    await this.refreshQueueCounts({ connected: this.wasConnected });

    // If local caches are empty, force a complete first sync (ignore TTL once).
    this.forceFullSyncOnce = await this.areLocalCachesEmpty();

    if (this.wasConnected) {
      await this.runHealthCheck();
    }

    // Watch network changes
    this.netUnsubscribe = NetInfo.addEventListener(
      (state: NetInfoState) => this.onNetworkChange(state),
    );

    // Watch app foreground/background transitions
    this.appStateSubscription = AppState.addEventListener(
      "change",
      (nextState: AppStateStatus) => this.onAppStateChange(nextState),
    );

    // A switch to a trend sheet site caches its days at once (see onSelectedSiteChange).
    this.siteSelectionUnsubscribe = subscribeSelectedSite((identity, siteCode) =>
      this.onSelectedSiteChange(identity, siteCode),
    );

    // 15-minute foreground interval (Req 2.3)
    this.startForegroundInterval();

    // Trigger an initial sync if online
    if (this.wasConnected) {
      this.syncNow().catch((e) =>
        logger.warn("SyncEngine: initial sync failed", {
          module: "SYNC_ENGINE",
          error: e,
        }),
      );
    }

    logger.info("SyncEngine initialized", {
      module: "SYNC_ENGINE",
      userId,
      connected: this.wasConnected,
    });
  }

  // ── cleanup ───────────────────────────────────────────────────────────────

  async cleanup(): Promise<void> {
    // Stop reacting to new triggers first so no fresh sync can start while
    // we wait for the in-flight one to finish.
    this.netUnsubscribe?.();
    this.netUnsubscribe = null;

    this.appStateSubscription?.remove();
    this.appStateSubscription = null;

    this.siteSelectionUnsubscribe?.();
    this.siteSelectionUnsubscribe = null;

    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }

    // Wait for any in-flight sync to finish before releasing userId, so
    // its cache writes can't race with a follow-up clearDatabase(). Ask it to
    // stop first so the wait is one request, not the rest of a full pull.
    if (this.syncPromise) {
      this.cancelRequested = true;
      try {
        await this.syncPromise;
      } catch (err) {
        logger.warn("SyncEngine.cleanup: in-flight sync ended with error", {
          module: "SYNC_ENGINE",
          error: err,
        });
      }
    }
    // Same for a site switch prefetch: its writes must land before the wipe.
    if (this.trendPrefetchPromise) {
      this.cancelRequested = true;
      await this.trendPrefetchPromise;
    }
    // And for a queue flush started on its own (a trend save, the app going
    // to the background): a reply it applies after clearDatabase() would write
    // this user's data back for the next one. It stops after the item it is
    // sending. A flush started while we waited sees the flag and sends nothing.
    while (this.flushPromise) {
      this.cancelRequested = true;
      try {
        await this.flushPromise;
      } catch (err) {
        logger.warn("SyncEngine.cleanup: in-flight queue flush ended with error", {
          module: "SYNC_ENGINE",
          error: err,
        });
      }
    }
    // A flushQueue() call still waiting on the sync above must not start a
    // flush once the flag is cleared below.
    this.sessionEpoch += 1;

    this.cancelRequested = false;
    this.flushRequested = false;
    this.userId = null;
    this.syncPromise = null;
    this.wasConnected = false;
    // The trend sheet site list is held in memory for the tab bar; drop it so
    // the next user on this phone never reads the previous user's sites.
    resetTrendSites();

    this.setStatus({
      connected: false,
      downloading: false,
      lastSyncedAt: null,
      pendingQueueCount: 0,
      failedQueueCount: 0,
    });

    logger.info("SyncEngine cleaned up", { module: "SYNC_ENGINE" });
  }

  // ── syncNow ───────────────────────────────────────────────────────────────

  syncNow(): Promise<void> {
    // Debounce: return in-flight promise if already running (Req 2.8 / design note)
    if (this.syncPromise) {
      return this.syncPromise;
    }

    this.syncPromise = this._runSync().finally(() => {
      this.syncPromise = null;
    });

    return this.syncPromise;
  }

  /** What the engine is doing right now, for diagnostics (JS stall reports). */
  get diagnostics(): { sync_step: string | null; pulls_held: boolean } {
    return { sync_step: this.currentSyncStep, pulls_held: this.pullHolds.size > 0 };
  }

  /** See SyncEngine.holdPulls. Pulls resume (with a catch-up sync) on the last release. */
  holdPulls(reason: string): () => void {
    const token = Symbol(reason);
    this.pullHolds.add(token);
    return () => {
      if (!this.pullHolds.delete(token)) return;
      // Catch up on what was deferred once the operator leaves the screen —
      // after any sync still running, which stopped before its pulls.
      if (this.pullHolds.size === 0) {
        const running = this.syncPromise ?? Promise.resolve();
        void running
          .catch(() => {})
          .then(() => (this.pullHolds.size === 0 ? this.syncNow() : undefined))
          .catch(() => {});
      }
    };
  }

  /**
   * Flush the offline queue without running domain pulls. Faster than
   * `syncNow()` when the caller only needs queued mutations to reach the
   * server (e.g. reconciling an optimistic check-in id before check-out).
   */
  async flushQueue(): Promise<void> {
    const epoch = this.sessionEpoch;
    // Let a running sync finish first (its flush step and ours must not
    // overlap), then flush anyway: the sync's flush may have read the queue
    // before the caller's item was added. With nothing new this is one read.
    if (this.syncPromise) {
      await this.syncPromise.catch(() => {});
    }
    // Signed out while waiting: the queue belongs to the user who left.
    if (epoch !== this.sessionEpoch) return;
    await this._flushQueue();
    await this.refreshQueueCounts();
  }

  private async _runSync(): Promise<void> {
    if (!this.userId) {
      logger.warn("SyncEngine.syncNow: no userId, skipping", {
        module: "SYNC_ENGINE",
      });
      return;
    }

    const syncStartedAt = Date.now();

    // Set downloading = true (Req 2.5)
    this.setStatus({ downloading: true });

    try {
      // Step 1: Flush offline queue BEFORE pulling fresh data (Req 2.10, 3.7)
      this.currentSyncStep = "flush_queue";
      await this._flushQueue();

      // Step 2: Pull each domain in priority order (Req 2.4)
      for (const handler of this.domainHandlers) {
        if (this.cancelRequested) break;
        // An entry screen is open: stop before the next pull (checked per
        // domain, so a sync already running when the screen opens stops too).
        if (this.pullHolds.size > 0) {
          logger.debug("SyncEngine: pulls deferred while a log is being entered", {
            module: "SYNC_ENGINE",
            next: handler.domain,
          });
          break;
        }
        const eligible = this.forceFullSyncOnce
          ? true
          : await this.isDomainEligible(handler.domain);
        if (!eligible) {
          logger.debug(`SyncEngine: skipping ${handler.domain} (within TTL)`, {
            module: "SYNC_ENGINE",
          });
          continue;
        }

        try {
          this.currentSyncStep = `pull:${handler.domain}`;
          await handler.sync(this.userId!);
          logger.info(`SyncEngine: synced ${handler.domain}`, {
            module: "SYNC_ENGINE",
          });
        } catch (err) {
          if (err instanceof SyncCancelledError) {
            logger.info(`SyncEngine: sync cancelled during ${handler.domain}`, {
              module: "SYNC_ENGINE",
            });
            break;
          }
          // Isolated per domain — failure does not stop others (Req 2.7)
          logger.error(`SyncEngine: domain ${handler.domain} sync failed`, {
            module: "SYNC_ENGINE",
            error: err,
          });
        }
      }

      if (this.cancelRequested) return;
      // Deferred pulls keep a pending forced full sync pending.
      if (this.pullHolds.size > 0) return;

      this.forceFullSyncOnce = false;

      const syncedSites = await cacheManager.read<{ site_code: string }>("sites");
      if (
        this._status.connected &&
        syncedSites.length === 0 &&
        !this.hasAttemptedEmptySitesRecovery
      ) {
        this.hasAttemptedEmptySitesRecovery = true;
        logger.warn("SyncEngine: empty sites after sync, forcing one recovery refresh", {
          module: "SYNC_ENGINE",
          userId: this.userId,
        });
        await this.domainHandlers[0].sync(this.userId);
      }
    } finally {
      this.currentSyncStep = null;
      // Always clear downloading flag and update lastSyncedAt (Req 2.6)
      await this.refreshQueueCounts({
        downloading: false,
        lastSyncedAt: new Date(syncStartedAt).toISOString(),
      });
    }
  }

  private throwIfCancelled(): void {
    if (this.cancelRequested) throw new SyncCancelledError();
  }

  /**
   * The trend sheet pull caches days for the selected site only, and its TTL
   * is 15 minutes, so a switch to another trend sheet site would leave that
   * site with nothing on the phone until the next pull. Cache its days now,
   * while there is a network. Skipped while an entry screen holds pulls.
   */
  private onSelectedSiteChange(identity: string, siteCode: string): void {
    if (!this.userId || normalizeSiteIdentity(this.userId) !== identity) return;
    if (!this._status.connected || this.pullHolds.size > 0) return;
    if (this.trendPrefetchPromise || !isTrendSite(siteCode)) return;
    this.trendPrefetchPromise = TrendSheetService.prefetchSite(siteCode, () => this.throwIfCancelled())
      .catch((error) => {
        if (error instanceof SyncCancelledError) return;
        logger.warn("SyncEngine: trend sheet prefetch failed", {
          module: "SYNC_ENGINE",
          siteCode,
          error,
        });
      })
      .finally(() => {
        this.trendPrefetchPromise = null;
      });
  }

  private async runHealthCheck(): Promise<void> {
    try {
      const response = await apiFetch("/api/health");
      logger.info("SyncEngine health check result", {
        module: "SYNC_ENGINE",
        status: response.status,
        ok: response.ok,
      });
    } catch (error) {
      logger.warn("SyncEngine health check failed", {
        module: "SYNC_ENGINE",
        error,
      });
    }
  }

  private async areLocalCachesEmpty(): Promise<boolean> {
    try {
      const [sites, tickets, attendance, pmInstances] = await Promise.all([
        cacheManager.read("sites", { limit: 1 }),
        cacheManager.read("tickets", { limit: 1 }),
        cacheManager.read("attendance", { limit: 1 }),
        cacheManager.read("pm_instances", { limit: 1 }),
      ]);
      return (
        sites.length === 0 &&
        tickets.length === 0 &&
        attendance.length === 0 &&
        pmInstances.length === 0
      );
    } catch {
      return true;
    }
  }

  // ── isDomainEligible ──────────────────────────────────────────────────────

  async isDomainEligible(domain: DataDomain): Promise<boolean> {
    const lastSyncedAt = await cacheManager.getLastSyncedAt(domain);
    if (lastSyncedAt === null) return true; // Never synced → eligible (Req 8.4)

    const ttl = this._getTtlForDomain(domain);
    return Date.now() - lastSyncedAt > ttl;
  }

  private _getTtlForDomain(domain: DataDomain): number {
    const handler = this.domainHandlers.find((h) => h.domain === domain);
    if (handler) return handler.ttlMs;

    // Fallback TTLs for sub-domains not directly in the handler list
    switch (domain) {
      case "categories":
      case "log_master":
        return TTL.reference;
      default:
        return 15 * 60 * 1000;
    }
  }

  // ── Queue flush ───────────────────────────────────────────────────────────

  /**
   * Single-flight queue drain. Two flushes must never run side by side (they
   * would send the same items twice), so a request made while one is running
   * joins it — but that run read its item list before the request, so the
   * request also marks `flushRequested` and the run goes round again. Without
   * this a photo queued during a sync waited for the next foreground or the
   * 15-minute timer (a PM's photos took 23–46 minutes to reach the server).
   *
   * `flushPromise` is cleared inside the run, in the same synchronous step as
   * the last `flushRequested` check, so no request can slip in between.
   */
  private _flushQueue(): Promise<void> {
    if (this.flushPromise) {
      this.flushRequested = true;
      return this.flushPromise;
    }
    const run = async () => {
      try {
        do {
          this.flushRequested = false;
          await this._drainQueue();
        } while (this.flushRequested && !this.cancelRequested);
      } finally {
        this.flushPromise = null;
      }
    };
    this.flushPromise = run();
    return this.flushPromise;
  }

  /**
   * Send everything that is waiting, including items added while sending —
   * e.g. the "save the uploaded photo's link" update an upload queues, which
   * otherwise waited for the next flush. Each item is tried at most once per
   * drain, so a failing item can't spin; it is retried on the next flush.
   */
  private async _drainQueue(): Promise<void> {
    const attempted = new Set<string>();
    for (let pass = 0; pass < MAX_FLUSH_PASSES && !this.cancelRequested; pass++) {
      const sent = await this._flushQueueOnce(attempted);
      if (sent === 0) return;
    }
  }

  /** One pass over the pending items not yet tried in this drain; returns how many it tried. */
  private async _flushQueueOnce(attempted: Set<string> = new Set()): Promise<number> {
    const items = (await cacheManager.getQueue()).filter((it) => !attempted.has(it.id));
    if (items.length === 0) return 0;
    for (const it of items) attempted.add(it.id);
    this.chillerStatePushedThisFlush.clear();
    this.siteLogStatePushedThisFlush.clear();

    logger.info(`SyncEngine: flushing ${items.length} queue items`, {
      module: "SYNC_ENGINE",
    });

    // Writes refused because the role lost their log type (one alert per flush).
    let forbiddenThisFlush = 0;

    for (const item of items) {
      // Sign-out is waiting (cleanup): stop between items, never mid-item.
      if (this.cancelRequested) break;
      // Give up on an item once EITHER counter is exhausted (Req 3.5):
      //  - retry_count > MAX_4XX_RETRIES        → the server keeps rejecting it
      //  - transient_retry_count > MAX_5XX_RETRIES → the server keeps erroring on
      //    it (a "poison" payload). Bounded far higher than the 4xx cap so a real
      //    outage retries for a long time before we conclude the payload itself
      //    is the problem — but it is no longer retried forever.
      if (
        item.retry_count > MAX_4XX_RETRIES ||
        item.transient_retry_count > MAX_5XX_RETRIES
      ) {
        await cacheManager.deadLetterQueueItem(item.id);
        if (item.entity_type === "trend_category_save") {
          // The entry would otherwise stay "Not sent yet" with no queue item.
          await TrendSheetService.giveUpSave(item.payload as TrendQueuePayload).catch((error) =>
            logger.warn("SyncEngine: could not mark the given up trend save", {
              module: "SYNC_ENGINE",
              id: item.id,
              error,
            }),
          );
        }
        // Error level so it reaches the server's log (warnings stay on the
        // phone in production): a change the phone gave up on must be
        // visible to support. Ids and the error only — never the payload.
        logger.error("SyncEngine: item moved to dead_letter", {
          module: "SYNC_ENGINE",
          id: item.id,
          entity_type: item.entity_type,
          retry_count: item.retry_count,
          transient_retry_count: item.transient_retry_count,
          last_error: item.last_error?.slice(0, 300) ?? null,
        });
        continue;
      }

      try {
        await this._processQueueItem(item);
        await cacheManager.dequeue(item.id); // Success → remove (Req 3.3)
      } catch (err: any) {
        const statusCode = err?.statusCode ?? err?.status ?? 0;
        const is4xx = statusCode >= 400 && statusCode < 500;
        const is5xx = statusCode >= 500;

        if (err?.code === "MODULE_FORBIDDEN") {
          // The role no longer has this log type (Settings › Roles &
          // Permissions). A retry can't succeed, so it goes straight to the
          // dead-letter list with the reason rather than five more attempts.
          await cacheManager.markQueueItemFailed(item.id, NO_LOG_TYPE_ACCESS_MESSAGE);
          await cacheManager.deadLetterQueueItem(item.id);
          forbiddenThisFlush++;
          logger.warn("SyncEngine: queue item refused, log type no longer granted", {
            module: "SYNC_ENGINE",
            id: item.id,
            entity_type: item.entity_type,
          });
        } else if (is4xx) {
          // 4xx: increment retry_count, record error, skip for this cycle (Req 3.4)
          await cacheManager.markQueueItemFailed(
            item.id,
            err?.message ?? String(err),
          );
          logger.warn("SyncEngine: queue item 4xx, incremented retry_count", {
            module: "SYNC_ENGINE",
            id: item.id,
            statusCode,
          });
        } else if (is5xx) {
          // 5xx: server reached but errored. Bump the (high-cap) transient
          // counter so a payload that consistently 500s can't retry forever.
          await cacheManager.markQueueItemTransientFailed(
            item.id,
            err?.message ?? String(err),
          );
          logger.warn("SyncEngine: queue item 5xx, incremented transient_retry_count", {
            module: "SYNC_ENGINE",
            id: item.id,
            statusCode,
          });
        } else {
          // Pure network error (offline / unreachable) — genuinely transient,
          // increment NEITHER counter so an offline stint never burns retries.
          logger.warn("SyncEngine: queue item network error, will retry", {
            module: "SYNC_ENGINE",
            id: item.id,
            error: err?.message,
          });
        }
      }
    }

    if (forbiddenThisFlush > 0) {
      Alert.alert(
        forbiddenThisFlush === 1
          ? "An entry wasn't uploaded"
          : `${forbiddenThisFlush} entries weren't uploaded`,
        NO_LOG_TYPE_ACCESS_MESSAGE,
      );
    }

    // Refresh pending + failed counts after flush
    await this.refreshQueueCounts();
    return items.length;
  }

  private async _processQueueItem(item: {
    id: string;
    entity_type: string;
    operation: string;
    payload: Record<string, any>;
  }): Promise<void> {
    const { entity_type, operation, payload } = item;

    let endpoint = "";
    let method = "POST";
    let body: string | undefined = JSON.stringify(payload);

    if (entity_type === "ticket_update") {
      const ticketId = payload.ticket_id || payload.id;
      if (operation === "update") {
        endpoint = `/api/complaints?id=${ticketId}`;
        method = "PUT";
      } else {
        endpoint = `/api/complaints`;
        method = "POST";
      }
    } else if (entity_type === "attendance_check_in") {
      // Handled specially below — needs to reconcile the optimistic local ID
      // (`opt-${client_request_id}`) with the server-issued UUID so that a
      // subsequent check-out doesn't post `opt-...` to a Postgres uuid column.
      await this._processAttendanceCheckIn(payload);
      return;
    } else if (entity_type === "incident_create") {
      endpoint = "/api/incidents";
      method = "POST";
    } else if (entity_type === "incident_update") {
      endpoint = `/api/incidents/${payload.id}`;
      method = "PUT";
    } else if (entity_type === "incident_status_update") {
      // A completion captured offline carries local photo URIs; upload them
      // first — the backend only accepts uploaded (https) completion photos.
      await this._uploadLocalIncidentPhotos(payload);
      endpoint = `/api/incidents/${payload.id}/status`;
      method = "PATCH";
      body = JSON.stringify(payload);
    } else if (entity_type === "incident_rca_status_update") {
      endpoint = `/api/incidents/${payload.id}/rca-status`;
      method = "PATCH";
    } else if (entity_type === "incident_attachment_add") {
      endpoint = `/api/incidents/${payload.id}/attachments`;
      method = "POST";
      body = JSON.stringify({ attachment: payload.attachment });
    } else if (entity_type === "attendance_check_out") {
      const attendanceId = payload.attendance_id || payload.id;
      endpoint = `/api/attendance/${attendanceId}/check-out`;
      method = "POST";

    } else if (entity_type === "shift_signoff") {
      // Handled specially below — the signature may still be a local file:// URI
      // (offline capture) that must be uploaded to S3 before the POST, and the
      // attendance_id may be an `opt-` placeholder that needs reconciling first.
      await this._processShiftSignoff(payload);
      return;

    } else if (entity_type === "notification_token_registration") {
      endpoint = "/api/notifications/register-token";
      method = "POST";
      body = JSON.stringify({
        pushToken: payload.pushToken,
        deviceId: payload.deviceId,
        platform: payload.platform,
      });

    // ── Site log operations ───────────────────────────────────────────────
    } else if (entity_type === "site_log_create") {
      endpoint = "/api/site-logs";
      method = "POST";
    } else if (entity_type === "site_log_update") {
      // Sends the log's current local state, so a stale queued auto-save
      // can't reopen a completed log (see replaySiteLogUpdate). One push per
      // log per flush: every later queued update for it is already covered.
      if (!this.siteLogStatePushedThisFlush.has(payload.id)) {
        await replaySiteLogUpdate(payload);
        this.siteLogStatePushedThisFlush.add(payload.id);
      }
      return;
    } else if (entity_type === "site_log_submit") {
      // A whole "Complete & sign" (see submitSiteLogs). Resending is safe:
      // the endpoint's row writes are idempotent.
      await replaySiteLogSubmit(payload);
      return;
    } else if (entity_type === "site_log_delete") {
      endpoint = `/api/site-logs/${payload.id}`;
      method = "DELETE";
      body = undefined;

    // ── Chiller reading operations ────────────────────────────────────────
    } else if (entity_type === "chiller_reading_create") {
      endpoint = "/api/chiller-readings";
      method = "POST";
    } else if (entity_type === "chiller_reading_update") {
      // Sends the reading's current local state, so a stale queued change
      // can't overwrite a newer completion (see replayChillerReadingUpdate).
      // One push per reading per flush: every later queued update for it is
      // already covered by that state.
      if (!this.chillerStatePushedThisFlush.has(payload.id)) {
        await replayChillerReadingUpdate(payload);
        this.chillerStatePushedThisFlush.add(payload.id);
      }
      return;
    } else if (entity_type === "chiller_reading_delete") {
      endpoint = `/api/chiller-readings/${payload.id}`;
      method = "DELETE";
      body = undefined;

    // ── PM operations ─────────────────────────────────────────────────────
    } else if (entity_type === "pm_response_upsert") {
      endpoint = "/api/pm-response";
      method = "POST";
    } else if (entity_type === "pm_instance_update") {
      // Handled specially below — a completion (status="Completed") the server
      // rejects must roll the optimistic local row back instead of silently
      // retrying-then-dead-lettering (which leaves the device showing
      // "Completed" while the server stays Pending — the divergence behind
      // "I completed N PMs but only M show").
      await this._processPmInstanceUpdate(payload);
      return;

    // ── Ticket line item ──────────────────────────────────────────────────
    } else if (entity_type === "ticket_line_item") {
      endpoint = `/api/complaints/${payload.ticket_id}/line-items`;
      method = "POST";

    // ── Log activity master start/finish events ──────────────────────────
    // The server endpoint is idempotent (COALESCE write-once on startdatetime
    // + assigned_to) so replaying a queued start after the row has been
    // completed is safe — the original values stick.
    } else if (entity_type === "lam_event") {
      endpoint = "/api/log-activity-master/event";
      method = "POST";

    // ── Trend sheet category save ─────────────────────────────────────────
    // The service sends the PUT and takes the answer: the returned day
    // replaces the cached one and the local entry becomes synced, replaced or
    // failed. It throws with a statusCode on a refusal, so the retry and
    // dead letter rules above apply unchanged.
    } else if (entity_type === "trend_category_save") {
      await TrendSheetService.replaySave(payload as TrendQueuePayload);
      return;

    // ── Attachment upload (delegated to AttachmentQueueService) ────────────
    } else if (entity_type === "attachment_upload") {
      // Will be handled by AttachmentQueueService in Phase 3
      const { AttachmentQueueService } = require("./AttachmentQueueService");
      await AttachmentQueueService.processAttachment(payload.attachment_queue_id);
      return;

    } else {
      // Unknown entity type — skip silently
      logger.warn("SyncEngine: unknown entity_type in queue", {
        module: "SYNC_ENGINE",
        entity_type,
      });
      return;
    }

    const response = await apiFetch(endpoint, {
      method,
      ...(body ? { body } : {}),
    });

    if (!response.ok) {
      throw await replayError(
        response,
        `Queue item API error: ${response.status} ${response.statusText}`,
      );
    }
  }

  /**
   * Flush a queued offline check-in and reconcile the local optimistic row.
   *
   * The mobile app writes a placeholder attendance row with id
   * `opt-${client_request_id}` while offline so the UI can reflect the punch
   * immediately. When this queue item flushes, the backend issues a real UUID;
   * we must replace the local row's id with that UUID, otherwise a later
   * check-out posts `opt-...` to a Postgres uuid column and 500s.
   */
  private async _processAttendanceCheckIn(
    payload: Record<string, any>,
  ): Promise<void> {
    const response = await apiFetch("/api/attendance/check-in", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    let parsed: any = null;
    try {
      parsed = await response.json();
    } catch {
      // Body wasn't JSON; fall through and let the !ok branch throw.
    }

    // Backend rejects an in-progress double-check-in with 400 + the existing
    // active row in `data` and `requiresCheckout: true`. That's still a real
    // server-side row whose UUID we want to adopt — treat it as success for
    // reconciliation, then dequeue.
    const requiresCheckout =
      parsed && parsed.requiresCheckout === true && parsed.data?.id;

    if (!response.ok && !requiresCheckout) {
      const err: any = new Error(
        `attendance_check_in API error: ${response.status} ${response.statusText}`,
      );
      err.statusCode = response.status;
      throw err;
    }

    const serverRecord = parsed?.data;
    const serverId: string | undefined = serverRecord?.id;
    const optimisticId =
      typeof payload.client_request_id === "string"
        ? `opt-${payload.client_request_id}`
        : null;

    if (!serverId) {
      logger.warn(
        "SyncEngine: attendance_check_in succeeded but response had no data.id; cannot reconcile optimistic row",
        { module: "SYNC_ENGINE", optimisticId },
      );
      return;
    }

    // Drop the optimistic row first so the server row's UUID can be inserted
    // cleanly (cacheManager.write upserts by id and would otherwise leave the
    // opt- row behind). Only delete if the ids actually differ.
    if (optimisticId && optimisticId !== serverId) {
      try {
        await db
          .delete(attendanceLogs)
          .where(eq(attendanceLogs.id, optimisticId));
      } catch (e) {
        logger.warn("SyncEngine: failed to delete optimistic attendance row", {
          module: "SYNC_ENGINE",
          optimisticId,
          error: e,
        });
      }
    }

    await cacheManager.write("attendance", [serverRecord]).catch((e) => {
      logger.warn("SyncEngine: failed to write reconciled attendance row", {
        module: "SYNC_ENGINE",
        serverId,
        error: e,
      });
    });

    logger.info("SyncEngine: reconciled offline attendance check-in", {
      module: "SYNC_ENGINE",
      optimisticId,
      serverId,
      requiresCheckout: !!requiresCheckout,
    });
  }

  /**
   * Replace any still-local (`file:`) URIs in a queued incident status update's
   * `attachments` with uploaded S3 URLs, in place. Unlike a sign-off signature,
   * a completion photo is the point of the request — the backend rejects a
   * completion without one — so a failed upload throws a transient error and
   * the queue retries the item later instead of sending the PATCH.
   */
  private async _uploadLocalIncidentPhotos(
    payload: Record<string, any>,
  ): Promise<void> {
    const photos: unknown = payload.attachments;
    if (!Array.isArray(photos) || !photos.some((u) => typeof u === "string" && u.startsWith("file:"))) {
      return;
    }
    const { StorageService } =
      require("./StorageService") as typeof import("./StorageService");
    const uploaded: string[] = [];
    for (let i = 0; i < photos.length; i += 1) {
      const uri = photos[i];
      if (typeof uri !== "string") continue;
      if (!uri.startsWith("file:")) {
        uploaded.push(uri);
        continue;
      }
      const ext = (uri.split("?")[0]?.split(".").pop() || "jpg").toLowerCase();
      const url = await StorageService.uploadFromLocalUri(
        "jouleops-attachments",
        `incidents/${payload.site_code || "unknown"}/incident/${Date.now()}_${i}_${payload.id}.${ext}`,
        uri,
      );
      if (!url) {
        const err: any = new Error("incident_status_update: completion photo upload failed");
        err.statusCode = 503;
        throw err;
      }
      uploaded.push(url);
    }
    payload.attachments = uploaded;
  }

  /**
   * Flush a queued shift sign-off (End Day review).
   *
   * Two cross-step dependencies the generic handler can't express:
   *  1. The signature may still be a local `file://` URI captured offline — it
   *     must be uploaded to S3 first so the record stores a durable public URL.
   *  2. `attendance_id` may be an `opt-${client_request_id}` placeholder from an
   *     offline check-in; the FK to attendance_logs(id) rejects it, so we
   *     reconcile it to the real UUID (the earlier check-in queue item flushes
   *     first under FIFO ordering).
   */
  private async _processShiftSignoff(
    payload: Record<string, any>,
  ): Promise<void> {
    // 1. Upload a still-local signature before posting the record.
    const sig: string | undefined = payload.signature_url;
    if (typeof sig === "string" && sig.startsWith("file:")) {
      try {
        const { StorageService } =
          require("./StorageService") as typeof import("./StorageService");
        const url = await StorageService.uploadFromLocalUri(
          "jouleops-attachments",
          payload.signature_key ||
            `shift-signoffs/${payload.attendance_id}_${payload.client_request_id}.jpg`,
          sig,
        );
        if (url) payload.signature_url = url;
        // If it's still null (S3 unreachable), fall through and POST the record
        // with the local URI; a later retry re-attempts the upload. The record
        // is the priority — never block the sign-off on the image.
      } catch (e) {
        logger.warn("SyncEngine: signoff signature upload failed; posting record anyway", {
          module: "SYNC_ENGINE",
          error: e,
        });
      }
    }

    // 2. Reconcile an optimistic attendance id to the real server UUID.
    let attendanceId: string = payload.attendance_id || payload.id;
    if (typeof attendanceId === "string" && attendanceId.startsWith("opt-")) {
      const { resolveOptimisticAttendanceId } =
        require("./AttendanceService") as typeof import("./AttendanceService");
      const real = await resolveOptimisticAttendanceId(attendanceId);
      if (!real) {
        // Check-in hasn't reconciled yet — throw a transient error so the queue
        // retries this item on a later flush (FIFO keeps ordering intact).
        const err: any = new Error(
          "shift_signoff: attendance check-in not yet reconciled",
        );
        err.statusCode = 503;
        throw err;
      }
      attendanceId = real;
      payload.attendance_id = real;
    }

    const response = await apiFetch(`/api/attendance/${attendanceId}/signoff`, {
      method: "POST",
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const err: any = new Error(
        `shift_signoff API error: ${response.status} ${response.statusText}`,
      );
      err.statusCode = response.status;
      throw err;
    }
  }

  /**
   * Flush a queued PM instance update and handle a rejected completion.
   *
   * The mobile completion flow writes status="Completed" locally (optimistic)
   * and queues this PUT. The PMService foreground path rolls back + alerts on a
   * 4xx, but an OFFLINE completion is flushed here later — and the generic
   * handler would just increment retry_count and silently dead-letter it, while
   * the device keeps showing "Completed". That divergence (device says done,
   * server says Pending) is exactly the "I completed N PMs but only M show"
   * report. So on a 4xx completion rejection we reconcile the local row to the
   * server's authoritative state and surface the reason, instead of retrying a
   * request the server will reject every time.
   */
  private async _processPmInstanceUpdate(
    payload: Record<string, any>,
  ): Promise<void> {
    // Convert ms-epoch completed_on to ISO string for the Postgres timestamp column.
    if (payload.completed_on && typeof payload.completed_on === "number") {
      payload.completed_on = new Date(payload.completed_on).toISOString();
    }

    const response = await apiFetch(`/api/pm-instances/${payload.id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    if (response.ok) return;

    const isCompletion = payload.status === "Completed";
    const is4xx = response.status >= 400 && response.status < 500;

    // 5xx / network / a non-completion 4xx → let the generic retry + dead-letter
    // logic in _flushQueue handle it (transient, or a normal in-progress save).
    if (!is4xx || !isCompletion) {
      const err: any = new Error(
        `pm_instance_update API error: ${response.status} ${response.statusText}`,
      );
      err.statusCode = response.status;
      throw err;
    }

    let reason = "The server rejected this PM completion.";
    try {
      const errBody = await response.json();
      reason = errBody?.error || reason;
    } catch {
      // No JSON body — keep the generic reason.
    }

    // Reconcile from the server. If that fails (offline/transient) we must NOT
    // dequeue — throw a transient error so the item is retried next cycle rather
    // than dropped with the local row still falsely "Completed".
    await this._reconcilePmInstanceFromServer(payload.id, reason);
  }

  /**
   * Pull the authoritative status for one PM instance and overwrite the local
   * row, undoing an optimistic "Completed" the server refused. Throws on a
   * failed fetch so the caller keeps the queue item for a later retry.
   */
  private async _reconcilePmInstanceFromServer(
    id: string,
    reason: string,
  ): Promise<void> {
    const resp = await apiFetch(
      `/api/pm-instances/${id}?fields=id,status,progress,completed_on`,
    );

    // 404 → the server has no such PM (deleted/regenerated, or this local UUID
    // is a stale orphan after a re-import). There is nothing to reconcile TO and
    // retrying the reconcile-GET would 404 forever, so remove the dead local row
    // (which also un-inflates the local PM counts) and return normally — that
    // lets _flushQueue dequeue the rejected completion instead of looping.
    if (resp.status === 404) {
      await db
        .delete(pmInstances)
        .where(eq(pmInstances.id, id))
        .catch(() => {});
      logger.error(
        "SyncEngine: PM completion rejected and instance is gone server-side; removed local orphan row",
        { module: "SYNC_ENGINE", instanceId: id, reason },
      );
      Alert.alert(
        "PM completion didn't sync",
        `${reason}\n\nThis PM is no longer on the server — it was refreshed/regenerated. It's been removed here; pull to refresh and open the current one.`,
      );
      return;
    }

    if (!resp.ok) {
      const err: any = new Error(
        `pm-instance reconcile fetch failed: ${resp.status}`,
      );
      // Treat as transient (0) so retry_count isn't burned and it isn't dead-lettered.
      err.statusCode = 0;
      throw err;
    }

    const body = await resp.json();
    const srv = body?.data;
    if (srv?.status) {
      await db
        .update(pmInstances)
        .set({
          status: srv.status,
          ...(srv.progress != null ? { progress: String(srv.progress) } : {}),
          completed_on: srv.completed_on
            ? new Date(srv.completed_on).getTime()
            : null,
          updated_at: Date.now(),
        })
        .where(eq(pmInstances.id, id))
        .catch(() => {});
    }

    logger.error(
      "SyncEngine: PM completion rejected by server; rolled local row back to server state",
      { module: "SYNC_ENGINE", instanceId: id, serverStatus: srv?.status, reason },
    );

    Alert.alert(
      "PM completion didn't sync",
      `${reason}\n\nIt's been reverted on this device — please reopen the PM, finish any missing items, and complete it again.`,
    );
  }

  // ── Foreground interval helper ──────────────────────────────────────────
  //
  // The 15-minute foreground poll is cleared when the app backgrounds (see
  // onAppStateChange) and must be recreated on the next foreground. Without a
  // shared helper the "active" branch never restarted it, so the periodic sync
  // died permanently after the first background cycle. Always clear before
  // (re)creating so we can't stack two intervals.
  private startForegroundInterval(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    this.intervalHandle = setInterval(() => {
      if (this._status.connected && this.userId) {
        this.syncNow().catch((e) =>
          logger.warn("SyncEngine: interval sync failed", {
            module: "SYNC_ENGINE",
            error: e,
          }),
        );
      }
    }, 15 * 60 * 1000);
  }

  // ── Event handlers ────────────────────────────────────────────────────────

  private onNetworkChange(state: NetInfoState): void {
    const isConnected = state.isConnected === true;
    this.setStatus({ connected: isConnected });

    // Offline → online transition: trigger sync within 5 seconds (Req 2.2)
    if (!this.wasConnected && isConnected && this.userId) {
      setTimeout(() => {
        this.syncNow().catch((e) =>
          logger.warn("SyncEngine: online-transition sync failed", {
            module: "SYNC_ENGINE",
            error: e,
          }),
        );
      }, 1000); // 1 second debounce, well within the 5-second requirement
    }

    this.wasConnected = isConnected;
  }

  private onAppStateChange(nextState: AppStateStatus): void {
    if (nextState === "active") {
      // App came to foreground — restart the periodic poll (it's cleared on
      // background) and trigger an immediate sync if online (Req 2.1).
      if (this.userId) {
        this.startForegroundInterval();
      }
      if (this._status.connected && this.userId) {
        this.syncNow().catch((e) =>
          logger.warn("SyncEngine: foreground sync failed", {
            module: "SYNC_ENGINE",
            error: e,
          }),
        );
      }
    } else if (nextState === "background" || nextState === "inactive") {
      // Pause interval when backgrounded (Req 2.9)
      // The interval itself won't fire meaningful work since syncNow checks
      // connectivity, but we clear and restart on next foreground for cleanliness.
      if (this.intervalHandle !== null) {
        clearInterval(this.intervalHandle);
        this.intervalHandle = null;
      }
      // Leaving the app is the moment unsent work is most likely to be
      // stranded (complete a PM, lock the phone). Send it now: Android keeps
      // the process running for a while after backgrounding, which is usually
      // enough. If the app is closed first, the background task sends it.
      if (nextState === "background" && this._status.connected && this.userId) {
        this.flushQueue().catch((e) =>
          logger.warn("SyncEngine: send-on-background failed", {
            module: "SYNC_ENGINE",
            error: e,
          }),
        );
      }
    }
  }
}

// ─── Singleton export ─────────────────────────────────────────────────────────

export const syncEngine = new SyncEngineImpl();

/**
 * Registers the background sync task with the OS.
 * Should be called once during app startup (e.g. in _layout.tsx).
 */
export async function registerBackgroundSyncAsync(): Promise<void> {
  try {
    const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_SYNC_TASK);
    if (isRegistered) {
      logger.debug("BackgroundSync: task already registered", { module: "SYNC_ENGINE" });
    }

    // expo-background-task uses WorkManager (Android) / BGTaskScheduler (iOS);
    // both persist across reboot by default, so the old startOnBoot/
    // stopOnTerminate flags from expo-background-fetch are no longer needed.
    // minimumInterval is now in MINUTES (was seconds).
    await BackgroundTask.registerTaskAsync(BACKGROUND_SYNC_TASK, {
      minimumInterval: 15, // 15 minutes (OS minimum)
    });

    logger.info("BackgroundSync: task registered successfully", {
      module: "SYNC_ENGINE",
    });
  } catch (err) {
    logger.error("BackgroundSync: failed to register task", {
      module: "SYNC_ENGINE",
      error: err,
    });
  }
}

export default syncEngine;
