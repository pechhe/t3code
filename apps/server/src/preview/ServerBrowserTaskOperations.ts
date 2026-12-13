import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { PreviewAutomationRequest, PreviewAutomationTypeInput } from "@t3tools/contracts";
import type { CDPSession, Page } from "playwright-core";

import type { BrowserRunContexts } from "./BrowserRunContexts.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import * as ServerBrowserPageTasks from "./ServerBrowserPageTasks.ts";
import type { SessionControl } from "./SessionControl.ts";
import { redactText, redactDeep, secretForms } from "./secretRedaction.ts";
import { installTaskFence } from "./taskFence.ts";

export class ServerBrowserTaskError extends Schema.TaggedError<ServerBrowserTaskError>()(
  "ServerBrowserTaskError",
  { reason: Schema.String, tag: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface TaskLeaseInput {
  readonly threadId: string;
  readonly tabId: string;
  /** The broker's owner key for the calling session. */
  readonly agentSessionId: string;
  readonly lease: string;
}

export interface ServerBrowserTaskApi {
  /** Exclusive use of one owned tab for a bounded task; see SessionControl's lease. */
  readonly acquireTaskLease: (input: TaskLeaseInput) => Effect.Effect<void, ServerBrowserTaskError>;
  readonly abandonTaskLease: (input: TaskLeaseInput) => Effect.Effect<void>;
  /** Completes after quiescence; `tab-lost` when the tab closed instead. */
  readonly releaseTaskLease: (
    input: TaskLeaseInput & { readonly inspectFirst: boolean },
  ) => Effect.Effect<"released" | "tab-lost">;
  readonly captureTaskTarget: (
    input: TaskLeaseInput & { readonly locator: string; readonly timeoutMs: number },
  ) => Effect.Effect<ServerBrowserPageTasks.TaskTargetCapture, ServerBrowserTaskError>;
  readonly settleTask: (
    input: TaskLeaseInput & { readonly timeoutMs: number },
  ) => Effect.Effect<void, ServerBrowserTaskError>;
  readonly taskTargetCovered: (
    input: TaskLeaseInput & { readonly locator: string; readonly timeoutMs: number },
  ) => Effect.Effect<boolean, ServerBrowserTaskError>;
  /** Page reach: holds the tab's navigations inside `origins` and refuses pop-ups until the lease ends. */
  readonly fenceTask: (
    input: TaskLeaseInput & { readonly origins: readonly string[]; readonly timeoutMs: number },
  ) => Effect.Effect<void, ServerBrowserTaskError>;
  /** What the lease's fence refused first, if anything. */
  readonly taskFenceBreach: (input: TaskLeaseInput) => Effect.Effect<string | undefined>;
  readonly taskPageFacts: (
    input: TaskLeaseInput & {
      readonly fixed: readonly string[];
      readonly frames: readonly string[];
      readonly timeoutMs: number;
    },
  ) => Effect.Effect<
    { readonly fixed: readonly string[]; readonly frames: Readonly<Record<string, string>> },
    ServerBrowserTaskError
  >;
  readonly pressTaskTarget: (
    input: TaskLeaseInput & {
      readonly locator?: string | undefined;
      readonly key: string;
      readonly timeoutMs: number;
    },
  ) => Effect.Effect<"pressed" | "not-focusable" | "stale", ServerBrowserTaskError>;
  readonly dragTaskTarget: (
    input: TaskLeaseInput & {
      readonly fromLocator: string;
      readonly toLocator: string;
      readonly timeoutMs: number;
    },
  ) => Effect.Effect<"dragged" | "stale", ServerBrowserTaskError>;
  /** Holds a saved login for the tab's later task steps; owned tabs only. */
  readonly holdTaskLogin: (
    input: Omit<TaskLeaseInput, "lease"> & {
      readonly key: string;
      readonly value: string;
      readonly origins: ReadonlyArray<string>;
    },
  ) => Effect.Effect<void, ServerBrowserTaskError>;
  readonly fillTaskLogin: (
    input: TaskLeaseInput & {
      readonly locator: string;
      readonly key: string;
      readonly timeoutMs: number;
    },
  ) => Effect.Effect<ServerBrowserPageTasks.LoginFill, ServerBrowserTaskError>;
  readonly taskLoginApplied: (
    input: TaskLeaseInput & {
      readonly locator: string;
      readonly key: string;
      readonly timeoutMs: number;
    },
  ) => Effect.Effect<boolean, ServerBrowserTaskError>;
  readonly clearTaskLogins: (
    input: TaskLeaseInput & { readonly timeoutMs: number },
  ) => Effect.Effect<void, ServerBrowserTaskError>;
  /** Page code a browser run installs before each load in its own context (`BrowserRunContexts`). */
  readonly addRunInitScript: (input: {
    readonly agentSessionId: string;
    readonly script: string;
  }) => Effect.Effect<void, ServerBrowserTaskError>;
  /** Forgets a browser run's page code and login state once the run has ended. */
  readonly endRun: (input: { readonly agentSessionId: string }) => Effect.Effect<void>;
  readonly captureTaskScreenshot: (
    input: TaskLeaseInput & {
      readonly framing: "viewport" | "full-page" | "target";
      readonly locator?: string | undefined;
      readonly maxBytes: number;
      readonly timeoutMs: number;
    },
  ) => Effect.Effect<ServerBrowserPageTasks.TaskScreenshot, ServerBrowserTaskError>;
}

/** Carries a refused key press through `recordAction`, so the timeline shows it failed. */
const UNPRESSED_KEY = "TaskKeyNotPressed";

interface TaskTab {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly control: SessionControl;
  readonly logins: Map<string, { readonly value: string; readonly origins: ReadonlyArray<string> }>;
}

export interface TaskFence {
  readonly lease: string;
  breach: string | undefined;
  readonly stop: () => Promise<void>;
}

export const taskTabOptions = (request: PreviewAutomationRequest) => ({
  bounded: request.browserLane === "bounded" || request.browserLane === "run",
  run: request.browserLane === "run",
});

/** A bounded task's own tab is one job's; it is closed sooner than an agent's preview tab. */
const BOUNDED_AGENT_TAB_IDLE_MS = 5 * 60 * 1000;
export const idleForReclaim = (
  tab: { control: SessionControl; bounded: boolean; usedAt: number },
  now: number,
  defaultIdleMs: number,
) =>
  !tab.control.taskLeaseHeld &&
  tab.usedAt < now - (tab.bounded ? BOUNDED_AGENT_TAB_IDLE_MS : defaultIdleMs);

export const assertTaskAccess = (
  tab: TaskTab,
  request: PreviewAutomationRequest,
  READ_OPERATIONS: ReadonlySet<PreviewAutomationRequest["operation"]>,
) => {
  if (request.operation === "status" || request.operation === "close") return;
  tab.control.assertLeaseAllows(request.taskLease);
  if (tab.control.inspectionRequired && !READ_OPERATIONS.has(request.operation))
    throw new ServerBrowserPage.ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message:
        "A bounded browser task left an uncertain mutation on this tab. Take a snapshot (browser_snapshot) before changing the page.",
    });
};

