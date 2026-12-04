/**
 * Resume from No Access: where a ticket goes back to.
 *
 * Moving into No Access remembers the status the ticket came from, and the
 * server sends it back as `resume_status` ("Open" or "Inprogress") while the
 * ticket is in No Access. Keep `deriveResumeStatus` in step with the backend's
 * `deriveResumeStatus` (services/tickets/src/repositories/complaintsRepository.ts).
 */
import { TICKET_STATUS } from "@/constants/statuses";

export type ResumeStatus = "Open" | "Inprogress";

/**
 * The status to resume to. A recorded origin of Open or Inprogress wins.
 * Anything else (no record, or a legacy Hold or Waiting origin that can never
 * be moved back into) is Inprogress when the ticket was ever responded to,
 * else Open.
 */
export function deriveResumeStatus(
  fromStatus: string | null | undefined,
  respondedAt: unknown,
): ResumeStatus {
  if (fromStatus === TICKET_STATUS.OPEN || fromStatus === TICKET_STATUS.IN_PROGRESS) {
    return fromStatus;
  }
  return respondedAt ? TICKET_STATUS.IN_PROGRESS : TICKET_STATUS.OPEN;
}

/** The status Resume sends this No Access ticket to. */
export function resumeTargetFor(ticket: {
  resume_status?: string | null;
  responded_at?: string | null;
}): ResumeStatus {
  return deriveResumeStatus(ticket.resume_status, ticket.responded_at);
}

/**
 * `resume_status` to store locally when a ticket's status changes: the origin
 * when it enters No Access, null once it leaves, and `undefined` ("leave the
 * stored value alone") for a change that stays in No Access.
 */
export function resumeStatusAfterChange(
  previousStatus: string | null | undefined,
  nextStatus: string,
  respondedAt?: unknown,
): ResumeStatus | null | undefined {
  if (nextStatus !== TICKET_STATUS.NO_ACCESS) return null;
  if (previousStatus === TICKET_STATUS.NO_ACCESS) return undefined;
  return deriveResumeStatus(previousStatus, respondedAt);
}

/** `resume_status` for the in-memory ticket after a status change (keeps the current one when it stays in No Access). */
export function resumeStatusOnTicket(
  ticket: { status: string; resume_status?: string | null; responded_at?: string | null },
  nextStatus: string,
): string | null {
  const next = resumeStatusAfterChange(ticket.status, nextStatus, ticket.responded_at);
  return next === undefined ? (ticket.resume_status ?? null) : next;
}

/**
 * Resume back to Open is not a reopen, so it sends no status message to the
 * site's WhatsApp group (the Open template reads as a reopened ticket).
 */
export function isResumeToOpen(previousStatus: string, nextStatus: string): boolean {
  return previousStatus === TICKET_STATUS.NO_ACCESS && nextStatus === TICKET_STATUS.OPEN;
}

/** The line under the Resume action. Names the target in plain words ("Open", not the "Reopen" status label). */
export function resumeHint(target: ResumeStatus): string {
  return target === TICKET_STATUS.IN_PROGRESS
    ? "Back to In progress. The SLA timer restarts."
    : "Back to Open. The SLA timer restarts.";
}
