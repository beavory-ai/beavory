// Not in type.ts: every value exported there is an event name (the `events` namespace).
export const RESUME_REASON = { RESPONSE: "response", RECOVERY: "recovery" } as const;
export type ResumeReason = (typeof RESUME_REASON)[keyof typeof RESUME_REASON];
export const DISCARD_CAUSE = {
  CLOSED: "closed",
  CANCELLED: "cancelled",
  FAILED: "failed",
  STOPPED: "stopped",
  INTERRUPTED: "interrupted",
} as const;
export type DiscardCause = (typeof DISCARD_CAUSE)[keyof typeof DISCARD_CAUSE];
