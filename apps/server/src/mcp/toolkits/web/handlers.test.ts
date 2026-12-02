import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as EffectContext from "effect/Context";
import { McpSchema } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Context from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WebResearch from "../../WebResearch.ts";
import * as Handlers from "./handlers.ts";
import { WebToolkit } from "./tools.ts";

const scope = (webResearchTools = true, endpointKey = "research"): Context.McpInvocationScope => ({
  environmentId: EnvironmentId.make("test"),
  capabilities: new Set(),
  issuedAt: 0,
  thread: undefined,
  client: undefined,
  requestNamespace: "test",
  toolProfile: "web-research",
  webResearchTools,
  endpointKey,
});
const run = (
  invocation: Context.McpInvocationScope,
  response: unknown,
  tool: "web_search" | "web_fetch",
) =>
  Effect.gen(function* () {
    const dependencies = Layer.mergeAll(
      Layer.succeed(Context.McpInvocationContext, invocation),
      WebResearch.layer.pipe(
        Layer.provide(
          Layer.succeed(WebResearch.ExecutorWebClient, {
            connect: Effect.succeed({ callTool: async () => response }),
          }),
        ),
      ),
    );
    const toolkit = yield* WebToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    return yield* toolkit
      .handle(tool, tool === "web_search" ? { query: "question" } : { url: "https://example.com" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
  });
it.effect("returns mapped sources through the MCP handler", () =>
  Effect.gen(function* () {
    const result = yield* run(
      scope(),
      { results: [{ title: "Title", url: "https://example.com", content: "Snippet" }] },
      "web_search",
    );
    expect(result.at(-1)?.result).toEqual([
      { title: "Title", url: "https://example.com", snippet: "Snippet" },
    ]);
  }),
);
it.effect("returns page text through the MCP handler", () =>
  Effect.gen(function* () {
    const result = yield* run(
      scope(),
      { results: [{ url: "https://example.com", raw_content: "# Page" }] },
      "web_fetch",
    );
    expect(result.at(-1)?.result).toBe("# Page");
  }),
);
it.effect("maps an Executor tool error to an MCP tool error", () =>
  Effect.gen(function* () {
    const result = yield* run(scope(), { isError: true }, "web_search");
    expect(result.at(-1)?.result).toMatchObject({
      code: "orchestration_error",
      message: "Web research failed during search.",
    });
  }),
);
it.effect.each([scope(false)])("refuses a credential without the web tools", (invocation) =>
  Effect.gen(function* () {
    const result = yield* run(invocation, {}, "web_search");
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect("keeps search but refuses direct fetch when only fetch is disabled", () =>
  Effect.gen(function* () {
    const invocation = { ...scope(), webFetchTools: false };
    const fetch = yield* run(invocation, {}, "web_fetch");
    expect(fetch.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    const search = yield* run(invocation, { results: [] }, "web_search");
    expect(search.at(-1)?.result).toEqual([]);
  }),
);

it.effect.each([
  { available: true, fetch: undefined },
  { available: false, fetch: undefined },
  { available: true, fetch: false },
])(
  "lists supplied web tools only when enabled (web=$available, fetch=$fetch)",
  ({ available, fetch }) =>
    Effect.gen(function* () {
      for (const tool of Object.values(WebToolkit.tools)) {
        const enabled = EffectContext.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
        const listed = yield* Effect.sync(() =>
          enabled?.({
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          }),
        ).pipe(
          Effect.provideService(Context.McpInvocationContext, {
            ...scope(available),
            ...(fetch === undefined ? {} : { webFetchTools: fetch }),
          }),
        );
        expect(listed).toBe(available && (tool.name !== "web_fetch" || fetch !== false));
      }
    }),
);
