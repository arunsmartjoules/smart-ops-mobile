import NetInfo from "@react-native-community/netinfo";
import logger from "../utils/logger";
import { authEvents } from "../utils/authEvents";
import {
  areas,
  categories as categoriesTable,
  db,
  tickets,
  ticketUpdates,
} from "../database";
import { apiFetch as centralApiFetch } from "../utils/apiHelper";
import { and, asc, eq } from "drizzle-orm";
import { StorageService } from "./StorageService";
import { AttachmentQueueService } from "./AttachmentQueueService";
import cacheManager from "./CacheManager";
import { slaDueFromMs, slaDueToMs } from "@/utils/ticketSla";
import { resumeStatusAfterChange } from "@/utils/ticketResume";

import { API_BASE_URL } from "../constants/api";

const BACKEND_URL = API_BASE_URL;

/**
 * What the screen knows about a ticket that the local `tickets` table doesn't
 * hold. Used only for the local write, never sent to the server. `respondedAt`
 * decides where Resume goes for a ticket entering No Access from a status
 * other than Open/In progress (legacy Waiting or Hold), the same way the server
 * decides it (see deriveResumeStatus).
 */
export interface TicketLocalContext {
  respondedAt?: string | null;
}

const parseCreatedAtMs = (value: unknown) => {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
};

