import {
  deriveResumeStatus,
  isResumeToOpen,
  resumeHint,
  resumeStatusAfterChange,
  resumeStatusOnTicket,
  resumeTargetFor,
} from "@/utils/ticketResume";

describe("deriveResumeStatus", () => {
  it("puts an Open ticket back to Open", () => {
    expect(deriveResumeStatus("Open", null)).toBe("Open");
  });

  it("puts an Inprogress ticket back to Inprogress", () => {
    expect(deriveResumeStatus("Inprogress", null)).toBe("Inprogress");
  });

  it("trusts the recorded origin over responded_at", () => {
    expect(deriveResumeStatus("Open", "2026-12-02T10:00:00Z")).toBe("Open");
  });

  it("falls back to Inprogress when there is no origin and the ticket was responded to", () => {
    expect(deriveResumeStatus(null, "2026-12-02T10:00:00Z")).toBe("Inprogress");
  });

  it("falls back to Open when there is no origin and the ticket was never responded to", () => {
    expect(deriveResumeStatus(undefined, undefined)).toBe("Open");
  });

  it("never resumes to a retired Hold origin", () => {
    expect(deriveResumeStatus("Hold", null)).toBe("Open");
  });
});

describe("resumeTargetFor", () => {
  it("uses the ticket's resume_status", () => {
    expect(resumeTargetFor({ resume_status: "Open", responded_at: "2026-12-02T10:00:00Z" })).toBe("Open");
  });

  it("falls back to Inprogress for a cached ticket from before this release that had a response", () => {
    expect(resumeTargetFor({ responded_at: "2026-12-02T10:00:00Z" })).toBe("Inprogress");
  });

  it("falls back to Open for a cached ticket with no resume_status and no response", () => {
    expect(resumeTargetFor({ resume_status: null })).toBe("Open");
  });
});

describe("resumeStatusAfterChange", () => {
  it("records Open when an Open ticket moves into No Access", () => {
    expect(resumeStatusAfterChange("Open", "No Access")).toBe("Open");
  });

  it("records Inprogress when an Inprogress ticket moves into No Access", () => {
    expect(resumeStatusAfterChange("Inprogress", "No Access")).toBe("Inprogress");
  });

  it("clears it when the ticket leaves No Access", () => {
    expect(resumeStatusAfterChange("No Access", "Open")).toBeNull();
  });

  it("leaves the stored value alone when the ticket stays in No Access", () => {
    expect(resumeStatusAfterChange("No Access", "No Access")).toBeUndefined();
  });

  it("is null for an ordinary status change", () => {
    expect(resumeStatusAfterChange("Open", "Inprogress")).toBeNull();
  });
});

describe("resumeStatusOnTicket", () => {
  it("sets the origin on the in memory ticket when it enters No Access", () => {
    expect(resumeStatusOnTicket({ status: "Inprogress", resume_status: null }, "No Access")).toBe("Inprogress");
  });

  it("keeps the current value while the ticket stays in No Access", () => {
    expect(resumeStatusOnTicket({ status: "No Access", resume_status: "Open" }, "No Access")).toBe("Open");
  });
});

describe("isResumeToOpen", () => {
  it("is true for No Access to Open", () => {
    expect(isResumeToOpen("No Access", "Open")).toBe(true);
  });

  it("is false for a real reopen from Resolved", () => {
    expect(isResumeToOpen("Resolved", "Open")).toBe(false);
  });

  it("is false for No Access to Inprogress", () => {
    expect(isResumeToOpen("No Access", "Inprogress")).toBe(false);
  });
});

describe("resumeHint", () => {
  it("names Open in plain words rather than the Reopen status label", () => {
    expect(resumeHint("Open")).toContain("Back to Open");
  });

  it("names In progress for a started ticket", () => {
    expect(resumeHint("Inprogress")).toContain("Back to In progress");
  });
});
