/**
 * Decides what happens to the identity replies a terminal produces (DA1, DA2,
 * OSC 10/11/12 colour reports, OSC 52 read replies), so that a program that
 * asked gets its answer and a shell prompt does not.
 *
 * What it rests on:
 * - xterm.js emits every reply synchronously, while it parses the query.
 * - A reply that arrives after the asking program has exited is shown by bash
 *   and zsh at the prompt as typed text: `1;2c0;276;0c10;rgb:...11;rgb:...`.
 * - A short-lived tmux is gone a few milliseconds after its attach queries;
 *   the shell's command-end mark follows.
 * - tmux leaks a reply that reaches it split in the middle of a sequence.
 * - The shell hooks report a command end only after a command really ran,
 *   never at a shell's first prompt, and the caller reports it in stream
 *   order with the output.
 *
 * Policy: hold identity replies for a short window. If the command that asked
 * ends inside the window, drop them. Otherwise send them in ONE write, after
 * a barrier that guarantees every byte that had reached the terminal by then
 * was parsed. Anything else sent while replies are held queues behind them, so
 * order is kept and nothing the user typed is lost.
 */

export interface ReplyGateDeps {
  send(data: string, kind: "reply" | "user"): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /**
   * Run `cb` once everything already handed to the terminal has been parsed
   * (for xterm.js: `terminal.write("", cb)`).
   */
  afterParsed(cb: () => void): void;
  now(): number;
}

export interface ReplyGateStats {
  delivered: number;
  dropped: number;
}

type Item = { type: "reply" | "user"; data: string };

export class ReplyGate {
  private queue: Item[] = [];
  private timer: unknown = null;
  /**
   * Bumped whenever the held set is resolved, so a stale barrier callback
   * cannot release a newer set.
   */
  private epoch = 0;
  /**
   * False until the session shows a shell-integration mark: with no marks,
   * nothing can cancel a reply.
   */
  private cancellable = false;
  /** While an insert is in flight every identity reply is dropped. */
  private dropUntil = 0;
  readonly stats: ReplyGateStats = { delivered: 0, dropped: 0 };

  private readonly deps: ReplyGateDeps;
  private readonly holdMs: number;

  constructor(deps: ReplyGateDeps, holdMs = 40) {
    this.deps = deps;
    this.holdMs = holdMs;
  }

  /**
   * A shell-integration mark was seen: this session has shell integration, so
   * holding a reply can protect a prompt.
   */
  noteIntegrationSeen(): void {
    this.cancellable = true;
  }

  /**
   * A command started: the shell has taken the line, so an insert can no
   * longer be polluted.
   */
  noteCommandStart(): void {
    this.cancellable = true;
    this.dropUntil = 0;
  }

  /**
   * An insert starts: drop what is held now and everything that arrives
   * before the deadline.
   */
  dropRepliesUntil(deadlineMs: number): void {
    this.dropUntil = Math.max(this.dropUntil, deadlineMs);
    this.dropHeldReplies();
  }

  /**
   * A command ended (in stream order): every reply still held answers a
   * program whose command is over.
   */
  noteCommandEnd(): void {
    this.cancellable = true;
    this.dropHeldReplies();
  }

  /** An identity reply the terminal produced for a query it is parsing now. */
  reply(data: string): void {
    if (this.deps.now() < this.dropUntil) {
      this.stats.dropped += 1;
      return;
    }
    this.queue.push({ type: "reply", data });
    if (this.timer !== null) return;
    const epoch = this.epoch;
    if (!this.cancellable) {
      // No marks, so nothing could ever cancel: answer on the next tick. The
      // tick only exists to put the replies of one burst (DA1, DA2, OSC 10,
      // OSC 11) into ONE write.
      this.timer = this.deps.setTimer(() => {
        if (this.epoch === epoch) this.flush();
      }, 0);
      return;
    }
    this.timer = this.deps.setTimer(() => {
      // `timer` stays set until the barrier resolves, so replies that arrive
      // meanwhile join this set.
      this.deps.afterParsed(() => {
        if (this.epoch === epoch) this.flush();
      });
    }, this.holdMs);
  }

  /**
   * Keys, mouse reports, status replies (CPR, DSR, DECRQM): everything that is
   * not an identity reply.
   */
  user(data: string): void {
    if (this.queue.length === 0) {
      this.deps.send(data, "user");
      return;
    }
    this.queue.push({ type: "user", data });
  }

  /** True while something is queued. A paste waits for this to clear. */
  get holding(): boolean {
    return this.queue.length > 0;
  }

  flush(): void {
    this.epoch += 1;
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    const items = this.queue;
    this.queue = [];
    // Adjacent items of one kind go out as a single write: a reply must never
    // be split.
    let run = "";
    let runType: Item["type"] | null = null;
    const emit = (): void => {
      if (runType !== null && run) this.deps.send(run, runType);
      run = "";
    };
    for (const item of items) {
      if (item.type !== runType) {
        emit();
        runType = item.type;
      }
      run += item.data;
      if (item.type === "reply") this.stats.delivered += 1;
    }
    emit();
  }

  dispose(): void {
    this.epoch += 1;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    this.queue = [];
  }

  /** Drop every held reply; what the user typed behind them goes out now. */
  private dropHeldReplies(): void {
    const kept: Item[] = [];
    for (const item of this.queue) {
      if (item.type === "reply") this.stats.dropped += 1;
      else kept.push(item);
    }
    this.queue = kept;
    this.flush();
  }
}