const toBoundaryMs = (value: string | undefined, endOfDay = false) => {
  if (!value) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(
      year,
      month - 1,
      day,
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 999 : 0,
    ).getTime();
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

// Helper for API requests with auth and retry logic
const apiFetch = async (endpoint: string, options: RequestInit = {}) => {
  try {
    const result = await centralApiFetch(`${BACKEND_URL}${endpoint}`, options);

    const data = await result.json();

    if (!result.ok) {
      if (result.status >= 500) {
        logger.error(`API Error (${result.status}) on ${endpoint}`, {
          module: "TICKETS_SERVICE",
          error: data.error,
          status: result.status,
          endpoint,
        });
      } else {
        logger.warn(`API Warning (${result.status}) on ${endpoint}`, {
          module: "TICKETS_SERVICE",
          error: data.error,
          status: result.status,
          endpoint,
        });
      }

      if (result.status === 401) {
        // Preserve server error (Invalid token, Token expired, etc.); optional fallback
        if (data.error === undefined || data.error === null || data.error === "") {
          data.error = "Unauthorized";
        }
        if (__DEV__) {
          logger.debug("Tickets API 401", {
            module: "TICKETS_SERVICE",
            endpoint,
            error: data.error,
          });
        }
        // Silent sign-out on any 401 from API
        authEvents.emitUnauthorized();
      }
    }

    return data;
  } catch (error: any) {
    logger.warn(`Network Error on ${endpoint}`, {
      module: "TICKETS_SERVICE",
      error: error.message,
      endpoint,
    });

    return {
      success: false,
      error: "Network unavailable. Using offline data.",
      isNetworkError: true,
    };
  }
};

// Types
export interface Ticket {
  id: string;
  ticket_no: string;
  title: string;
  description?: string;
  status: string;
  site_code: string;
  site_name?: string;
  created_at: string;
  due_date?: string;
  location: string;
  area_asset?: string;
  category: string;
  breakdown_type?: string | null;
  internal_remarks?: string;
  customer_inputs?: string;
  assigned_to?: string;
  created_user?: string;
  priority?: string;
  responded_at?: string;
  resolved_at?: string;
  contact_number?: string;
  before_temp?: number | null;
  after_temp?: number | null;
  /** SLA verdict from the server: "Met" | "Breached" | null — see utils/ticketSla. */
  sla?: string | null;
  /** Next SLA deadline (ISO) while a clock is still running. */
  sla_due_at?: string | null;
  /** While in No Access: the status Resume goes back to ("Open" | "Inprogress"). Null otherwise. */
  resume_status?: string | null;
}

interface AssetsPagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

interface GetAssetsOptions {
  page?: number;
  limit?: number;
  search?: string;
}

export interface GetComplaintStatsOptions {
  fromDate?: string;
  toDate?: string;
  search?: string;
  priority?: string;
}

export const TicketsService = {
  /**
   * Get tickets for a site with filters
   */
  async getTickets(siteCode: string, options: any = {}) {
    const {
      status,
      fromDate,
      toDate,
      search,
      priority,
      ticket_no,
      id: complaintId,
      page = 1,
      limit = 50,
      refresh = false,
    } = options;

    const ticketNoTrim = String(ticket_no ?? "").trim();
    const complaintIdTrim = String(complaintId ?? "").trim();
    const specificTicket = Boolean(ticketNoTrim) || Boolean(complaintIdTrim);

    const netState = await NetInfo.fetch();
    // Treat both "no signal" and "captive portal / no internet" as offline so
    // we don't sit on a skeleton while a doomed fetch crawls toward timeout.
    const isOffline =
      netState.isConnected === false ||
      netState.isInternetReachable === false;

    // 1. Return local data ONLY if not refreshing and on page 1
    if (page === 1 && !refresh) {
      try {
        const whereFilter: Record<string, any> = {};
        if (siteCode !== "all") whereFilter.site_code = siteCode;
        if (status && !specificTicket) whereFilter.status = status;
        if (priority && priority !== "All") whereFilter.priority = priority;

        const allCached = await cacheManager.read<typeof tickets.$inferSelect>(
          "tickets",
          { where: Object.keys(whereFilter).length > 0 ? whereFilter : undefined },
        );

        const normalizedSearch = search?.trim().toLowerCase() || "";
        const fromDateMs = toBoundaryMs(fromDate, false);
        const toDateMs = toBoundaryMs(toDate, true);
        const localTickets = allCached.filter((t) => {
          if (complaintIdTrim) {
            if (String(t.id || "") !== complaintIdTrim) return false;
          } else if (ticketNoTrim) {
            const matchNo = String(t.ticket_number || "") === ticketNoTrim;
            const matchId = String(t.id || "") === ticketNoTrim;
            if (!matchNo && !matchId) return false;
          }

          if (fromDateMs != null || toDateMs != null) {
            const createdAtMs = parseCreatedAtMs(t.created_at);
            if (createdAtMs == null) return false;
            if (fromDateMs != null && createdAtMs < fromDateMs) return false;
            if (toDateMs != null && createdAtMs > toDateMs) return false;
          }

          if (!normalizedSearch) {
            return true;
          }

          const haystack = [
            t.ticket_number,
            t.title,
            t.description,
            t.category,
            t.area,
            t.status,
            t.priority,
            t.assigned_to,
            t.created_by,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();

          return haystack.includes(normalizedSearch);
        });

        if (localTickets.length > 0) {
          // Priority Precedence for local sorting
          const priorityOrder: Record<string, number> = {
            "Very High": 1,
            High: 2,
            Medium: 3,
          };

          const sortedTickets = localTickets
            .map((t) => ({
              id: t.id,
              ticket_no: t.ticket_number,
              title: t.title,
              description: t.description,
              status: t.status,
              priority: t.priority,
              category: t.category,
              breakdown_type: t.breakdown_type,
              location: t.area,
              assigned_to: t.assigned_to,
              created_user: t.created_by,
              site_code: t.site_code,
              created_at: new Date(t.created_at).toISOString(),
              before_temp: t.before_temp,
              after_temp: t.after_temp,
              sla: t.sla ?? null,
              sla_due_at: slaDueFromMs(t.sla_due_at) ?? null,
              resume_status: t.resume_status ?? null,
            }))
            .sort((a, b) => {
              const pA = priorityOrder[a.priority || ""] || 4;
              const pB = priorityOrder[b.priority || ""] || 4;
              if (pA !== pB) return pA - pB;
              return (
                new Date(b.created_at).getTime() -
                new Date(a.created_at).getTime()
              );
            });

          return {
            success: true,
            data: sortedTickets,
            isFromCache: true,
          };
        }
      } catch (err) {
        logger.error("Error fetching local tickets", { error: err });
      }
    }

    // 2. Fallback to API if no local data or requested specific page.
    //    Skip the network round-trip when we already know we're offline —
    //    otherwise callers wait the full fetchWithTimeout window for nothing.
    if (isOffline) {
      return {
        success: true,
        data: [],
        isFromCache: true,
        isNetworkError: true,
      };
    }

    const params = new URLSearchParams();
    if (status && !specificTicket) {
      params.append("status", status);
    }
    if (priority) params.append("priority", priority);
    if (fromDate) params.append("fromDate", fromDate);
    if (toDate) params.append("toDate", toDate);
    if (search) params.append("search", search);
    if (ticketNoTrim) params.append("ticket_no", ticketNoTrim);
    if (complaintIdTrim) params.append("id", complaintIdTrim);
    params.append("page", page.toString());
    params.append("limit", limit.toString());

    const result = await apiFetch(
      `/api/complaints/site/${siteCode}?${params.toString()}`,
    );

    // Cache API response to local DB for offline use
    if (result?.success && result.data?.length > 0) {
      try {
        const records = result.data.map((t: any) => ({
          id: t.id,
          site_code: t.site_code || siteCode,
          ticket_number: t.ticket_no || t.ticket_number || "",
          title: t.title || "",
          description: t.internal_remarks || t.description || "",
          status: t.status || "",
          priority: t.priority || "",
          category: t.category || "",
          breakdown_type: t.breakdown_type ?? null,
          area: t.area_asset || t.location || "",
          assigned_to: t.assigned_to || "",
          created_by: t.created_user || "",
          before_temp: t.before_temp ?? null,
          after_temp: t.after_temp ?? null,
          sla: t.sla ?? null,
          sla_due_at: slaDueToMs(t.sla_due_at),
          resume_status: t.resume_status ?? null,
          created_at: t.created_at ? new Date(t.created_at).getTime() : Date.now(),
          updated_at: Date.now(),
        }));
        await cacheManager.write("tickets", records);
      } catch (cacheErr) {
        logger.warn("Failed to cache tickets", { error: cacheErr });
      }
    }

    return result;
  },

  /**
   * Raise a new ticket. Online-only: the ticket number is generated
   * server-side and complaints carry no idempotency key, so an offline replay
   * could double-create. `sendWhatsApp: false` suppresses the site-group
   * "ticket created" announcement for this ticket only.
   */
  async createTicket(input: {
    site_code: string;
    title: string;
    category: string;
    area_asset?: string;
    priority: string;
    sendWhatsApp: boolean;
  }) {
    return await apiFetch(`/api/complaints`, {
      method: "POST",
      body: JSON.stringify({
        site_code: input.site_code,
        title: input.title,
        category: input.category,
        ...(input.area_asset ? { area_asset: input.area_asset } : {}),
        priority: input.priority,
        status: "Open",
        ...(input.sendWhatsApp ? {} : { ignore_notification: true }),
      }),
    });
  },

  /**
   * Get ticket by ID
   */
  async getTicketById(id: string) {
    return await apiFetch(`/api/complaints/${id}`);
  },

  /**
   * Update ticket status and remarks
   * Updates both the offline queue AND the local ticket via Drizzle/SQLite
   */
  async updateStatus(
    id: string,
    status: string,
    remarks?: string,
    local: TicketLocalContext = {},
  ) {
    try {
      let serverId = id;

      // 1. Update the local ticket in Drizzle/SQLite immediately for offline persistence
      // Try to find ticket by id
      let localRows = await db
        .select()
        .from(tickets)
        .where(eq(tickets.id, id));

      if (localRows.length > 0) {
        const localTicket = localRows[0];
        serverId = localTicket.id;

        const updateFields: Record<string, any> = { status };
        if (remarks !== undefined) updateFields.description = remarks;
        const resume = resumeStatusAfterChange(localTicket.status, status, local.respondedAt);
        if (resume !== undefined) updateFields.resume_status = resume;

        await db
          .update(tickets)
          .set(updateFields)
          .where(eq(tickets.id, localTicket.id));

        logger.info("Updated local ticket status via Drizzle", {
          module: "TICKETS_SERVICE",
          ticketId: localTicket.id,
          status,
        });
      } else {
        logger.warn("Ticket not found in local database for status update", {
          module: "TICKETS_SERVICE",
          ticketId: id,
        });
      }

      // 2. Create offline update record for sync (durably, before the network attempt)
      const queueId = await cacheManager.enqueue({
        entity_type: "ticket_update",
        operation: "update",
        payload: {
          ticket_id: localRows.length > 0 ? localRows[0].id : id,
          update_type: "status",
          status,
          internal_remarks: remarks,
        },
      });

      // 3. Attempt API update if online (use server ID)
      const result = await apiFetch(`/api/complaints/status?id=${serverId}`, {
        method: "PATCH",
        body: JSON.stringify({ status, remarks }),
      });

      // 4. When the live PATCH confirms, the queued copy is redundant — drop it.
      // Same fix as updateTicket: leaving it made SyncEngine replay the status
      // change (a phantom second write) and made the tickets screen's realtime
      // handler suppress the incoming status while a pending queue item for this
      // ticket lingered — so a just-resolved ticket kept showing its old status.
      // On any failure we keep the item for offline replay.
      if (result?.success === true && queueId) {
        await cacheManager.dequeue(queueId).catch(() => {});
      }

      return result;
    } catch (err: any) {
      return { success: false, error: "Couldn't save the update. Please try again." };
    }
  },

  /**
   * Update ticket details (Area/Asset, Category, Status)
   * Updates both the offline queue AND the local ticket via Drizzle/SQLite
   */
  async updateTicket(id: string, data: any, local: TicketLocalContext = {}) {
    try {
      let serverId = id;

      // 1. Update the local ticket in Drizzle/SQLite immediately for offline persistence
      let localRows = await db
        .select()
        .from(tickets)
        .where(eq(tickets.id, id));

      if (localRows.length > 0) {
        const localTicket = localRows[0];
        serverId = localTicket.id;

        const updateFields: Record<string, any> = {};
        if (data.status !== undefined) {
          updateFields.status = data.status;
          // Entering No Access remembers where Resume goes back to; leaving clears it.
          const resume = resumeStatusAfterChange(
            localTicket.status,
            data.status,
            data.responded_at ?? local.respondedAt,
          );
          if (resume !== undefined) updateFields.resume_status = resume;
        }
        if (data.internal_remarks !== undefined) updateFields.description = data.internal_remarks;
        if (data.area_asset !== undefined) updateFields.area = data.area_asset;
        if (data.category !== undefined) updateFields.category = data.category;
        if (data.breakdown_type !== undefined) updateFields.breakdown_type = data.breakdown_type;
        if (data.priority !== undefined) updateFields.priority = data.priority;
        if (data.assigned_to !== undefined) updateFields.assigned_to = data.assigned_to;
        if (data.before_temp !== undefined) updateFields.before_temp = data.before_temp;
        if (data.after_temp !== undefined) updateFields.after_temp = data.after_temp;

        if (Object.keys(updateFields).length > 0) {
          await db
            .update(tickets)
            .set(updateFields)
            .where(eq(tickets.id, localTicket.id));
        }

        logger.info("Updated local ticket via Drizzle", {
          module: "TICKETS_SERVICE",
          ticketId: localTicket.id,
          updates: Object.keys(data),
        });
      } else {
        logger.warn("Ticket not found in local database for offline update", {
          module: "TICKETS_SERVICE",
          ticketId: id,
        });
      }

      // Optimistic-concurrency baseline: the server `updated_at` this edit was
      // made against. The backend drops workflow fields (status/responded_at/
      // resolved_at) if the row has changed since, so a stale local copy or a
      // delayed offline replay can't revert a status set more recently on the
      // web. Carried in both the queued payload (for replay) and the live PUT.
      const baseUpdatedAt =
        localRows.length > 0 && localRows[0].updated_at
          ? new Date(localRows[0].updated_at).toISOString()
          : undefined;
      const outgoing = baseUpdatedAt
        ? { ...data, base_updated_at: baseUpdatedAt }
        : { ...data };

      // 2. Queue offline update for sync (durably, before the network attempt)
      const queueId = await cacheManager.enqueue({
        entity_type: "ticket_update",
        operation: "update",
        payload: {
          ticket_id: localRows.length > 0 ? localRows[0].id : id,
          ...outgoing,
        },
      });

      // 3. Attempt API update if online (use server ID)
      const result = await apiFetch(`/api/complaints?id=${serverId}`, {
        method: "PUT",
        body: JSON.stringify(outgoing),
      });

      // 4. When the live PUT confirms, the queued copy is redundant — drop it.
      // Leaving it caused two regressions: the SyncEngine replayed the same
      // update later (a phantom second write on the server), and the tickets
      // screen's realtime handler suppressed incoming status changes for this
      // ticket while a queue item for it stayed "pending" — so a freshly
      // resolved ticket kept showing its old status. On any failure we keep the
      // item for offline replay.
      if (result?.success === true && queueId) {
        await cacheManager.dequeue(queueId).catch(() => {});
      }
      // Adopt the server's new updated_at as this ticket's baseline. Without it
      // the next status change (e.g. No Access → In progress a minute later)
      // carries a baseline older than our own write, and the backend's
      // stale-update guard can drop it.
      if (result?.success === true && localRows.length > 0) {
        const serverUpdatedMs = Date.parse(String(result.data?.updated_at ?? ""));
        if (Number.isFinite(serverUpdatedMs)) {
          await db
            .update(tickets)
            .set({ updated_at: serverUpdatedMs })
            .where(eq(tickets.id, localRows[0].id))
            .catch(() => {});
        }
      }
      return result;
    } catch (err) {
      return { success: false, error: "Couldn't save the update. Please try again." };
    }
  },

  /**
   * Get assets for a site
   */
  async getAssets(siteCode: string, options: GetAssetsOptions = {}) {
    const { page = 1, limit = 50, search } = options;
    const params = new URLSearchParams();
    params.append("page", page.toString());
    params.append("limit", limit.toString());
    if (search?.trim()) params.append("search", search.trim());

    const result = await apiFetch(`/api/assets/site/${siteCode}?${params.toString()}`);
    if (result.success) {
      return result;
    }
    if (result.isNetworkError) {
      // Fallback to local SQLite-synced areas table
      const cached = await db.select().from(areas).where(eq(areas.site_code, siteCode)).catch(() => []);
      if (cached.length > 0) {
        const normalizedSearch = search?.trim().toLowerCase() || "";
        const filtered = cached.filter((asset: any) => {
          if (!normalizedSearch) return true;
          return [
            asset.asset_name,
            asset.asset_id,
            asset.location,
            asset.asset_type,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase()
            .includes(normalizedSearch);
        });

        const start = (page - 1) * limit;
        const pageData = filtered.slice(start, start + limit);
        const pagination: AssetsPagination = {
          page,
          limit,
          total: filtered.length,
          totalPages: Math.max(1, Math.ceil(filtered.length / limit)),
        };

        return {
          success: true,
          data: pageData,
          pagination,
          isFromCache: true,
        };
      }
    }
    return result;
  },

  /**
   * Get complaint statistics for a site
   * Pass the same date/search/priority filters as the list (omit status — stats are per-status).
   */
  async getStats(siteCode: string, options: GetComplaintStatsOptions = {}) {
    const { fromDate, toDate, search, priority } = options;
    const params = new URLSearchParams();
    if (priority) params.append("priority", priority);
    if (fromDate) params.append("fromDate", fromDate);
    if (toDate) params.append("toDate", toDate);
    if (search?.trim()) params.append("search", search.trim());

    const qs = params.toString();
    const path = `/api/complaints/site/${siteCode}/stats${qs ? `?${qs}` : ""}`;
    const result = await apiFetch(path);
    if (result.success) {
      return result;
    }
    // Stats are not stored locally; return the error result as-is when offline
    return result;
  },

  /**
   * Get complaint categories
   */
  async getComplaintCategories() {
    const result = await apiFetch(`/api/complaint-categories`);
    if (result.success) {
      return result;
    }
    if (result.isNetworkError) {
      // Fallback to local SQLite-synced categories table
      const cached = await db.select().from(categoriesTable).catch(() => []);
      if (cached.length > 0) {
        return { success: true, data: cached, isFromCache: true };
      }
    }
    return result;
  },

  /**
   * Get ticket line items (images/videos/texts).
   *
   * Offline-first: on a successful fetch the timeline is cached into the local
   * `ticket_updates` table (update_type "line_item"); when the network is
   * unavailable the cached timeline is served instead of a blank list, so the
   * ticket detail's conversation/photos still render in the field. The cache is
   * refreshed wholesale on each success so server-side deletions don't linger.
   */
  async getLineItems(id: string) {
    const result = await apiFetch(`/api/complaints/${id}/line-items`);

    if (result?.success && Array.isArray(result.data)) {
      try {
        await db
          .delete(ticketUpdates)
          .where(
            and(
              eq(ticketUpdates.ticket_id, id),
              eq(ticketUpdates.update_type, "line_item"),
            ),
          );
        const now = Date.now();
        for (let i = 0; i < result.data.length; i++) {
          const item = result.data[i];
          const createdMs = item?.created_at
            ? new Date(item.created_at).getTime()
            : now;
          await db.insert(ticketUpdates).values({
            id: `li-${id}-${item?.id ?? i}`,
            ticket_id: id,
            update_type: "line_item",
            update_data: JSON.stringify(item),
            created_at: Number.isNaN(createdMs) ? now : createdMs,
          });
        }
      } catch (cacheErr) {
        logger.warn("Failed to cache ticket line items", { error: cacheErr });
      }
      return result;
    }

    // Offline / network error — serve the cached timeline.
    if (result?.isNetworkError) {
      try {
        const rows = await db
          .select()
          .from(ticketUpdates)
          .where(
            and(
              eq(ticketUpdates.ticket_id, id),
              eq(ticketUpdates.update_type, "line_item"),
            ),
          )
          .orderBy(asc(ticketUpdates.created_at));
        if (rows.length > 0) {
          const data = rows.map((r) => JSON.parse(r.update_data));
          return { success: true, data, isFromCache: true, isNetworkError: true };
        }
      } catch (readErr) {
        logger.warn("Failed to read cached ticket line items", { error: readErr });
      }
    }

    return result;
  },

  /**
   * Add a line item to a ticket
   */
  async addLineItem(
    id: string,
    data: {
      message_text?: string;
      image_url?: string;
      video_url?: string;
      message_id?: string;
    },
  ) {
    try {
      const result = await apiFetch(`/api/complaints/${id}/line-items`, {
        method: "POST",
        body: JSON.stringify(data),
      });

      // Success: do not enqueue, otherwise SyncEngine will replay and duplicate.
      if (result?.success) {
        return result;
      }

      // Queue only for transient/offline failures.
      if (result?.isNetworkError) {
        await cacheManager.enqueue({
          entity_type: "ticket_line_item",
          operation: "create",
          payload: { ticket_id: id, ...data },
        });
        return { success: false, error: "Offline: Line item queued for sync.", queued: true };
      }

      // For non-network API failures (validation/auth/etc), do not queue.
      return result;
    } catch {
      await cacheManager.enqueue({
        entity_type: "ticket_line_item",
        operation: "create",
        payload: { ticket_id: id, ...data },
      });
      return { success: false, error: "Offline: Line item queued for sync.", queued: true };
    }
  },

  /**
   * Upload image to Supabase storage, or queue for deferred upload.
   * Returns { success, url } with either the remote URL or a local persistent URI.
   */
  async uploadImage(uri: string, relatedTicketId?: string) {
    try {
      const fileName = `tickets/${Date.now()}_${Math.random().toString(36).substring(7)}.jpg`;

      // Try immediate upload first
      const publicUrl = await StorageService.uploadFile(
        "jouleops-attachments",
        fileName,
        uri,
      );

      if (publicUrl) {
        return { success: true, url: publicUrl };
      }

      // Upload failed (likely offline) — queue for deferred upload
      const persistentUri = await AttachmentQueueService.queueAttachment({
        localUri: uri,
        bucketName: "jouleops-attachments",
        remotePath: fileName,
        relatedEntityType: "ticket_line_item",
        relatedEntityId: relatedTicketId || "unknown",
        relatedField: "image_url",
      });

      return { success: true, url: persistentUri, queued: true };
    } catch (error: any) {
      // Even if exception, try to queue
      try {
        const fileName = `tickets/${Date.now()}_${Math.random().toString(36).substring(7)}.jpg`;
        const persistentUri = await AttachmentQueueService.queueAttachment({
          localUri: uri,
          bucketName: "jouleops-attachments",
          remotePath: fileName,
          relatedEntityType: "ticket_line_item",
          relatedEntityId: relatedTicketId || "unknown",
          relatedField: "image_url",
        });
        return { success: true, url: persistentUri, queued: true };
      } catch {
        logger.error("Upload image exception", { error: error.message });
        return { success: false, error: error.message };
      }
    }
  },
};

export default TicketsService;