export const guardTaskTyping = (page: Page, request: PreviewAutomationRequest) =>
  request.taskLease === undefined
    ? undefined
    : ServerBrowserPageTasks.refuseSecretField(page, request.input as PreviewAutomationTypeInput);

export const taskState = (tabs: ReadonlyMap<string, TaskTab>) => {
  /** Page-reach fences, by tab key; each lasts as long as its task's lease. */
  const taskFences = new Map<string, TaskFence>();
  const loginValues = (tab: TaskTab) => [...tab.logins.values()].map((login) => login.value);
  /** Every held login's forms: one tab's value is redacted wherever any tab's output shows it. */
  const heldLoginForms = () => secretForms([...tabs.values()].flatMap(loginValues));
  const present = (result: unknown) =>
    ServerBrowserPage.transferSnapshotValueObservation(
      result,
      redactDeep(result, heldLoginForms()),
    );
  const snapshotOptions = (tab: TaskTab, request: PreviewAutomationRequest) => ({
    secrets: loginValues(tab),
    ...(request.taskLease === undefined
      ? {}
      : { textLength: ServerBrowserPage.TASK_SNAPSHOT_TEXT_LENGTH }),
  });
  return { taskFences, heldLoginForms, loginValues, present, snapshotOptions };
};

interface TaskRuntime<Tab extends TaskTab> {
  readonly findTab: (threadId: string, tabId: string) => Tab | undefined;
  readonly tabKey: (threadId: string, tabId: string) => string;
  readonly taskFences: Map<string, TaskFence>;
  readonly runContexts: BrowserRunContexts;
  readonly loginValues: (tab: Tab) => ReadonlyArray<string>;
  readonly heldLoginForms: () => ReadonlyArray<string>;
  readonly withScreencastsPaused: <A>(tab: Tab, capture: () => Promise<A>) => Promise<A>;
  readonly recordAction: <A>(tab: Tab, action: string, run: () => Promise<A>) => Promise<A>;
}

