import { eq, and, inArray, notInArray, or, isNull, gte, lte, asc, sql } from "drizzle-orm";
import { db, pmInstances, pmChecklistMaster, pmChecklistItems, pmResponses, offlineQueue } from "@/database";
import { v4 as uuidv4 } from "uuid";
import cacheManager from "./CacheManager";
import { fetchWithTimeout, apiFetch as centralApiFetch } from "../utils/apiHelper";
import { AttachmentQueueService } from "./AttachmentQueueService";
import { hasUnsyncedLocalChanges } from "./localChangeGuard";
import logger from "../utils/logger";
import { API_BASE_URL } from "../constants/api";
import NetInfo from "@react-native-community/netinfo";
import { Alert } from "react-native";
import { toIstDayMs, istDayStartMsFromYmd, istDayEndMsFromYmd } from "../utils/istDate";

const BACKEND_URL = API_BASE_URL;

const apiFetch = async (endpoint: string, options: RequestInit = {}, customTimeout?: number) => {
  return centralApiFetch(`${BACKEND_URL}${endpoint}`, options, customTimeout);
};

/** Server pm_instances row → the local SQLite record. */
function toLocalPmRecord(inst: any) {
  return {
    id: inst.id,
    instance_id: inst.instance_id || null,
    site_code: inst.site_code?.trim().toUpperCase() || "",
    title: inst.title || "",
    asset_id: inst.asset_id || null,
    asset_type: inst.asset_type || "",
    location: inst.location || "",
    frequency: inst.frequency || "",
    status: inst.status || "",
    progress: inst.progress || "0/0",
    assigned_to_name: inst.assigned_to_name || null,
    start_due_date: toIstDayMs(inst.start_due_date),
    maintenance_id: inst.maintenance_id || inst.checklist_id || null,
    client_sign: inst.client_sign || null,
    before_image: inst.before_image || null,
    after_image: inst.after_image || null,
    completed_on: (() => {
      const d = new Date(inst.completed_on);
      return isNaN(d.getTime()) ? null : d.getTime();
    })(),
    // Server sends it as a numeric string; keep null rather than NaN so
    // the execution screen can simply test for presence.
    design_cfm: (() => {
      const n = Number(inst.design_cfm);
      return inst.design_cfm == null || Number.isNaN(n) ? null : n;
    })(),
    created_at: inst.created_at ? new Date(inst.created_at).getTime() : Date.now(),
    updated_at: Date.now(),
  };
}

export interface PMResponseData {
  checklist_item_id: string;
  response_value: string | null;
  readings: string | null;
  remarks: string | null;
  image_url: string | null;
}

const LOCAL_URI_PREFIXES = ["file://", "content://", "ph://", "asset-library://"];
const isLocalUri = (uri?: string | null) =>
  !!uri && LOCAL_URI_PREFIXES.some((p) => uri.startsWith(p));

/**
 * If the given URI is a local file, queue it for deferred upload and
 * return the persistent local URI. Otherwise return the URI as-is.
 */
const queueAttachmentIfLocal = async (
  uri: string | null | undefined,
  folder: string,
  entityType: "pm_instance" | "pm_response",
  entityId: string,
  field: string,
): Promise<string | null> => {
  if (!uri) return null;
  if (!isLocalUri(uri)) return uri;
  return AttachmentQueueService.queueAttachment({
    localUri: uri,
    bucketName: "jouleops-attachments",
    remotePath: `${folder}/${entityId}_${Date.now()}.jpg`,
    relatedEntityType: entityType,
    relatedEntityId: entityId,
    relatedField: field,
  });
};

/**
 * Resolve a PM instance photo (before/after/signature) for a save.
 *
 * Every autosave passes the instance's current photo URIs back in, so a local
 * URI we've already queued must NOT be queued again — that used to copy and
 * re-upload the same photo on every keystroke, which on a weak link meant a
 * pile of competing uploads. Once the queued upload has finished (and deleted
 * its local copy) the public URL is returned instead of the dead file:// path.
 */
const resolveLocalImage = async (
  uri: string | null | undefined,
  folder: string,
  entityType: "pm_instance" | "pm_response",
  entityId: string,
  field: string,
): Promise<string | null> => {
  if (!uri) return null;
  if (!isLocalUri(uri)) return uri;
  const queued = await AttachmentQueueService.findByLocalUri(uri);
  // Already queued: the uploaded link once it has landed, else the saved
  // copy (the camera's own file sits in a cache the OS may purge). Not queued
  // again even if the phone gave up on it — that is reported to the server
  // once, and re-queueing a missing file on every autosave would only repeat it.
  if (queued) return queued.uploaded_url || queued.local_uri;
  return queueAttachmentIfLocal(uri, folder, entityType, entityId, field);
};

const resolveInstanceImage = (
  uri: string | null | undefined,
  folder: string,
  entityId: string,
  field: string,
) => resolveLocalImage(uri, folder, "pm_instance", entityId, field);

const INSTANCE_IMAGE_FIELDS = ["before_image", "after_image", "client_sign"] as const;

/**
 * Start queued photo uploads now instead of on the next sync tick (up to
 * ~15 min away). Best-effort: offline it does nothing and the queue retries on
 * reconnect. Lazy require — SyncEngine imports this module.
 */
const kickQueueFlush = () => {
  NetInfo.fetch()
    .then((state) => {
      if (!state.isConnected) return;
      const { syncEngine } = require("./SyncEngine") as typeof import("./SyncEngine");
      return syncEngine.flushQueue();
    })
    .catch(() => {});
};

/**
 * Server-bound copy of a pm_instance update. A device-local photo path is
 * meaningless to the server (and web would render it as a broken image), so it
 * is left out; the attachment queue re-pushes the public URL once the upload
 * lands. Nulls are left out too so a save never blanks a photo server-side.
 */
const withoutLocalImages = <T extends Record<string, any>>(payload: T): T => {
  const out: Record<string, any> = { ...payload };
  for (const field of INSTANCE_IMAGE_FIELDS) {
    if (field in out && (!out[field] || isLocalUri(out[field]))) {
      delete out[field];
    }
  }
  return out as T;
};

type PMInstanceRow = typeof pmInstances.$inferSelect;
type PMChecklistItemRow = typeof pmChecklistItems.$inferSelect;
type PMResponseRow = typeof pmResponses.$inferSelect;

