import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import { ProjectId, ThreadId, TrimmedString } from "@t3tools/contracts";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";

it("keeps descriptions of transformed parameters, such as ids built on TrimmedString", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: ThreadId.annotate({ description: "Thread." }),
      projectId: Schema.optional(ProjectId.annotate({ description: "Project." })),
      threadIds: Schema.Array(ThreadId.annotate({ description: "One thread." })),
      note: Schema.Struct({ text: TrimmedString.annotate({ description: "Text." }) }),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string", description: "Thread." },
      projectId: { type: "string", description: "Project." },
      threadIds: { type: "array", items: { type: "string", description: "One thread." } },
      note: {
        type: "object",
        properties: { text: { type: "string", description: "Text." } },
        required: ["text"],
      },
    },
    required: ["threadId", "threadIds", "note"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.t3_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

const advertisedOptions = (
  tool: Parameters<typeof advertisedJsonSchema>[0],
  path: ReadonlyArray<string>,
) => {
  let node: unknown = advertisedJsonSchema(tool);
  for (const key of path) {
    node =
      typeof node === "object" && node !== null && "properties" in node
        ? (node as { properties?: Record<string, unknown> }).properties?.[key]
        : undefined;
  }
  return node;
};

const optionObjectMap = {
  type: "object",
  additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
};

it("advertises target.options and modelSelection.options as an object map, not an array-or-object union", () => {
  const delegate = advertisedOptions(OrchestratorToolkit.tools.delegate_task, [
    "target",
    "options",
  ]);
  expect(delegate).toEqual({
    description:
      "Options from `orchestrator_capabilities`, such as {effort:'max'}. Given values override inherited. [] or {} clears. Use only advertised options.",
    ...optionObjectMap,
  });
  expect(delegate).not.toHaveProperty("anyOf");

  for (const tool of [
    ProjectToolkit.tools.t3_thread_launch,
    ThreadToolkit.tools.t3_thread_configure,
  ]) {
    const options = advertisedOptions(tool, ["modelSelection", "options"]);
    expect(options, tool.name).toMatchObject({ type: "object" });
    expect(options, tool.name).not.toHaveProperty("anyOf");
    expect(options, tool.name).not.toHaveProperty("items");
  }
});

it("advertises instanceId as a required string wherever an agent picks a model", () => {
  for (const [tool, key] of [
    [ProjectToolkit.tools.t3_thread_launch, "modelSelection"],
    [ThreadToolkit.tools.t3_thread_configure, "modelSelection"],
    [ProjectToolkit.tools.t3_project_create, "defaultModelSelection"],
    [ProjectToolkit.tools.t3_project_update, "defaultModelSelection"],
  ] as const) {
    const selection = advertisedOptions(tool, [key]);
    expect(selection, tool.name).toMatchObject({
      properties: { instanceId: { type: "string" }, model: { type: "string" } },
      required: ["instanceId", "model"],
    });
    expect(selection, tool.name).not.toHaveProperty("properties.provider");

    const fields: Record<string, Schema.Codec<unknown, unknown>> = tool.parametersSchema.fields;
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(fields[key]!));
    expect(decode({ provider: "codex", model: "gpt-6-astra" }), tool.name).toEqual({
      instanceId: "codex",
      model: "gpt-6-astra",
    });
  }
});

it("advertises null for t3_queue beforeRunId, which moves a queued message to the end", () => {
  const schema = advertisedJsonSchema(ThreadToolkit.tools.t3_queue) as {
    properties: Record<string, unknown>;
  };
  expect(schema.properties.beforeRunId).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
});