export const makeServerBrowserTaskOperations = <Tab extends TaskTab>({
  findTab,
  tabKey,
  taskFences,
  runContexts,
  loginValues,
  heldLoginForms,
  withScreencastsPaused,
  recordAction,
}: TaskRuntime<Tab>): ServerBrowserTaskApi => {
  const leasedTab = (input: TaskLeaseInput) => {
    const tab = findTab(input.threadId, input.tabId);
    return tab?.control.agentId === input.agentSessionId ? tab : undefined;
  };
  const taskError = (cause: unknown) => {
    const error = ServerBrowserPage.toOperationError(cause);
    return new ServerBrowserTaskError({
      reason: redactText(error.message, heldLoginForms()),
      tag: error.tag,
    });
  };
  const acquireTaskLease = (input: TaskLeaseInput) =>
    Effect.tryPromise({
      try: async () => {
        const tab = leasedTab(input);
        if (!tab) throw new Error("This tab is not open under the calling session.");
        await tab.control.acquireTaskLease(input.agentSessionId, input.lease);
      },
      catch: taskError,
    });
  const endTaskFence = async (input: TaskLeaseInput) => {
    const key = tabKey(input.threadId, input.tabId);
    const fence = taskFences.get(key);
    if (fence?.lease !== input.lease) return;
    taskFences.delete(key);
    await fence.stop();
  };
  const abandonTaskLease = (input: TaskLeaseInput) =>
    Effect.promise(async () => {
      leasedTab(input)?.control.abandonTaskLease(input.lease);
      await endTaskFence(input);
    });
  const releaseTaskLease = (input: TaskLeaseInput & { readonly inspectFirst: boolean }) =>
    Effect.promise(async () => {
      const tab = leasedTab(input);
      if (!tab) {
        await endTaskFence(input);
        return "tab-lost" as const;
      }
      // The fence outlasts in-flight work, so a late navigation from it is still refused.
      await tab.control.releaseTaskLease(input.lease, { inspectFirst: input.inspectFirst });
      await endTaskFence(input);
      return findTab(input.threadId, input.tabId) === tab
        ? ("released" as const)
        : ("tab-lost" as const);
    });
  /** Runs on the leased tab as the task's agent, bounded by its timeout. */
  const onLeasedPage = <A>(
    input: TaskLeaseInput & { readonly timeoutMs: number },
    work: (tab: Tab) => Promise<A>,
    paused: boolean,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const tab = leasedTab(input);
        if (!tab) throw new Error("This tab is not open under the calling session.");
        return await tab.control.agent(
          input.agentSessionId,
          () => (paused ? withScreencastsPaused(tab, () => work(tab)) : work(tab)),
          performance.now() + input.timeoutMs,
          input.lease,
        );
      },
      catch: taskError,
    });
  const captureTaskTarget = (
    input: TaskLeaseInput & { readonly locator: string; readonly timeoutMs: number },
  ) =>
    onLeasedPage(
      input,
      async (tab) => {
        const captured = await ServerBrowserPageTasks.captureTaskTarget({
          page: tab.page,
          cdp: tab.cdp,
          locator: input.locator,
          timeoutMs: input.timeoutMs,
          secrets: loginValues(tab),
        });
        return { ...captured, url: redactText(captured.url, heldLoginForms()) };
      },
      true,
    );
  const settleTask = (input: TaskLeaseInput & { readonly timeoutMs: number }) =>
    onLeasedPage(
      input,
      ({ page }) => ServerBrowserPageTasks.settleTaskPage({ page, timeoutMs: input.timeoutMs }),
      false,
    );
  const taskTargetCovered = (
    input: TaskLeaseInput & { readonly locator: string; readonly timeoutMs: number },
  ) =>
    onLeasedPage(
      input,
      ({ page }) =>
        ServerBrowserPageTasks.taskTargetCovered({
          page,
          locator: input.locator,
          timeoutMs: input.timeoutMs,
        }),
      false,
    );
  const fenceTask = (
    input: TaskLeaseInput & { readonly origins: readonly string[]; readonly timeoutMs: number },
  ) =>
    onLeasedPage(
      input,
      async (tab) => {
        const key = tabKey(input.threadId, input.tabId);
        // Leases are exclusive, so a fence still here belongs to a run whose lease is ending.
        const earlier = taskFences.get(key);
        if (earlier !== undefined) {
          taskFences.delete(key);
          await earlier.stop();
        }
        const fence = {
          lease: input.lease,
          breach: undefined as string | undefined,
          stop: async () => {},
        };
        taskFences.set(key, fence);
        try {
          fence.stop = await installTaskFence({
            page: tab.page,
            origins: input.origins,
            onBreach: (detail) => {
              fence.breach ??= detail;
            },
          });
        } catch (cause) {
          taskFences.delete(key);
          throw cause;
        }
      },
      false,
    );
  const taskFenceBreach = (input: TaskLeaseInput) =>
    Effect.sync(() => {
      const fence = taskFences.get(tabKey(input.threadId, input.tabId));
      return fence?.lease === input.lease ? fence.breach : undefined;
    });
  const taskPageFacts = (
    input: TaskLeaseInput & {
      readonly fixed: readonly string[];
      readonly frames: readonly string[];
      readonly timeoutMs: number;
    },
  ) =>
    onLeasedPage(
      input,
      ({ page }) =>
        ServerBrowserPageTasks.taskPageFacts({
          page,
          fixed: input.fixed,
          frames: input.frames,
          timeoutMs: input.timeoutMs,
        }),
      false,
    );
  const pressTaskTarget = (
    input: TaskLeaseInput & {
      readonly locator?: string | undefined;
      readonly key: string;
      readonly timeoutMs: number;
    },
  ) =>
    onLeasedPage(
      input,
      (tab) =>
        recordAction(tab, "press", async () => {
          const outcome = await ServerBrowserPageTasks.pressTaskTarget({
            page: tab.page,
            locator: input.locator,
            key: input.key,
            timeoutMs: input.timeoutMs,
          });
          if (outcome !== "pressed")
            throw new ServerBrowserPage.ServerBrowserOperationError({
              tag: UNPRESSED_KEY,
              message:
                outcome === "stale"
                  ? "The target is gone or ambiguous, so the key was not pressed."
                  : "The target did not hold focus, so the key was not pressed.",
              detail: outcome,
            });
          return outcome;
        }).catch((cause: unknown) => {
          if (ServerBrowserPage.isServerBrowserOperationError(cause) && cause.tag === UNPRESSED_KEY)
            return cause.detail as "not-focusable" | "stale";
          throw cause;
        }),
      false,
    );
  const dragTaskTarget = (
    input: TaskLeaseInput & {
      readonly fromLocator: string;
      readonly toLocator: string;
      readonly timeoutMs: number;
    },
  ) =>
    onLeasedPage(
      input,
      (tab) =>
        recordAction(tab, "drag", async () => {
          const outcome = await ServerBrowserPageTasks.dragTask({
            page: tab.page,
            fromLocator: input.fromLocator,
            toLocator: input.toLocator,
            timeoutMs: input.timeoutMs,
          });
          if (outcome !== "dragged")
            throw new ServerBrowserPage.ServerBrowserOperationError({
              tag: UNPRESSED_KEY,
              message: "A drag target is gone or ambiguous, so it was not dragged.",
              detail: outcome,
            });
          return outcome;
        }).catch((cause: unknown): "stale" => {
          if (ServerBrowserPage.isServerBrowserOperationError(cause) && cause.tag === UNPRESSED_KEY)
            return "stale";
          throw cause;
        }),
      false,
    );
  const captureTaskScreenshot = (
    input: TaskLeaseInput & {
      readonly framing: "viewport" | "full-page" | "target";
      readonly locator?: string | undefined;
      readonly maxBytes: number;
      readonly timeoutMs: number;
    },
  ) =>
    onLeasedPage(
      input,
      async (tab) => {
        const taken = await ServerBrowserPageTasks.captureTaskScreenshot({
          page: tab.page,
          cdp: tab.cdp,
          framing: input.framing,
          locator: input.locator,
          maxBytes: input.maxBytes,
          timeoutMs: input.timeoutMs,
          secrets: loginValues(tab),
        });
        const forms = heldLoginForms();
        return {
          ...taken,
          url: redactText(taken.url, forms),
          title: redactText(taken.title, forms),
        };
      },
      true,
    );

  const holdTaskLogin = (
    input: Omit<TaskLeaseInput, "lease"> & {
      readonly key: string;
      readonly value: string;
      readonly origins: ReadonlyArray<string>;
    },
  ) =>
    Effect.try({
      try: () => {
        const tab = findTab(input.threadId, input.tabId);
        if (tab?.control.agentId !== input.agentSessionId)
          throw new Error("This tab is not open under the calling session.");
        if (runContexts.holds(tab.page.context())) runContexts.useLogin(input.agentSessionId);
        tab.logins.set(input.key, { value: input.value, origins: input.origins });
      },
      catch: taskError,
    });
  const heldLogin = (tab: Tab, key: string) => {
    const login = tab.logins.get(key);
    if (login === undefined) throw new Error(`Login ${key} is not held for this tab.`);
    return login;
  };
  const fillTaskLogin = (
    input: TaskLeaseInput & {
      readonly locator: string;
      readonly key: string;
      readonly timeoutMs: number;
    },
  ) =>
    onLeasedPage(
      input,
      (tab) =>
        recordAction(tab, "login", () =>
          ServerBrowserPageTasks.fillLogin({
            page: tab.page,
            locator: input.locator,
            ...heldLogin(tab, input.key),
            timeoutMs: input.timeoutMs,
          }),
        ),
      false,
    );
  const taskLoginApplied = (
    input: TaskLeaseInput & {
      readonly locator: string;
      readonly key: string;
      readonly timeoutMs: number;
    },
  ) =>
    onLeasedPage(
      input,
      (tab) =>
        ServerBrowserPageTasks.loginApplied({
          page: tab.page,
          locator: input.locator,
          ...heldLogin(tab, input.key),
          timeoutMs: input.timeoutMs,
        }),
      false,
    );
  const clearTaskLogins = (input: TaskLeaseInput & { readonly timeoutMs: number }) =>
    onLeasedPage(
      input,
      (tab) =>
        ServerBrowserPageTasks.clearLogins({ page: tab.page, logins: [...tab.logins.values()] }),
      false,
    );

  const addRunInitScript = (input: { readonly agentSessionId: string; readonly script: string }) =>
    Effect.tryPromise({
      try: () => runContexts.addInitScript(input.agentSessionId, input.script),
      catch: taskError,
    });

  const endRun = (input: { readonly agentSessionId: string }) =>
    Effect.sync(() => runContexts.forget(input.agentSessionId));

  return {
    addRunInitScript,
    endRun,
    acquireTaskLease,
    abandonTaskLease,
    releaseTaskLease,
    captureTaskTarget,
    settleTask,
    taskTargetCovered,
    fenceTask,
    taskFenceBreach,
    taskPageFacts,
    pressTaskTarget,
    dragTaskTarget,
    captureTaskScreenshot,
    holdTaskLogin,
    fillTaskLogin,
    taskLoginApplied,
    clearTaskLogins,
  };
};
