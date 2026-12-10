import { PreviewTaskRequest } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, type McpServer } from "effect/ai";
import * as BrowserTaskCalls from "../browserTasks/BrowserTaskCalls.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { withProgressHeartbeat } from "./McpProgressHeartbeat.ts";
import { summariseResultSchema } from "./McpResultSchemaSummary.ts";
import { attachTaskImages, TASK_IMAGE_TOOLS } from "./taskImages.ts";

export type ToolRegistration = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

/** Calls with a progress token get heartbeats; tools advertise a compact result schema. */
export const withProgressAndResultSchema =
  (notifyProgress: Parameters<typeof withProgressHeartbeat>[0]) =>
  (options: ToolRegistration): ToolRegistration => ({
    ...options,
    tool: new McpSchema.Tool({
      ...options.tool,
      outputSchema: summariseResultSchema(options.tool.outputSchema),
    }),
    handle: (payload) => withProgressHeartbeat(notifyProgress, options.handle(payload)),
  });

const decodesAsAdvertised = Schema.decodeUnknownExit(Schema.toCodecJson(PreviewTaskRequest));

/** Invalid browser task parameters fail decoding before the handler can record the call. */
export const recordUndecodedTasks = Effect.gen(function* () {
  const calls = yield* Effect.serviceOption(BrowserTaskCalls.BrowserTaskCalls);
  if (Option.isNone(calls)) return undefined;
  return (options: ToolRegistration): ToolRegistration => {
    if (options.tool.name !== "browser_task") return options;
    return {
      ...options,
      handle: (payload) =>
        Effect.withFiber((fiber) => {
          const invocation = Context.getOption(
            fiber.context,
            McpInvocationContext.McpInvocationContext,
          );
          if (Option.isNone(invocation) || Exit.isSuccess(decodesAsAdvertised(payload)))
            return options.handle(payload);
          return calls.value
            .record(invocation.value, {
              ...BrowserTaskCalls.undecodedCall,
              mode: BrowserTaskCalls.callMode(payload),
              durationMs: 0,
            })
            .pipe(Effect.andThen(options.handle(payload)));
        }),
    };
  };
});

/** Task tools return JSON; `attachTaskImages` adds screenshots for callers that ask and can take them. */
export const withTaskImages = Effect.gen(function* () {
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const adapters = yield* Effect.serviceOption(ProviderAdapterRegistry.ProviderAdapterRegistryV2);
  if (Option.isNone(fileSystem) || Option.isNone(adapters)) return undefined;
  const driverOf = (invocation: McpInvocationContext.McpInvocationScope | undefined) =>
    invocation?.thread === undefined
      ? Effect.undefined
      : adapters.value.get(invocation.thread.providerInstanceId).pipe(
          Effect.map((adapter): string | undefined => adapter.driver),
          Effect.orElseSucceed(() => undefined),
        );
  return (options: ToolRegistration): ToolRegistration => {
    if (!TASK_IMAGE_TOOLS.has(options.tool.name)) return options;
    return {
      ...options,
      handle: (payload) =>
        Effect.withFiber((fiber) => {
          const includeImages = (payload as { readonly includeImages?: unknown } | undefined)
            ?.includeImages;
          const handled = options.handle(payload);
          if (includeImages !== true) return handled;
          const invocation = Context.getOption(
            fiber.context,
            McpInvocationContext.McpInvocationContext,
          ).pipe(Option.getOrUndefined);
          return Effect.all([handled, driverOf(invocation)]).pipe(
            Effect.flatMap(([result, driver]) =>
              attachTaskImages(result, { includeImages, driver }),
            ),
            Effect.provideService(FileSystem.FileSystem, fileSystem.value),
          );
        }),
    };
  };
});
