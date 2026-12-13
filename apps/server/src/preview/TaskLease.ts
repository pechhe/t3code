import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BrowserControlInterrupted } from "./SessionControl.ts";
/** A bounded browser task holds this tab; only passive reads and closing stay available. */
export class BrowserTaskLeaseHeld extends Schema.TaggedError<BrowserTaskLeaseHeld>()(
  "BrowserTaskLeaseHeld",
  {
    message: Schema.String.pipe(
      Schema.withConstructorDefault(
        Effect.succeed(
          "A bounded browser task holds this tab. Read browser_status, wait for it to finish, or stop it with browser_close.",
        ),
      ),
    ),
  },
) {}

interface LeaseHost {
  readonly control: { readonly agentId: string | null; readonly controller: string | null };
  readonly tail: () => Promise<unknown>;
  readonly assertOpen: () => void;
  readonly interrupted: typeof BrowserControlInterrupted;
}
export class TaskLease {
  private readonly host: LeaseHost;
  private readonly observations = new Set<Promise<void>>();
  private taskLease: string | null = null;
  private inspectionDue = false;
  constructor(host: LeaseHost) {
    this.host = host;
  }
  /** Whether this caller holds the tab's lease, or the tab has none. */
  leaseAllows(lease: string | undefined) {
    return this.taskLease === null || this.taskLease === lease;
  }

  get taskLeaseHeld() {
    return this.taskLease !== null;
  }

  assertLeaseAllows(lease?: string) {
    if (!this.leaseAllows(lease)) throw new BrowserTaskLeaseHeld();
  }

  /**
   * Reserves the tab at once, so nothing new can start, then waits for work already running to
   * drain. The holder acts only after this resolves.
   */
  async acquireTaskLease(agentId: string, lease: string) {
    this.host.assertOpen();
    if (this.host.control.agentId !== agentId)
      throw new this.host.interrupted({
        message: "This tab belongs to another agent.",
        reason: "agentMismatch",
      });
    if (this.host.control.controller !== null)
      throw new this.host.interrupted({
        message: "A human controls this tab.",
        reason: "humanControl",
      });
    this.assertLeaseAllows();
    this.taskLease = lease;
    await this.host.tail();
    // A snapshot already running regenerates refs, so it must end before the holder reads any.
    await Promise.all(this.observations);
    this.host.assertOpen();
  }

  /** Gives back a lease whose holder dispatched nothing, without waiting on anyone else's work. */
  abandonTaskLease(lease: string) {
    if (this.taskLease === lease) this.taskLease = null;
  }

  /** Ends the lease only once everything it dispatched has quiesced; closing unblocks the wait. */
  async releaseTaskLease(lease: string, options: { readonly inspectFirst: boolean }) {
    await this.host.tail();
    if (this.taskLease !== lease) return;
    this.taskLease = null;
    if (options.inspectFirst) this.inspectionDue = true;
  }

  /** After an uncertain mutation the page must be read before anything changes it again. */
  get inspectionRequired() {
    return this.inspectionDue;
  }

  markInspected() {
    this.inspectionDue = false;
  }

  /** Read without control or queueing so agents can observe without delaying human input. */
  observe<A>(run: () => Promise<A>) {
    this.host.assertOpen();
    this.assertLeaseAllows();
    const work = run();
    const settled = work
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.observations.delete(settled);
      });
    this.observations.add(settled);
    return work;
  }
}