const PMService = {
  /**
   * Remove this PM's still-pending pm_instance_update items and return their
   * payloads merged oldest→newest, so the caller can fold them under its own
   * update. Dropping them outright lost whatever hadn't reached the server
   * yet — offline, the first autosave discarded the queued start
   * (status/start_datetime/assignee), and an edit after completion discarded
   * the queued "Completed" itself.
   */
  async prunePendingInstanceUpdates(
    instanceId: string,
  ): Promise<Record<string, any>> {
    const pending = await db
      .select({ id: offlineQueue.id, payload: offlineQueue.payload })
      .from(offlineQueue)
      .where(
        and(
          eq(offlineQueue.entity_type, "pm_instance_update"),
          eq(offlineQueue.status, "pending"),
        ),
      );

    let merged: Record<string, any> = {};
    for (const row of pending) {
      let parsed: any;
      try {
        parsed = JSON.parse(row.payload);
      } catch {
        continue;
      }
      if (parsed?.id !== instanceId) continue;
      merged = { ...merged, ...parsed };
      await db.delete(offlineQueue).where(eq(offlineQueue.id, row.id));
    }
    return merged;
  },

  /**
   * Fetch PM instances from API and cache them to local DB.
   *
   * `opts.stampSync` (default true) controls whether `cacheManager.write`
   * bumps the domain `last_synced_at`. SyncEngine's multi-site loop passes
   * `false` and stamps once at the end, so a per-site failure can't lock
   * the whole domain "fresh" with a partial pull.
   *
   * `opts.throwOnError` (default false) lets the caller distinguish a real
   * fetch failure from an empty server response — the multi-site loop uses
   * this to abort and leave the domain eligible for the next sync tick.
   */
  async fetchFromAPI(
    siteCode: string,
    limit?: number,
    offset?: number,
    fromDate?: string | Date,
    toDate?: string | Date,
    status?: string,
    opts?: { stampSync?: boolean; throwOnError?: boolean },
  ): Promise<any[]> {
    const stampSync = opts?.stampSync !== false;
    const throwOnError = opts?.throwOnError === true;
    try {
      let endpoint = `/api/pm-instances/site/${siteCode}`;
      const params = new URLSearchParams();
      
      const formatDate = (d: any) => {
        if (!d) return undefined;
        if (typeof d === "string") return d;
        if (typeof d === "number") return new Date(d).toISOString();
        if (d instanceof Date) return d.toISOString();
        // Fallback for cases like invalid Date objects or other types
        try {
          const parsed = new Date(d);
          return isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
        } catch {
          return undefined;
        }
      };

      const requestedLimit = limit || 50;
      params.append("limit", requestedLimit.toString());
      if (offset !== undefined) params.append("page", (Math.floor(offset / requestedLimit) + 1).toString());
      
      const formattedFromDate = formatDate(fromDate);
      if (formattedFromDate) params.append("from_date", formattedFromDate);
      
      const formattedToDate = formatDate(toDate);
      if (formattedToDate) params.append("to_date", formattedToDate);
      
      if (status && status !== "All") params.append("status", status);
      
      if (params.toString()) endpoint += `?${params.toString()}`;

      const response = await apiFetch(endpoint);
      if (!response.ok) {
        // Surface real failures (auth, 5xx, etc.) to a sync caller that
        // gates domain freshness on every site succeeding. Otherwise keep
        // the legacy silent-empty contract that the screen relies on.
        if (throwOnError) {
          const err: any = new Error(`pm-instances API ${response.status}`);
          err.statusCode = response.status;
          throw err;
        }
        return [];
      }
      const data = await response.json();

      if (data.success && data.data?.length > 0) {
        const records = data.data.map((inst: any) => ({
          id: inst.id,
          instance_id: inst.instance_id || null,
          site_code: (inst.site_code || siteCode).trim().toUpperCase(),
          title: inst.title || "",
          asset_id: inst.asset_id || null,
          asset_type: inst.asset_type || "",
          location: inst.location || "",
          frequency: inst.frequency || "",
          status: inst.status || "",
          progress: inst.progress || "0/0",
          assigned_to_name: inst.assigned_to_name || null,
          start_due_date: toIstDayMs(inst.start_due_date),
          maintenance_id: inst.maintenance_id || inst.checklist_id || null,
          client_sign: inst.client_sign || null,
          before_image: inst.before_image || null,
          after_image: inst.after_image || null,
          completed_on: (() => {
            const d = new Date(inst.completed_on);
            return isNaN(d.getTime()) ? null : d.getTime();
          })(),
          // Server sends it as a numeric string; keep null rather than NaN so
          // the execution screen can simply test for presence.
          design_cfm: (() => {
            const n = Number(inst.design_cfm);
            return inst.design_cfm == null || Number.isNaN(n) ? null : n;
          })(),
          created_at: inst.created_at ? new Date(inst.created_at).getTime() : Date.now(),
          updated_at: Date.now(),
        }));

        // Filter out records that are currently in the local sync queue to avoid overwriting "new" local data with "stale" server data.
        const pendingIds = await this.getPendingInstanceIds();
        const finalRecords = records.filter((r: any) => !pendingIds.includes(r.id));

        if (finalRecords.length > 0) {
          await cacheManager.write("pm_instances", finalRecords, { stampSync });
        }
        
        // Pre-fetch linked checklists
        const checklistIds = [...new Set(data.data.map((i: any) => i.maintenance_id || i.checklist_id).filter(Boolean))] as string[];
        for (const cid of checklistIds) {
           this.fetchChecklistItemsFromAPI(cid).catch(() => {});
        }

        return data.data;
      }
      return [];
    } catch (error) {
      logger.error("Failed to fetch PM instances from API", { module: "PM_SERVICE", error, siteCode });
      if (throwOnError) throw error;
      return [];
    }
  },

  /**
   * Reconcile the local PM cache for a due-date window against the server and
   * delete orphans the server no longer has.
   *
   * PM instances are server-authoritative (created via import; never on the
   * device). When a window is regenerated server-side — e.g. a month is deleted
   * and re-imported, which assigns brand-new ids — `cacheManager.write` upserts
   * the new rows by id but never removes the old ones, so stale orphans pile up:
   * they inflate the on-screen counts and 404 when completed. This fetches the
   * authoritative id-set for the window and prunes local rows the server no
   * longer returns.
   *
   * Safety: only prunes when it has provably fetched the COMPLETE window
   * (collected ids === pagination.total), never touches a row with a pending
   * local change, and is a no-op offline. Worst case (a guard misfires) is a
   * re-pull on the next sync — no server data is ever touched.
   */
  async reconcilePmWindow(
    siteCode: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<void> {
    if (!siteCode || siteCode === "all" || !fromDate || !toDate) return;
    try {
      const netState = await NetInfo.fetch();
      if (!netState.isConnected) return;

      const limit = 1000;
      const serverIds = new Set<string>();
      let total: number | null = null;
      let page = 1;
      // Page through the window collecting only ids (fields=id keeps it light).
      for (let i = 0; i < 50; i++) {
        const params = new URLSearchParams({
          fields: "id",
          limit: String(limit),
          page: String(page),
          from_date: String(fromDate),
          to_date: String(toDate),
        });
        const resp = await apiFetch(
          `/api/pm-instances/site/${siteCode}?${params.toString()}`,
        );
        if (!resp.ok) return; // can't confirm completeness → don't prune
        const body = await resp.json();
        if (!body?.success || !Array.isArray(body.data)) return;
        for (const r of body.data) if (r?.id) serverIds.add(String(r.id));
        total = body.pagination?.total ?? total;
        if (body.data.length < limit) break; // last page reached
        page++;
      }

      // Completeness guard: never prune unless we truly fetched the whole set.
      if (total == null || serverIds.size < total) return;

      const lo = istDayStartMsFromYmd(fromDate);
      const hi = istDayEndMsFromYmd(toDate);
      if (lo == null || hi == null) return;

      const code = String(siteCode).trim().toUpperCase();
      const pendingIds = new Set(await this.getPendingInstanceIds());

      const localRows = await db
        .select({ id: pmInstances.id })
        .from(pmInstances)
        .where(
          and(
            eq(pmInstances.site_code, code),
            gte(pmInstances.start_due_date, lo),
            lte(pmInstances.start_due_date, hi),
          ),
        );

      const orphanIds = localRows
        .map((r) => r.id)
        .filter((id) => !serverIds.has(String(id)) && !pendingIds.has(id));

      if (orphanIds.length > 0) {
        await db.delete(pmInstances).where(inArray(pmInstances.id, orphanIds));
        await db
          .delete(pmResponses)
          .where(inArray(pmResponses.instance_id, orphanIds))
          .catch(() => {});
        logger.info("reconcilePmWindow: pruned orphaned PM instances", {
          module: "PM_SERVICE",
          siteCode: code,
          pruned: orphanIds.length,
          serverCount: serverIds.size,
        });
      }
    } catch (err) {
      logger.warn("reconcilePmWindow failed", { module: "PM_SERVICE", error: err });
    }
  },

  /**
   * Helper to identify PM instances that have pending local changes.
   */
  async getPendingInstanceIds(): Promise<string[]> {
    try {
      const results = await db
        .select({ payload: offlineQueue.payload })
        .from(offlineQueue)
        .where(
          and(
            eq(offlineQueue.entity_type, "pm_instance_update"),
            eq(offlineQueue.status, "pending"),
          ),
        );

      return results
        .map((r) => {
          try {
            const parsed = JSON.parse(r.payload);
            return parsed.id;
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch (error) {
      logger.error("Error fetching pending instance IDs", { module: "PM_SERVICE", error });
      return [];
    }
  },

  /**
   * Get all pending updates from the queue as an ID-to-Update map.
   */
  async getPendingUpdatesMap(): Promise<Record<string, Partial<any>>> {
    try {
      const results = await db
        .select({ payload: offlineQueue.payload, created_at: offlineQueue.created_at })
        .from(offlineQueue)
        .where(
          and(
            eq(offlineQueue.entity_type, "pm_instance_update"),
            eq(offlineQueue.status, "pending"),
          ),
        );

      const map: Record<string, any> = {};
      const latestById: Record<string, number> = {};
      results.forEach((r) => {
        try {
          const parsed = JSON.parse(r.payload);
          if (!parsed.id) return;
          const ts = Number(r.created_at || 0);
          // Keep only the latest pending update for each instance.
          if (!latestById[parsed.id] || ts >= latestById[parsed.id]) {
            latestById[parsed.id] = ts;
            map[parsed.id] = parsed;
          }
        } catch {}
      });
      return map;
    } catch (error) {
      return {};
    }
  },

  async fetchInstanceFromAPI(instanceId: string): Promise<PMInstanceRow | null> {
    try {
      const response = await apiFetch(`/api/pm-instances/${instanceId}`);
      const data = await response.json();
      if (data.success && data.data) {
        const inst = data.data;
        const record = toLocalPmRecord(inst);
        // Avoid overwriting if this specific instance has a pending local change
        const pendingIds = await this.getPendingInstanceIds();
        if (!pendingIds.includes(record.id)) {
          // stampSync:false — caching ONE instance (e.g. opening a PM detail)
          // must not mark the whole pm_instances domain fresh, which would make
          // SyncEngine's TTL gate skip the next multi-site pull and leave other
          // sites' instances stale.
          await cacheManager.write("pm_instances", [record], { stampSync: false });
        }
        return record as PMInstanceRow;
      }
      return null;
    } catch (error) {
      logger.error("Failed to fetch single PM instance", { module: "PM_SERVICE", instanceId, error });
      return null;
    }
  },

  /**
   * Re-read ONE instance for a live-update event and keep the local cache in
   * step. Instances with unsynced local work (a queued status/completion
   * update or checklist responses) are left alone — the technician's changes
   * win until they sync. 404 = gone server-side: the local row is dropped.
   */
  async refreshInstanceFromServer(
    instanceId: string,
  ): Promise<"updated" | "deleted" | "skipped" | "failed"> {
    try {
      // Unsynced local work (queued edits, photos still uploading) wins over
      // the server copy until it has synced — checked again after the fetch,
      // in case the technician acted while it was in flight.
      if (await hasUnsyncedLocalChanges("pm_instance", instanceId)) return "skipped";

      const response = await apiFetch(`/api/pm-instances/${encodeURIComponent(instanceId)}`);
      if (response.status === 404) {
        if (await hasUnsyncedLocalChanges("pm_instance", instanceId)) return "skipped";
        await db.delete(pmInstances).where(eq(pmInstances.id, instanceId));
        return "deleted";
      }
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.success || !data.data) return "failed";
      if (await hasUnsyncedLocalChanges("pm_instance", instanceId)) return "skipped";
      await cacheManager.write("pm_instances", [toLocalPmRecord(data.data)], { stampSync: false });
      return "updated";
    } catch (error) {
      logger.warn("Realtime PM refresh failed", { module: "PM_SERVICE", instanceId, error });
      return "failed";
    }
  },

  /**
   * Get all PM instances for a site from local database.
   * Filtering is handled in memory for stability.
   */
  async getLocalInstances(siteCode: string) {
    try {
      if (!siteCode || siteCode === "all") return [];
      
      const cleanSiteCode = siteCode.trim().toUpperCase();
      
      return await db
        .select()
        .from(pmInstances)
        .where(eq(pmInstances.site_code, cleanSiteCode))
        .orderBy(asc(pmInstances.start_due_date));
    } catch (error: any) {
      logger.error("Error fetching local PM instances", { module: "PM_SERVICE", error: error.message });
      return [];
    }
  },

  async getInstanceByServerId(serverId: string): Promise<PMInstanceRow | null> {
    const results = await db.select().from(pmInstances).where(eq(pmInstances.id, serverId));
    return results.length > 0 ? results[0] : null;
  },

  /**
   * Resolve the UUID the server CURRENTLY uses for this PM via its stable
   * business `instance_id`.
   *
   * PM instances are re-imported server-side with fresh `gen_random_uuid()`
   * primary keys but a preserved `instance_id`. A device holding the pre-import
   * UUID would 404 on completion — discarding the operator's work and showing
   * the "no longer on the server" rollback. This probes the server by the
   * stable key; if the UUID rotated, it re-points the queued offline items at
   * the live UUID and returns it so the completion (and its responses) land on
   * the correct row.
   *
   * Falls back to `localId` (current behaviour) when offline, when no
   * `instance_id` is known (rows cached before the column existed), or when the
   * business key itself is gone server-side — in which case the caller's PUT
   * legitimately 404s and surfaces the rollback message.
   */
  async resolveCurrentServerId(
    localId: string,
    businessInstanceId: string | null | undefined,
  ): Promise<string> {
    if (!businessInstanceId) return localId;
    try {
      const resp = await apiFetch(
        `/api/pm-instances/${encodeURIComponent(businessInstanceId)}?fields=id`,
      );
      if (!resp.ok) return localId; // 404 → genuinely deleted; let the PUT report it
      const body = await resp.json();
      const currentId: string | undefined = body?.data?.id;
      if (!currentId || currentId === localId) return localId;

      logger.warn("PM instance UUID rotated server-side; re-keying to live id", {
        module: "PM_SERVICE",
        businessInstanceId,
        staleId: localId,
        currentId,
      });
      await this.rekeyQueuedInstanceItems(localId, currentId);
      return currentId;
    } catch {
      // Offline / transient — proceed with the local id; the queue retries.
      return localId;
    }
  },

  /**
   * Re-point this instance's pending offline-queue items from a stale server
   * UUID to the live one. Backend pm_responses are FK'd to the instance UUID,
   * so the queued response upserts must carry the live id for the server's
   * completion validation to see them. Local pm_responses rows stay on the old
   * id — a subsequent pull + reconcile prunes the orphan once completion lands.
   */
  async rekeyQueuedInstanceItems(oldId: string, newId: string): Promise<void> {
    try {
      const rows = await db
        .select({
          id: offlineQueue.id,
          entity_type: offlineQueue.entity_type,
          payload: offlineQueue.payload,
        })
        .from(offlineQueue)
        .where(
          and(
            eq(offlineQueue.status, "pending"),
            inArray(offlineQueue.entity_type, [
              "pm_response_upsert",
              "pm_instance_update",
            ]),
          ),
        );

      for (const row of rows) {
        let parsed: any;
        try {
          parsed = JSON.parse(row.payload);
        } catch {
          continue;
        }
        let changed = false;
        if (row.entity_type === "pm_response_upsert" && parsed?.instance_id === oldId) {
          parsed.instance_id = newId;
          changed = true;
        } else if (row.entity_type === "pm_instance_update" && parsed?.id === oldId) {
          parsed.id = newId;
          changed = true;
        }
        if (changed) {
          await db
            .update(offlineQueue)
            .set({ payload: JSON.stringify(parsed) })
            .where(eq(offlineQueue.id, row.id));
        }
      }
    } catch (error) {
      logger.error("Failed to re-key queued PM items to live instance id", {
        module: "PM_SERVICE",
        oldId,
        newId,
        error,
      });
    }
  },

  async fetchChecklistItemsFromAPI(checklistId: string): Promise<any[]> {
    try {
      const response = await apiFetch(`/api/pm-checklists/${checklistId}`);
      const data = await response.json();
      if (data.success && data.data) {
        const items = Array.isArray(data.data) ? data.data : [data.data];
        const master = items[0];
        if (master?.id || master?.checklist_id) {
          await db.insert(pmChecklistMaster).values({
            id: master.checklist_id || master.id,
            title: master.title || master.checklist_title || "",
            asset_type: master.asset_type || null,
            frequency: master.frequency || null,
            created_at: master.created_at ? new Date(master.created_at).getTime() : Date.now(),
          }).onConflictDoUpdate({ target: pmChecklistMaster.id, set: { title: master.title || "" } });
        }
        const itemRecords = items.map((item: any) => {
          const itemId = item.id || item.checklist_item_id;
          if (!itemId) return null;
          return {
            id: itemId,
            checklist_id: item.checklist_id || checklistId,
            task_name: item.task_name || "",
            sequence_no: item.sequence_no ?? null,
            image_mandatory: !!item.image_mandatory,
            remarks_mandatory: !!item.remarks_mandatory,
            readings_mandatory: !!item.readings_mandatory,
          };
        }).filter(Boolean) as Record<string, any>[];
        await cacheManager.write("pm_checklist_items", itemRecords);

        // Reconcile: the server is authoritative for a checklist's item set.
        // cacheManager.write only upserts, so items removed on the server —
        // e.g. when a checklist is deleted and recreated — would otherwise
        // linger locally forever and show up as stale tasks. Delete any cached
        // item for THIS checklist that the server no longer returns. Guarded on
        // a non-empty server set so a transient empty/failed fetch can never
        // wipe a validly-cached checklist while offline.
        const serverItemIds = itemRecords
          .map((r) => r.id)
          .filter(Boolean) as string[];
        if (serverItemIds.length > 0) {
          await db
            .delete(pmChecklistItems)
            .where(
              and(
                eq(pmChecklistItems.checklist_id, checklistId),
                notInArray(pmChecklistItems.id, serverItemIds),
              ),
            );
        }
        return items;
      }
      return [];
    } catch (error) {
      logger.error("Failed to fetch checklist items", { module: "PM_SERVICE", checklistId, error });
      return [];
    }
  },

  async getChecklistItems(checklistId: string): Promise<PMChecklistItemRow[]> {
    return db.select().from(pmChecklistItems).where(eq(pmChecklistItems.checklist_id, checklistId)).orderBy(asc(pmChecklistItems.sequence_no));
  },

  async getResponsesForInstance(instanceId: string): Promise<PMResponseRow[]> {
    return db.select().from(pmResponses).where(eq(pmResponses.instance_id, instanceId));
  },

  /**
   * Fetches existing responses for a PM instance from the API and caches them.
   */
  async fetchInstanceResponses(instanceId: string): Promise<PMResponseRow[]> {
    try {
      const response = await apiFetch(`/api/pm-response/instance/${instanceId}`);
      if (!response.ok) return [];
      
      const data = await response.json();
      if (data.success && Array.isArray(data.data)) {
        const records = data.data.map((r: any) => ({
          id: r.id,
          instance_id: instanceId,
          checklist_item_id: r.checklist_id, // Server's checklist_id is mobile's checklist_item_id
          response_value: r.response_value || null,
          remarks: r.remarks || null,
          image_url: r.image_url || null,
          readings: r.readings || null,
          created_at: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
          updated_at: r.updated_at ? new Date(r.updated_at).getTime() : Date.now(),
        }));
        
        // A task photo still waiting on the phone isn't on the server yet;
        // the server's empty value must not replace it, or the photo drops
        // off the screen (and the next save would send the blank).
        const local = await this.getResponsesForInstance(instanceId);
        const pendingPhoto = new Map(
          local
            .filter((l) => isLocalUri(l.image_url))
            .map((l) => [l.checklist_item_id, l.image_url as string]),
        );
        const merged = records.map((r: any) => {
          const onPhone = pendingPhoto.get(r.checklist_item_id);
          return !r.image_url && onPhone ? { ...r, image_url: onPhone } : r;
        });
        if (merged.length > 0) {
          await cacheManager.write("pm_responses", merged);

          // Reconcile orphans: the server is authoritative for an instance's
          // response set. When a checklist is deleted and recreated, responses
          // tied to the OLD checklist items stay attached to this instance
          // (cacheManager only upserts) and inflate progress — e.g. "20/10".
          // Delete local responses for this instance that the server no longer
          // has, but KEEP anything still pending in offline_queue (unsynced
          // offline work the server hasn't seen yet). Guarded on a non-empty
          // server set so a transient empty response can't purge a valid draft.
          const keepItemIds = new Set(
            records.map((r: any) => r.checklist_item_id).filter(Boolean),
          );
          const pendingResponses = await db
            .select({ payload: offlineQueue.payload })
            .from(offlineQueue)
            .where(
              and(
                eq(offlineQueue.entity_type, "pm_response_upsert"),
                eq(offlineQueue.status, "pending"),
              ),
            );
          for (const p of pendingResponses) {
            try {
              const parsed = JSON.parse(p.payload);
              // pm_response_upsert payloads map checklist_item_id -> checklist_id
              if (parsed?.instance_id === instanceId && parsed?.checklist_id) {
                keepItemIds.add(parsed.checklist_id);
              }
            } catch {
              // Malformed payload — skip.
            }
          }
          const keepIds = Array.from(keepItemIds) as string[];
          await db
            .delete(pmResponses)
            .where(
              and(
                eq(pmResponses.instance_id, instanceId),
                notInArray(pmResponses.checklist_item_id, keepIds),
              ),
            );
        }
        return merged;
      }
      return [];
    } catch (error) {
      logger.error("Failed to fetch instance responses", { module: "PM_SERVICE", instanceId, error });
      return [];
    }
  },

  async saveExecutionProgress(
    instanceServerId: string,
    responses: PMResponseData[],
    options?: { status?: string; beforeImage?: string | null; afterImage?: string | null; clientSign?: string | null; completed_on?: number | null; awaitNetwork?: boolean }
  ): Promise<void> {
    let localInstance = await this.getInstanceByServerId(instanceServerId);
    // If this PM was opened from API before being cached locally, hydrate once
    // so status/progress updates still persist.
    if (!localInstance) {
      localInstance = await this.fetchInstanceFromAPI(instanceServerId);
    }
    // Capture pre-mutation status/completed_on so a server-side rejection on
    // a Completed-transition can roll the local row back. Without this, the
    // local cache shows Completed while the server still says In-progress.
    const previousStatus = localInstance?.status ?? null;
    const previousCompletedOn = localInstance?.completed_on ?? null;
    /** A task photo in this save is waiting on the phone to upload. */
    let photoQueued = false;

    for (const data of responses) {
      if (data.response_value === undefined) continue;
      
      const [existing] = await db.select().from(pmResponses).where(and(eq(pmResponses.instance_id, instanceServerId), eq(pmResponses.checklist_item_id, data.checklist_item_id)));
      
      const responseId = existing?.id ?? uuidv4();
      // A task photo still on the phone (taken offline, or its upload failed)
      // goes through the upload queue, which sends its link once it lands.
      // It used to be sent as the phone's own file path, which the web can
      // never show (hundreds of answers on the server hold one).
      const imageUrl = await resolveLocalImage(
        data.image_url, "pm-checklists", "pm_response", responseId, "image_url",
      );
      if (isLocalUri(imageUrl)) photoQueued = true;
      const row = { ...data, image_url: imageUrl };
      if (existing) {
        await db.update(pmResponses).set({ ...row, updated_at: Date.now() }).where(eq(pmResponses.id, existing.id));
      } else {
        await db.insert(pmResponses).values({
          id: responseId,
          instance_id: instanceServerId,
          ...row,
          created_at: Date.now(),
          updated_at: Date.now()
        });
      }

      // Enqueue response for synchronization
      await db.insert(offlineQueue).values({
        id: uuidv4(),
        entity_type: "pm_response_upsert",
        operation: "update", // We use 'update' as a general 'upsert' operation in SyncEngine
        payload: JSON.stringify({
          id: responseId,
          instance_id: instanceServerId,
          checklist_id: data.checklist_item_id, // Map checklist_item_id -> checklist_id for backend
          response_value: data.response_value,
          remarks: data.remarks,
          // Left out while the photo is on the phone, so the server keeps
          // what it has; the upload queue sends the link.
          ...(isLocalUri(imageUrl) ? {} : { image_url: imageUrl }),
          readings: data.readings,
        }),
        created_at: Date.now(),
        retry_count: 0,
        last_error: null,
        status: "pending",
      });
    }

    const currentResponses = await this.getResponsesForInstance(instanceServerId);
    const checklistItems = localInstance?.maintenance_id
      ? await this.getChecklistItems(localInstance.maintenance_id)
      : [];
    // Count only responses tied to a CURRENT checklist item. Responses left
    // over from a deleted/replaced checklist must not inflate progress — that
    // is what previously produced bogus values like "20/10".
    const answeredCount =
      checklistItems.length > 0
        ? checklistItems.filter((it) =>
            currentResponses.some(
              (r) => r.checklist_item_id === it.id && r.response_value,
            ),
          ).length
        : currentResponses.filter((r) => r.response_value).length;
    const totalCount =
      checklistItems.length > 0
        ? checklistItems.length
        : Math.max(
            currentResponses.length,
            responses.filter((r) => r.response_value !== undefined).length,
          );
    const progressStr = totalCount > 0 ? `${answeredCount}/${totalCount}` : undefined;

    const updateData: any = { updated_at: Date.now() };
    if (progressStr) updateData.progress = progressStr;
    if (options?.status) updateData.status = options.status;
    if (options?.completed_on !== undefined) {
      updateData.completed_on = options.completed_on;
    }

    // A missing photo is never written as null — nothing on this screen
    // removes one, so null only means "not loaded here" and must not wipe it.
    const beforeImage = await resolveInstanceImage(
      options?.beforeImage, "pm-completion", instanceServerId, "before_image",
    );
    if (beforeImage) updateData.before_image = beforeImage;

    const afterImage = await resolveInstanceImage(
      options?.afterImage, "pm-completion", instanceServerId, "after_image",
    );
    if (afterImage) updateData.after_image = afterImage;

    const clientSign = await resolveInstanceImage(
      options?.clientSign, "pm-signatures", instanceServerId, "client_sign",
    );
    if (clientSign) updateData.client_sign = clientSign;

    await db.update(pmInstances).set(updateData).where(eq(pmInstances.id, instanceServerId));

    // Enqueue instance metadata update, folding in any still-pending update
    // for the same PM so an unsent start/completion isn't lost.
    const unsent = await this.prunePendingInstanceUpdates(instanceServerId);
    const serverUpdate = withoutLocalImages({ ...unsent, ...updateData });
    const queueItemId = uuidv4();
    await db.insert(offlineQueue).values({
      id: queueItemId,
      entity_type: "pm_instance_update",
      operation: "update",
      payload: JSON.stringify({ ...serverUpdate, id: instanceServerId }),
      created_at: Date.now(),
      retry_count: 0,
      last_error: null,
      status: "pending",
    });

    // Build API-safe payload: convert completed_on from ms-epoch to ISO string
    // so Postgres timestamp columns accept the value.
    const apiPayload = { ...serverUpdate };
    delete apiPayload.id;
    if (apiPayload.completed_on && typeof apiPayload.completed_on === "number") {
      apiPayload.completed_on = new Date(apiPayload.completed_on).toISOString();
    }

    // Network-side work: response flush (if completion) + completion PUT.
    // Extracted so the caller can choose to await it (default — keeps the
    // strict completion-validation semantics) or fire-and-forget it
    // (`awaitNetwork: false` — used by Sign & Complete to make the UI feel
    // instant). Background-mode rejections still roll back local state via
    // the same code path and surface to the user via Alert.alert.
    const pushToServer = async () => {
      const netState = await NetInfo.fetch();
      if (!netState.isConnected) return;

      // Only on the Completed transition: resolve the UUID the server currently
      // uses for this PM. If the window was re-imported, our local UUID is a
      // stale orphan; this re-points the queued responses + completion at the
      // live UUID (via the stable instance_id) so they don't 404 and discard
      // the operator's work. Gated to completion so the extra probe never runs
      // on the frequent in-progress autosaves — a stale in-progress PUT just
      // stays queued (no data loss, no rollback), and the queued items it
      // leaves behind are re-keyed here when the PM is finally completed.
      const serverId =
        options?.status === "Completed"
          ? await this.resolveCurrentServerId(
              instanceServerId,
              localInstance?.instance_id,
            )
          : instanceServerId;

      // The server validates Completed transitions against its own DB. Any
      // pm_response_upsert items still queued for this instance must reach
      // the server first, otherwise validation reports "missing responses"
      // for the rows the user typed in moments ago while offline.
      if (options?.status === "Completed") {
        try {
          await this.flushPendingResponsesForInstance(serverId);
        } catch (err) {
          logger.warn("Pre-completion response flush failed", {
            module: "PM_SERVICE",
            instanceId: serverId,
            error: err,
          });
        }
      }

      try {
        const response = await apiFetch(`/api/pm-instances/${serverId}`, {
          method: "PUT",
          body: JSON.stringify(apiPayload),
        });
        if (response.ok) {
          await cacheManager.dequeue(queueItemId);
        } else {
          const isCompletionAttempt = options?.status === "Completed";
          const is4xx = response.status >= 400 && response.status < 500;

          if (isCompletionAttempt && is4xx) {
            // Server rejected the completion (mandatory field missing,
            // permission, etc.). Roll back the optimistic local status so
            // cache and server agree, drop the queued PUT — it would 4xx
            // every retry until dead-letter — and surface the message so
            // the caller can show it to the user instead of swallowing it.
            let errorBody: any = null;
            try {
              errorBody = await response.json();
            } catch {
              // No JSON body — fall back to a generic message below.
            }

            // A 404 here means the server has no row for `serverId` even after
            // resolveCurrentServerId tried to follow the stable instance_id to
            // the live UUID — i.e. the PM was genuinely deleted server-side (or
            // this is a legacy local row with no instance_id to resolve by). A
            // plain re-import / UUID rotation would have been redirected above
            // and never reach here. Rolling back to "In-progress" would leave a
            // dead row on screen to be re-tapped (and re-404), and the orphan
            // also inflates the local PM counts. Remove it locally so the list +
            // counts self-correct, and tell the operator to refresh.
            if (response.status === 404) {
              await db
                .delete(pmInstances)
                .where(eq(pmInstances.id, instanceServerId))
                .catch(() => {});
              await cacheManager.dequeue(queueItemId);
              const err: any = new Error(
                "This PM is no longer on the server — it was refreshed/regenerated. It's been removed here; pull to refresh and open the current one.",
              );
              err.name = "PMCompletionBlockedError";
              err.statusCode = 404;
              throw err;
            }

            // pm_instances.status is NOT NULL — skip the row update if we
            // never had a previous local row to roll back to. Either way,
            // dequeue the bad PUT so SyncEngine doesn't burn retries on a
            // request the server will reject every time.
            if (previousStatus) {
              await db
                .update(pmInstances)
                .set({
                  status: previousStatus,
                  completed_on: previousCompletedOn,
                  updated_at: Date.now(),
                })
                .where(eq(pmInstances.id, instanceServerId));
            }

            await cacheManager.dequeue(queueItemId);

            const message =
              errorBody?.error ||
              "PM completion was rejected by the server.";
            const err: any = new Error(message);
            err.name = "PMCompletionBlockedError";
            err.statusCode = response.status;
            err.details = errorBody?.details?.validation ?? null;
            throw err;
          }

          logger.warn("PM instance PUT returned non-OK, keeping in queue", {
            module: "PM_SERVICE",
            status: response.status,
            instanceId: instanceServerId,
          });
        }
      } catch (err: any) {
        if (err?.name === "PMCompletionBlockedError") throw err;
        logger.warn("Immediate PM update failed, staying in queue", { module: "PM_SERVICE", error: err });
      }
    };

    // A photo still on-device has an upload waiting in the queue — start it
    // once this save's own PUT has gone out (not alongside it).
    const hasQueuedPhoto =
      photoQueued || [beforeImage, afterImage, clientSign].some(isLocalUri);

    if (options?.awaitNetwork === false) {
      // Fire-and-forget. Rejections from PMCompletionBlockedError surface as
      // a non-blocking alert — the user may have already navigated away, so
      // the alert is the only signal that the server rolled back their
      // completion. The local row was already rolled back inside pushToServer.
      pushToServer().catch((err) => {
        if (err?.name === "PMCompletionBlockedError") {
          const details = (err as any)?.details;
          const detailLines: string[] = [];
          if (details?.missing_responses?.length) detailLines.push(`• ${details.missing_responses.length} task(s) missing response`);
          if (details?.missing_measure_readings?.length) detailLines.push(`• ${details.missing_measure_readings.length} task(s) missing readings`);
          if (details?.missing_mandatory_remarks?.length) detailLines.push(`• ${details.missing_mandatory_remarks.length} task(s) missing remarks`);
          if (details?.missing_mandatory_images?.length) detailLines.push(`• ${details.missing_mandatory_images.length} task(s) missing images`);
          if (details?.missing_before_image) detailLines.push(`• Before photo missing`);
          if (details?.missing_after_image) detailLines.push(`• After photo missing`);
          const fullMessage = detailLines.length > 0
            ? `${err.message}\n\n${detailLines.join("\n")}`
            : err.message;
          Alert.alert("PM completion rolled back", fullMessage);
        }
      }).finally(() => {
        if (hasQueuedPhoto) kickQueueFlush();
      });
    } else {
      try {
        await pushToServer();
      } finally {
        if (hasQueuedPhoto) kickQueueFlush();
      }
    }
  },

  /**
   * Push any queued pm_response_upsert items for `instanceServerId` to the
   * server before a completion attempt. Items that POST successfully are
   * dequeued; failures are left in the queue for SyncEngine to retry on its
   * next flush.
   */
  async flushPendingResponsesForInstance(instanceServerId: string): Promise<void> {
    const rows = await db
      .select({ id: offlineQueue.id, payload: offlineQueue.payload })
      .from(offlineQueue)
      .where(
        and(
          eq(offlineQueue.entity_type, "pm_response_upsert"),
          eq(offlineQueue.status, "pending"),
        ),
      );

    // Filter to this instance's pending responses first so we don't fan out
    // POSTs for unrelated PMs.
    const toFlush: { queueId: string; payload: any }[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload);
        if (parsed?.instance_id === instanceServerId) {
          toFlush.push({ queueId: row.id, payload: parsed });
        }
      } catch {
        // Malformed payload — skip.
      }
    }

    // Parallel POST: each pm_response_upsert is independent and the backend
    // is idempotent on (instance_id, checklist_id), so request order doesn't
    // matter. Sequential awaits previously made completion latency = N ×
    // roundtrip on the critical path of Sign & Complete. allSettled keeps a
    // single transient failure from cancelling the rest — failed items stay
    // queued for SyncEngine to retry.
    await Promise.allSettled(
      toFlush.map(async ({ queueId, payload }) => {
        try {
          const response = await apiFetch(`/api/pm-response`, {
            method: "POST",
            body: JSON.stringify(payload),
          });
          if (response.ok) {
            await cacheManager.dequeue(queueId);
          }
        } catch {
          // Transient — leave in queue for SyncEngine to retry.
        }
      }),
    );
  },

  /**
   * Start a PM from the pre-execution modal: records status In-progress, the
   * captured before_image, and an explicit device-side start_datetime.
   *
   * start_datetime is sent from the device (not left for the backend to
   * auto-stamp) so an offline start preserves the real tap time — the backend
   * only auto-sets start_datetime when it isn't provided
   * (pmInstancesController.update). before_image is captured here precisely so
   * the execution screen never has to mutate it (which previously raced with
   * the post-status-transition instance re-fetch and wiped the image).
   */
  async startExecution(
    instanceServerId: string,
    options: {
      beforeImage: string;
      startDatetime: string;
      assignedToName?: string;
    },
  ): Promise<void> {
    const beforeImageValue = await resolveInstanceImage(
      options.beforeImage,
      "pm-completion",
      instanceServerId,
      "before_image",
    );

    const now = Date.now();
    // Assignment is stamped here — at the moment the PM is started — and
    // never re-touched when the same PM is reopened from the In-progress
    // tab, so it always reflects who actually started the work.
    const assignment = options.assignedToName
      ? { assigned_to_name: options.assignedToName }
      : {};
    // Local pm_instances has no start_datetime column; it lives only in the
    // sync payload (backend pm_instances does have it).
    const localUpdate = {
      status: "In-progress",
      ...(beforeImageValue ? { before_image: beforeImageValue } : {}),
      updated_at: now,
      ...assignment,
    };
    await db
      .update(pmInstances)
      .set(localUpdate)
      .where(eq(pmInstances.id, instanceServerId));

    const unsent = await this.prunePendingInstanceUpdates(instanceServerId);
    const syncPayload = withoutLocalImages({
      ...unsent,
      id: instanceServerId,
      status: "In-progress",
      before_image: beforeImageValue,
      start_datetime: options.startDatetime,
      updated_at: now,
      ...assignment,
    });

    const queueItemId = uuidv4();
    await db.insert(offlineQueue).values({
      id: queueItemId,
      entity_type: "pm_instance_update",
      operation: "update",
      payload: JSON.stringify(syncPayload),
      created_at: now,
      retry_count: 0,
      last_error: null,
      status: "pending",
    });

    // Not awaited: the start is already saved locally and queued, so the
    // operator goes straight into the checklist instead of sitting on a
    // spinner for up to the request timeout on a weak signal.
    void (async () => {
      const netState = await NetInfo.fetch();
      if (!netState.isConnected) return;
      try {
        const response = await apiFetch(
          `/api/pm-instances/${instanceServerId}`,
          { method: "PUT", body: JSON.stringify(syncPayload) },
        );
        if (response.ok) {
          await cacheManager.dequeue(queueItemId);
        } else {
          logger.warn("PM startExecution PUT non-OK, keeping in queue", {
            module: "PM_SERVICE",
            status: response.status,
            instanceId: instanceServerId,
          });
        }
      } catch (err) {
        logger.warn("Immediate startExecution failed, staying in queue", {
          module: "PM_SERVICE",
          error: err,
        });
      }
      if (isLocalUri(beforeImageValue)) kickQueueFlush();
    })();
  },

  async startInstance(instanceServerId: string): Promise<void> {
    const updateData = { status: "In-progress", updated_at: Date.now() };
    await db.update(pmInstances).set(updateData).where(eq(pmInstances.id, instanceServerId));

    // 1. Lock to sync queue immediately
    const queueItemId = uuidv4();
    await db.insert(offlineQueue).values({
      id: queueItemId,
      entity_type: "pm_instance_update",
      operation: "update",
      payload: JSON.stringify({ id: instanceServerId, ...updateData }),
      created_at: Date.now(),
      retry_count: 0,
      last_error: null,
      status: "pending",
    });

    // 2. Try immediate synchronization
    const netState = await NetInfo.fetch();
    if (netState.isConnected) {
      try {
        const response = await apiFetch(`/api/pm-instances/${instanceServerId}`, {
          method: "PUT",
          body: JSON.stringify(updateData),
        });
        if (response.ok) {
          await cacheManager.dequeue(queueItemId);
          return;
        }
      } catch (err) {
        logger.warn("Immediate startInstance failed, staying in queue", { module: "PM_SERVICE", error: err });
      }
    }
  },

  async getStats(siteCode: string, fromDate?: string | Date, toDate?: string | Date): Promise<any> {
    try {
      let endpoint = `/api/pm-instances/site/${siteCode}/stats`;
      const params = new URLSearchParams();
      const formatDate = (d: any) => {
        if (!d) return undefined;
        if (typeof d === "string") return d;
        if (typeof d === "number") return new Date(d).toISOString();
        if (d instanceof Date) return d.toISOString();
        return undefined;
      };

      if (fromDate) {
        const formatted = formatDate(fromDate);
        if (formatted) params.append("from_date", formatted);
      }
      if (toDate) {
        const formatted = formatDate(toDate);
        if (formatted) params.append("to_date", formatted);
      }
      if (params.toString()) endpoint += `?${params.toString()}`;

      const response = await apiFetch(endpoint);
      const data = await response.json();
      return data.success ? data.data : null;
    } catch (error) {
      logger.error("Failed to fetch PM stats", { module: "PM_SERVICE", siteCode, error });
      return null;
    }
  },

  /**
   * Updates the assigned_to_name locally and sends to backend.
   */
  async updateAssignment(instanceId: string, userName: string): Promise<void> {
    try {
      const updateData = { assigned_to_name: userName, updated_at: Date.now() };
      
      // Update local DB
      await db.update(pmInstances).set(updateData).where(eq(pmInstances.id, instanceId));

      // Enqueue sync (durable), capturing the id so we can drop it on success.
      const queueId = await cacheManager.enqueue({
        entity_type: "pm_instance_update",
        operation: "update",
        payload: { id: instanceId, ...updateData },
      });

      // Try immediate sync if online; drop the queued copy once the PUT
      // confirms. Previously this never dequeued on success, so SyncEngine
      // re-PUT the same assignment on every sync tick until it dead-lettered.
      const netState = await NetInfo.fetch();
      if (netState.isConnected) {
        apiFetch(`/api/pm-instances/${instanceId}`, {
          method: "PUT",
          body: JSON.stringify(updateData),
        })
          .then(async (response: any) => {
            if (response?.ok && queueId) {
              await cacheManager.dequeue(queueId).catch(() => {});
            }
          })
          .catch(() => {});
      }
    } catch (error) {
      logger.error("Failed to update PM assignment", { module: "PM_SERVICE", instanceId, error });
    }
  }
};

export default PMService;
