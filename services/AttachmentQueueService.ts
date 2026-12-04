/**
 * AttachmentQueueService — Unified offline attachment handling.
 *
 * Provides a single flow for all modules (site logs, chiller readings, PM, tickets):
 *  1. Copy captured image to persistent local storage
 *  2. Store metadata in the attachment_queue SQLite table
 *  3. Enqueue an offline_queue item for SyncEngine to process
 *  4. When online, upload to Supabase Storage and update the related record
 */

import { desc, eq, or, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import * as FileSystem from "expo-file-system/legacy";

import { db, attachmentQueue, siteLogs, chillerReadings, pmResponses, pmInstances } from "@/database";
import { StorageService } from "./StorageService";
import cacheManager from "./CacheManager";
import logger from "@/utils/logger";

// ─── Types ────────────────────────────────────────────────────────────────────

export type RelatedEntityType =
  | "site_log"
  | "chiller_reading"
  | "pm_response"
  | "pm_instance"
  | "ticket_line_item";

export interface QueueAttachmentParams {
  localUri: string;
  bucketName: string;       // e.g. "jouleops-attachments"
  remotePath: string;       // e.g. "site-logs/{id}_{timestamp}.jpg"
  relatedEntityType: RelatedEntityType;
  relatedEntityId: string;
  relatedField: string;     // e.g. "attachment", "image_url", "before_image"
}

// Persistent local attachment directory
const ATTACHMENT_DIR = `${FileSystem.documentDirectory}attachments/`;

// ─── Service ──────────────────────────────────────────────────────────────────

export const AttachmentQueueService = {
  /**
   * Ensure the persistent attachments directory exists.
   */
  async _ensureDir(): Promise<void> {
    const info = await FileSystem.getInfoAsync(ATTACHMENT_DIR);
    if (!info.exists) {
      await FileSystem.makeDirectoryAsync(ATTACHMENT_DIR, { intermediates: true });
    }
  },

  /**
   * Copies a file to persistent local storage and queues it for upload.
   *
   * Returns the persistent local URI for immediate use in the record/UI.
   * The SyncEngine will upload the file and replace the local URI with
   * a remote URL when connectivity is available.
   */
  async queueAttachment(params: QueueAttachmentParams): Promise<string> {
    const {
      localUri,
      bucketName,
      remotePath,
      relatedEntityType,
      relatedEntityId,
      relatedField,
    } = params;

    await this._ensureDir();

    // Generate a unique filename to avoid collisions
    const ext = localUri.split(".").pop() || "jpg";
    const persistentFileName = `${uuidv4()}.${ext}`;
    const persistentUri = `${ATTACHMENT_DIR}${persistentFileName}`;

    // Copy the file from temp/cache to persistent document directory
    try {
      await FileSystem.copyAsync({ from: localUri, to: persistentUri });
    } catch (copyError: any) {
      logger.error("AttachmentQueueService: failed to copy file to persistent storage", {
        module: "ATTACHMENT_QUEUE",
        from: localUri,
        to: persistentUri,
        error: copyError.message,
      });
      // Fall back to using the original URI
      return localUri;
    }

    const now = Date.now();
    const queueId = uuidv4();

    // Insert into attachment_queue table
    try {
      await db.insert(attachmentQueue).values({
        id: queueId,
        local_uri: persistentUri,
        // The path the caller passed in. Screens keep that path in state and
        // pass it back on every autosave; matching on it stops the same photo
        // being copied and uploaded again (see findByLocalUri).
        source_uri: localUri,
        bucket_name: bucketName,
        remote_path: remotePath,
        related_entity_type: relatedEntityType,
        related_entity_id: relatedEntityId,
        related_field: relatedField,
        status: "pending",
        retry_count: 0,
        last_error: null,
        uploaded_url: null,
        created_at: now,
        updated_at: now,
      });
    } catch (dbError: any) {
      logger.error("AttachmentQueueService: failed to insert into attachment_queue", {
        module: "ATTACHMENT_QUEUE",
        relatedEntityType,
        relatedEntityId,
        relatedField,
        error: dbError.message,
      });
      // No row → nothing to upload. Don't queue a pointer to it (the flush
      // would drop it as "not found"). The record keeps the saved copy's path,
      // which findByLocalUri doesn't know, so the next save queues it again.
      return persistentUri;
    }

    // Enqueue in the offline_queue for SyncEngine to pick up
    await cacheManager.enqueue({
      entity_type: "attachment_upload",
      operation: "create",
      payload: {
        attachment_queue_id: queueId,
      },
    });

    logger.info("AttachmentQueueService: attachment queued", {
      module: "ATTACHMENT_QUEUE",
      queueId,
      relatedEntityType,
      relatedEntityId,
      relatedField,
      persistentUri,
    });

    return persistentUri;
  },

  /**
   * The queue row that owns a persisted local copy, if any. Lets callers that
   * re-save the same photo (PM autosaves) reuse the existing upload instead of
   * queueing a duplicate, and swap in the public URL once it has landed.
   */
  async findByLocalUri(
    localUri: string,
  ): Promise<{ status: string; uploaded_url: string | null; local_uri: string } | null> {
    try {
      // The saved copy's path, or the path the photo was queued from (screens
      // keep passing the camera's path back until they re-read the record).
      // Newest first: a re-queued photo must win over an old row.
      const [row] = await db
        .select({
          status: attachmentQueue.status,
          uploaded_url: attachmentQueue.uploaded_url,
          local_uri: attachmentQueue.local_uri,
        })
        .from(attachmentQueue)
        .where(
          or(
            eq(attachmentQueue.local_uri, localUri),
            eq(attachmentQueue.source_uri, localUri),
          ),
        )
        .orderBy(desc(attachmentQueue.created_at))
        .limit(1);
      return row ?? null;
    } catch {
      return null;
    }
  },

  /**
   * Process a single attachment upload.
   * Called by SyncEngine when processing the offline_queue.
   *
   * Steps:
   *  1. Read the attachment_queue row
   *  2. Upload via StorageService
   *  3. Update the related record's field with the remote URL
   *  4. Mark the attachment_queue row as completed
   *  5. Optionally clean up the local file
   */
  async processAttachment(queueItemId: string): Promise<void> {
    // Fetch the queue row
    const rows = await db
      .select()
      .from(attachmentQueue)
      .where(eq(attachmentQueue.id, queueItemId));

    if (rows.length === 0) {
      // Error level: warnings stay on the phone in production, and a photo
      // the phone silently drops must reach the server's log.
      logger.error("AttachmentQueueService: queue item not found, skipping", {
        module: "ATTACHMENT_QUEUE",
        queueItemId,
      });
      return;
    }

    const item = rows[0];

    if (item.status === "completed") {
      logger.debug("AttachmentQueueService: already completed, skipping", {
        module: "ATTACHMENT_QUEUE",
        queueItemId,
      });
      return;
    }

    // Dead-letter cap. A failed upload throws a status-less Error, which
    // SyncEngine classifies as transient (statusCode 0) — so it never
    // increments the offline_queue retry_count and would re-attempt this upload
    // on EVERY sync cycle forever (a corrupt/deleted file wedges every flush).
    // attachment_queue.retry_count is bumped below ONLY for permanent failures
    // (unreadable file, upload refused) — never for a weak or absent network,
    // which previously dead-lettered photos taken in a basement after a
    // handful of sync ticks. Past the cap, give up and return normally so the
    // offline_queue item is dequeued instead of looping.
    const ATTACHMENT_MAX_RETRIES = 5;
    const deadLetter = async (reason: string) => {
      await db
        .update(attachmentQueue)
        .set({ status: "dead_letter", last_error: reason, updated_at: Date.now() })
        .where(eq(attachmentQueue.id, queueItemId))
        .catch(() => {});
      // Error level so support sees it on the server: the photo will never
      // reach the web. Which record and field it belonged to, never the file.
      logger.error("AttachmentQueueService: upload dead-lettered", {
        module: "ATTACHMENT_QUEUE",
        queueItemId,
        reason,
        retryCount: item.retry_count,
        relatedEntityType: item.related_entity_type,
        relatedEntityId: item.related_entity_id,
        relatedField: item.related_field,
      });
    };
    if ((item.retry_count ?? 0) > ATTACHMENT_MAX_RETRIES) {
      await deadLetter(item.last_error || "Exceeded retry cap");
      return;
    }

    // Nothing left to upload — no retry can fix a deleted local copy.
    const fileInfo = await FileSystem.getInfoAsync(item.local_uri).catch(
      () => null,
    );
    if (fileInfo && !fileInfo.exists) {
      await deadLetter("Local file missing");
      return;
    }

    // Mark as uploading
    await db
      .update(attachmentQueue)
      .set({ status: "uploading", updated_at: Date.now() })
      .where(eq(attachmentQueue.id, queueItemId));

    // Upload
    const result = await StorageService.uploadFileDetailed(
      item.remote_path,
      item.local_uri,
    );
    const uploadedUrl = result.url;

    if (!uploadedUrl) {
      // Upload failed. Only a permanent failure counts toward the cap; a
      // network failure stays retryable for as long as the device is offline.
      await db
        .update(attachmentQueue)
        .set({
          status: "failed",
          ...(result.permanent
            ? { retry_count: sql`${attachmentQueue.retry_count} + 1` }
            : {}),
          last_error: result.error || "Upload failed",
          updated_at: Date.now(),
        })
        .where(eq(attachmentQueue.id, queueItemId));

      throw new Error(`Attachment upload failed: ${result.error || "unknown"}`);
    }

    // Update the related record's field with the remote URL
    await this._updateRelatedRecord(
      item.related_entity_type,
      item.related_entity_id,
      item.related_field,
      uploadedUrl,
    );

    // The local record now carries the public URL, but the backend still has
    // the stale local file:// URI it received at capture time. Re-push so the
    // backend gets the public URL.
    await this._repushUploadedUrl(
      item.related_entity_type,
      item.related_entity_id,
      item.related_field,
      uploadedUrl,
    );

    // Mark as completed
    await db
      .update(attachmentQueue)
      .set({
        status: "completed",
        uploaded_url: uploadedUrl,
        updated_at: Date.now(),
      })
      .where(eq(attachmentQueue.id, queueItemId));

    // Clean up the local file (best-effort)
    try {
      await FileSystem.deleteAsync(item.local_uri, { idempotent: true });
    } catch {
      // Non-fatal — local file cleanup is optional
    }

    logger.info("AttachmentQueueService: attachment uploaded successfully", {
      module: "ATTACHMENT_QUEUE",
      queueItemId,
      uploadedUrl,
      relatedEntityType: item.related_entity_type,
      relatedEntityId: item.related_entity_id,
    });
  },

  /**
   * Update the related SQLite record's field with the uploaded URL.
   */
  async _updateRelatedRecord(
    entityType: string,
    entityId: string,
    field: string,
    url: string,
  ): Promise<void> {
    try {
      switch (entityType) {
        case "site_log":
          await db
            .update(siteLogs)
            .set({ [field]: url, updated_at: Date.now() })
            .where(eq(siteLogs.id, entityId));
          break;

        case "chiller_reading":
          await db
            .update(chillerReadings)
            .set({ [field]: url, updated_at: Date.now() })
            .where(eq(chillerReadings.id, entityId));
          break;

        case "pm_response":
          await db
            .update(pmResponses)
            .set({ [field]: url, updated_at: Date.now() })
            .where(eq(pmResponses.id, entityId));
          break;

        case "pm_instance":
          await db
            .update(pmInstances)
            .set({ [field]: url, updated_at: Date.now() })
            .where(eq(pmInstances.id, entityId));
          break;

        case "ticket_line_item":
          // Ticket line items are managed as API-only records; 
          // the URL is included in the queued line-item payload,
          // so no local DB update is needed here.
          break;

        default:
          logger.warn("AttachmentQueueService: unknown entity type for record update", {
            module: "ATTACHMENT_QUEUE",
            entityType,
          });
      }
    } catch (error: any) {
      logger.error("AttachmentQueueService: failed to update related record", {
        module: "ATTACHMENT_QUEUE",
        entityType,
        entityId,
        field,
        error: error.message,
      });
    }
  },

  /**
   * Re-push a freshly uploaded attachment URL to the backend.
   *
   * Capture-time sync sends the local file:// URI; the public URL is only
   * known once the Firebase upload finishes here. Without this re-push the
   * backend keeps the dead file:// URI forever and never receives
   * the image/signature.
   *
   * Covers pm_instance (before_image / after_image / client_sign) and
   * pm_response (checklist task photos). Site log and chiller reading photos
   * are not re-pushed here; check their replay paths before relying on them.
   */
  async _repushUploadedUrl(
    entityType: string,
    entityId: string,
    field: string,
    url: string,
  ): Promise<void> {
    try {
      if (entityType === "pm_response") {
        // A checklist task photo. The answer itself was sent without it (a
        // phone path means nothing to the server), so send just the photo.
        // The server upserts on (instance, task) and only writes the fields
        // given, so this can't blank the answer — whichever arrives first.
        const [row] = await db
          .select({
            instance_id: pmResponses.instance_id,
            checklist_item_id: pmResponses.checklist_item_id,
          })
          .from(pmResponses)
          .where(eq(pmResponses.id, entityId))
          .limit(1);
        if (!row) {
          logger.error("AttachmentQueueService: uploaded task photo has no answer to attach to", {
            module: "ATTACHMENT_QUEUE",
            entityId,
          });
          return;
        }
        await cacheManager.enqueue({
          entity_type: "pm_response_upsert",
          operation: "update",
          payload: {
            instance_id: row.instance_id,
            checklist_id: row.checklist_item_id,
            [field]: url,
          },
        });
        return;
      }
      if (entityType === "pm_instance") {
        await cacheManager.enqueue({
          entity_type: "pm_instance_update",
          operation: "update",
          payload: { id: entityId, [field]: url },
        });
        logger.info("AttachmentQueueService: re-pushed uploaded URL to backend", {
          module: "ATTACHMENT_QUEUE",
          entityType,
          entityId,
          field,
        });
      }
    } catch (error: any) {
      logger.error("AttachmentQueueService: failed to re-push uploaded URL", {
        module: "ATTACHMENT_QUEUE",
        entityType,
        entityId,
        field,
        error: error.message,
      });
    }
  },

  /**
   * Get count of pending attachments (for UI display).
   */
  async getPendingCount(): Promise<number> {
    try {
      const result = await db
        .select({ count: sql<number>`count(*)` })
        .from(attachmentQueue)
        .where(eq(attachmentQueue.status, "pending"));
      return result[0]?.count ?? 0;
    } catch {
      return 0;
    }
  },

  /**
   * Get all pending/failed attachments (for sync status UI).
   */
  async getPendingAttachments(): Promise<Array<{
    id: string;
    related_entity_type: string;
    related_entity_id: string;
    status: string;
    retry_count: number;
    last_error: string | null;
    created_at: number;
  }>> {
    try {
      return db
        .select({
          id: attachmentQueue.id,
          related_entity_type: attachmentQueue.related_entity_type,
          related_entity_id: attachmentQueue.related_entity_id,
          status: attachmentQueue.status,
          retry_count: attachmentQueue.retry_count,
          last_error: attachmentQueue.last_error,
          created_at: attachmentQueue.created_at,
        })
        .from(attachmentQueue)
        .where(
          sql`${attachmentQueue.status} IN ('pending', 'failed', 'uploading')`,
        );
    } catch {
      return [];
    }
  },
};

export default AttachmentQueueService;
