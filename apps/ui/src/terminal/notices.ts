/**
 * Short messages shown over a session's terminal: something a program did
 * that the user should know about, or something Tethra refused.
 */

export type NoticeTone = "info" | "success" | "warning";

export interface NoticeInput {
  sessionId: string;
  /** A notice with the same key replaces the one on show. */
  key: string;
  tone: NoticeTone;
  text: string;
  /** At most one action, shown as a text button. */
  action?: { label: string; run(): void };
  /** How long the notice stays, in milliseconds. */
  ttlMs?: number;
  /** A repeat of the same key inside this window is not shown. */
  rateLimitMs?: number;
  /** Work in progress: the notice stays until it is replaced or dismissed. */
  progress?: { done: number; total: number };
}
