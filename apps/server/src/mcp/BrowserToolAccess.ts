import type { PreviewTaskResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import { usingRun } from "../browserRuns/BrowserRunAccess.ts";
import type * as BrowserRuns from "../browserRuns/BrowserRuns.ts";
import * as BrowserTaskCalls from "../browserTasks/BrowserTaskCalls.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { assertBoundedBrowserCaller } from "./ManagedBrowserAccess.ts";

export const boundedHandler =
  <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>, checkSettings: boolean) =>
  (params: P) =>
    assertBoundedBrowserCaller({ checkSettings }).pipe(
      Effect.flatMap(({ scope }) =>
        Effect.provideService(handle(params), McpInvocationContext.McpInvocationContext, scope),
      ),
    );

/** A bounded task leaves one record however it ends, including a call refused before it runs. */
export const recordedHandler =
  <P, E, R>(
    calls: Option.Option<BrowserTaskCalls.BrowserTaskCalls["Service"]>,
    handle: (params: P) => Effect.Effect<PreviewTaskResult, E, R>,
  ) =>
  (params: P) =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.flatMap((invocation) =>
        BrowserTaskCalls.recorded(calls, invocation, params, boundedHandler(handle, true)(params)),
      ),
    );

/** A result's size against a browser run's output limit; screenshot bytes go to files, not output. */
const browserRunResultBytes = (result: unknown): number => {
  try {
    return Buffer.byteLength(
      JSON.stringify(result, (key, value) =>
        key === "screenshot" || key === "fullScreenshot" ? undefined : value,
      ) ?? "",
    );
  } catch {
    return 0;
  }
};

export const runHandler =
  <P, A, E, R>(
    runs: BrowserRuns.BrowserRuns["Service"],
    handle: (params: P) => Effect.Effect<A, E, R>,
    cleanup: boolean,
  ) =>
  (params: P) =>
    usingRun(runs, { checkSettings: !cleanup }).pipe(
      Effect.flatMap((run) => {
        const result = Effect.provideService(
          handle(params),
          McpInvocationContext.McpInvocationContext,
          run.scope,
        );
        return cleanup
          ? result
          : result.pipe(
              Effect.tap((value) => runs.charge(run.runId, browserRunResultBytes(value))),
            );
      }),
    );
