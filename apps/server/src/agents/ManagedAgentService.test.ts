import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AccountAvailability from "../provider/AccountAvailability.ts";
import { makeProviderRegistryMock } from "../provider/testUtils/providerRegistryMock.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { pooledModelKeyOf } from "@t3tools/shared/accountPools";
import {
  AccountId,
  EventId,
  ProjectId,
  type AgentPolicyManifest,
  AgentTaskBinding,
  AgentTaskRequest,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProviderDriverKind,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import { delegationStanceNote } from "./delegationStanceNote.ts";
import * as PhiBrowser from "../preview/PhiBrowser.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Managed from "./ManagedAgentService.ts";
import * as Store from "./AgentPolicyStore.ts";
import * as Policy from "./AgentPolicyService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ServerConfig from "../config.ts";
import * as Projects from "../orchestration-v2/ProjectStore.ts";
import * as Providers from "../provider/ProviderInstanceRegistry.ts";
import * as Settings from "../serverSettings.ts";
import {
  snapshot,
  request,
  codex,
  claude,
  codexModel,
  claudeModel,
  changeReview,
  provider,
} from "./agentPolicy.testkit.ts";

const sourceRevision = "fixture-source-commit";
// What `jj log -r @` / `git rev-parse HEAD` reports; a test may stand in another working copy.
const workingCopy = { output: sourceRevision, status: "", stderr: "" };
// The diff output is keyed "<from>..<to>"; Jujutsu keys are prefixed with "jj:".
const diffs: Record<string, string> = {};
const processes = Layer.succeed(ProcessRunner.ProcessRunner, {
  run: (input) => {
    const diffKey =
      input.command === "jj"
        ? `jj:${input.args[input.args.indexOf("--from") + 1]}..${input.args[input.args.indexOf("--to") + 1]}`
        : input.args[1] === "--quiet"
          ? input.args.slice(2, 4).join("..")
          : input.args.slice(-2).join("..");
    const code =
      input.args[0] === "diff"
        ? !(diffKey in diffs)
          ? 128
          : input.args[1] === "--quiet" && diffs[diffKey] !== ""
            ? 1
            : 0
        : workingCopy.stderr && input.args[0] !== "status"
          ? 128
          : 0;
    return Effect.succeed({
      stdout:
        input.args[0] === "status"
          ? workingCopy.status
          : input.args[0] === "diff"
            ? (diffs[diffKey] ?? "")
            : workingCopy.output + "\n",
      stderr: workingCopy.stderr,
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
  },
});
const dependencies = Layer.mergeAll(
  Sqlite.layerMemory,
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  processes,
);
const testLayer = Layer.mergeAll(Managed.layer, Store.layer, Policy.layer, Projections.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(dependencies, AccountAvailability.layer)),
);
const decodeBinding = Schema.decodeUnknownEffect(AgentTaskBinding);
const encodeBinding = Schema.encodeEffect(AgentTaskBinding);
const decodeTaskRequest = Schema.decodeUnknownEffect(AgentTaskRequest);
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "managed-agent-test-" });
  const root = yield* fs.realPath(temporary);
  const workspacePath = `${root}/workspace`;
  const policyRoot = `${root}/policy`;
  yield* fs.makeDirectory(workspacePath);
  yield* fs.makeDirectory(`${policyRoot}/roles`, { recursive: true });
  const manifest = snapshot().manifest;
  const writeManifest = (value: AgentPolicyManifest) =>
    fs.writeFileString(`${policyRoot}/roles/policy.json`, JSON.stringify(value));
  yield* writeManifest(manifest);
  for (const role of Object.values(manifest.roles))
    yield* fs.writeFileString(`${policyRoot}/${role.brief}`, `Original ${role.brief}\n`);
  const service = yield* Managed.ManagedAgentService;
  const environment = { T3CODE_AGENT_POLICY_ROOT: policyRoot };
  const authority = { workspacePath, providers: [codex, claude], ceiling: "full-access" as const };
  const prepareInput = {
    ...authority,
    request: request({ workspacePath }),
    requestFingerprint: "c".repeat(64),
  };
  const prepare = (overrides: Partial<Parameters<typeof service.prepare>[0]> = {}) =>
    service
      .prepare({ ...prepareInput, ...overrides })
      .pipe(Effect.provideService(HostProcess.Environment, environment));
  const validate = (binding: AgentTaskBinding, selection: ModelSelection = binding.effective) =>
    service
      .validate({ ...authority, binding, selection })
      .pipe(Effect.provideService(HostProcess.Environment, environment));
  return {
    fs,
    root,
    workspacePath,
    policyRoot,
    manifest,
    writeManifest,
    prepare,
    validate,
    service,
    prepareInput,
    environment,
  };
});

it.layer(testLayer)("ManagedAgentService", (it) => {
  it("gives Auto single-agent-first guidance without instructing read-only helpers", () => {
    const note = delegationStanceNote("auto");
    expect(note).toContain("Default to doing the work directly yourself");
    expect(note).toContain("genuine independent parallelism");
    expect(note).toContain("never for small or medium single-track changes");
    expect(note).toContain('action: "set_stance", stance: "orchestrate"');
    expect(delegationStanceNote("auto", true)).toBe("");
  });

  it.effect.each(["auto", "orchestrate", "implement"] as const)(
    "allows project launches unless the stored stance is Implement (%s)",
    (stance) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const projections = yield* Projections.ProjectionStoreV2;
        const threadId = ThreadId.make(`thread:stance-${stance}`);
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make(`event:stance-${stance}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project:stance"),
            title: "Stance",
            providerInstanceId: codex.instanceId,
            modelSelection: { instanceId: codex.instanceId, model: codexModel },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
            stanceChoice: { stance, chosenBy: "owner" },
          },
        });
        const launch = f.service.assertLaunchAllowed({ threadId });
        if (stance === "implement") {
          expect((yield* launch.pipe(Effect.flip)).reason).toBe("stance");
        } else {
          yield* launch;
        }
      }),
  );

  it.effect("Auto admits both implementers and Spec leads", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const thread = {
        modelSelection: { instanceId: codex.instanceId, model: codexModel },
        stanceChoice: { stance: "auto", chosenBy: "owner" },
      } as const;
      for (const role of ["implementer", "lead"] as const) {
        yield* f.service
          .assertDelegationAllowed({ thread, request: request({ role }) })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));
      }
    }),
  );

  it.effect("resolves a thread's stance from choices, role, Arc and the selected model", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.writeManifest({
        ...f.manifest,
        models: {
          ...f.manifest.models,
          "stance-alias": {
            driverKind: codex.driver,
            model: "stance-model",
            defaultStance: "orchestrate",
          },
          "other-alias": { driverKind: codex.driver, model: "stance-model" },
          "concrete-alias": {
            driverKind: codex.driver,
            model: "concrete-model",
            defaultStance: "implement",
          },
        },
      });
      const { binding } = yield* f.prepare();
      const selection = { instanceId: codex.instanceId, model: "unknown-model" };
      const model = { ...selection, model: "stance-model" };
      const arcRun: NonNullable<OrchestrationV2AppThread["arcRun"]> = {
        arc: { number: 12, ref: "T3-ARC-12" },
        specs: [1],
        plan: [1],
        current: 1,
        state: "active",
        startedAt: "2026-11-13T09:00:00.000Z",
        progressAt: "2026-11-13T09:00:00.000Z",
        ceilingSince: "2026-11-13T09:00:00.000Z",
      };
      type Input = Parameters<typeof f.service.resolveStance>[0];
      const cases: ReadonlyArray<{
        name: string;
        input: Input;
        expected: { stance: string; source: string };
      }> = [
        {
          name: "ordinary",
          input: { thread: { modelSelection: selection } },
          expected: { stance: "auto", source: "fallback" },
        },
        {
          name: "lead",
          input: {
            thread: { modelSelection: model, agentTask: { ...binding, role: "lead" }, arcRun },
          },
          expected: { stance: "implement", source: "role" },
        },
        {
          name: "implementer",
          input: { thread: { modelSelection: model, agentTask: binding, arcRun } },
          expected: { stance: "implement", source: "role" },
        },
        {
          name: "Arc",
          input: { thread: { modelSelection: selection, arcRun } },
          expected: { stance: "orchestrate", source: "arc" },
        },
        {
          name: "model default on another alias",
          input: { thread: { modelSelection: model } },
          expected: { stance: "orchestrate", source: "model" },
        },
        {
          name: "new thread preview",
          input: { modelSelection: selection },
          expected: { stance: "auto", source: "fallback" },
        },
        {
          name: "pool preview selected slug",
          input: { modelSelection: model },
          expected: { stance: "orchestrate", source: "model" },
        },
        {
          name: "pool turn concrete slug",
          input: {
            thread: { modelSelection: model },
            modelSelection: { ...model, model: "concrete-model" },
          },
          expected: { stance: "implement", source: "model" },
        },
        {
          name: "agent promotion",
          input: {
            thread: {
              modelSelection: model,
              arcRun,
              stanceChoice: { stance: "orchestrate", chosenBy: "agent" },
            },
          },
          expected: { stance: "orchestrate", source: "agent" },
        },
        {
          name: "parent choice",
          input: {
            thread: {
              modelSelection: model,
              agentTask: binding,
              arcRun,
              stanceChoice: { stance: "auto", chosenBy: "parent" },
            },
          },
          expected: { stance: "auto", source: "parent" },
        },
      ];
      for (const row of cases) {
        expect(
          yield* f.service
            .resolveStance(row.input)
            .pipe(Effect.provideService(HostProcess.Environment, f.environment)),
          row.name,
        ).toEqual(row.expected);
        for (const stance of ["orchestrate", "auto", "implement"] as const) {
          const input = {
            ...row.input,
            thread: {
              modelSelection: selection,
              ...row.input.thread,
              stanceChoice: { stance, chosenBy: "owner" as const },
            },
          };
          expect(
            yield* f.service
              .resolveStance(input)
              .pipe(Effect.provideService(HostProcess.Environment, f.environment)),
            `${row.name}: owner ${stance}`,
          ).toEqual({ stance, source: "owner" });
        }
      }
    }),
  );
  it.effect("gives a pooled model's default stance to every account serving it", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const models = ["acct-a/claude-fable-5-2", "acct-b/claude-fable-5-2", "acct-b/other"];
      const pi: ServerProvider = {
        ...provider("pi", "pi-test", models),
        models: models.map((slug) => ({
          slug,
          name: slug.endsWith("other") ? "Other" : "Claude Fable 5.2",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        })),
      };
      yield* f.writeManifest({
        ...f.manifest,
        models: {
          ...f.manifest.models,
          "pooled-fable": {
            driverKind: ProviderDriverKind.make("pi"),
            model: "acct-a/claude-fable-5-2",
            anyAccount: true,
            defaultStance: "auto",
          },
        },
      });
      const resolve = (model: string) =>
        f.service
          .resolveStance({ modelSelection: { instanceId: pi.instanceId, model } })
          .pipe(
            Effect.provideService(HostProcess.Environment, f.environment),
            Effect.provideService(
              ProviderRegistry.ProviderRegistry,
              makeProviderRegistryMock([pi]),
            ),
            Effect.provide(Settings.layerTest({ pooledModelKeys: ["claude-fable-5-2"] })),
          );
      expect(yield* resolve("acct-b/claude-fable-5-2")).toEqual({
        stance: "auto",
        source: "model",
      });
      expect(yield* resolve("acct-b/other")).toEqual({ stance: "auto", source: "fallback" });
    }),
  );
  it.effect(
    "gives a pooled model's default stance to an active account even when the binding's driver is offline",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const pi: ServerProvider = {
          ...provider("pi", "pi-test", ["antigravity/gemini-4-neon"]),
          models: [
            {
              slug: "antigravity/gemini-4-neon",
              name: "Gemini 4 Neon",
              isCustom: false,
              capabilities: { optionDescriptors: [] },
            },
          ],
        };
        const offlineAntigravity: ServerProvider = {
          ...provider("antigravity", "antigravity", []),
          enabled: false,
          status: "disabled",
          models: [],
        };
        yield* f.writeManifest({
          ...f.manifest,
          models: {
            ...f.manifest.models,
            "pooled-neon": {
              driverKind: ProviderDriverKind.make("antigravity"),
              model: "gemini-4-neon",
              defaultStance: "orchestrate",
            },
          },
        });
        expect(
          yield* f.service
            .resolveStance({
              modelSelection: { instanceId: pi.instanceId, model: "antigravity/gemini-4-neon" },
            })
            .pipe(
              Effect.provideService(HostProcess.Environment, f.environment),
              Effect.provideService(
                ProviderRegistry.ProviderRegistry,
                makeProviderRegistryMock([offlineAntigravity, pi]),
              ),
              Effect.provide(Settings.layerTest({ pooledModelKeys: ["gemini-4-neon"] })),
            ),
        ).toEqual({ stance: "orchestrate", source: "model" });
      }),
  );
  it.effect(
    "Implement refuses writing roles, including retired workers, and admits reading roles",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const thread = {
          modelSelection: { instanceId: codex.instanceId, model: codexModel },
          stanceChoice: { stance: "implement", chosenBy: "owner" },
        } as const;
        for (const role of [
          "implementer",
          "lead",
          "chore-worker",
          "implementation-worker",
          "ui-worker",
          "scout",
          "researcher",
          "browser",
          "ui-verifier",
          "reviewer",
          "advisor",
          "ticket-reviewer",
          "spec-reviewer",
        ]) {
          const task = yield* decodeTaskRequest({ ...request(), role });
          const check = f.service
            .assertDelegationAllowed({ thread, request: task })
            .pipe(Effect.provideService(HostProcess.Environment, f.environment));
          const access = f.manifest.roles[task.role]?.sourceAccess;
          if (access === "scoped-write") {
            const error = yield* check.pipe(Effect.flip);
            expect(error.reason, role).toBe("stance");
            expect(error.message).toContain("stance is implement");
            expect(error.message).toContain("do the work yourself");
            expect(error.message).toContain("switch this thread to Auto or Orchestrate");
          } else yield* check;
        }
      }),
  );
  it.effect(
    "validates a routed model dispatched or failed over onto another account of the same model",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const models = [
          "acct-a/claude-sonnet-5-5",
          "acct-b/claude-sonnet-5-5",
          "acct-overflow/claude-sonnet-5-5",
        ];
        const pi: ServerProvider = {
          ...provider("pi", "pi-test", models),
          models: models.map((slug) => ({
            slug,
            name: "Claude Sonnet 5.5",
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          })),
          usageSlots: [
            {
              accountKey: "acct-a",
              label: "acct-a",
              providerFamily: "claude-subscription",
              usageLimits: {
                checkedAt: "2026-11-24T13:00:00.000Z",
                windows: [
                  {
                    id: "seven_day",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 100,
                    resetsAt: "2026-11-29T11:00:00.000Z",
                  },
                ],
              },
            },
            {
              accountKey: "acct-b",
              label: "acct-b",
              providerFamily: "claude-subscription",
              usageLimits: {
                checkedAt: "2026-11-24T13:00:00.000Z",
                windows: [
                  {
                    id: "seven_day",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 20,
                    resetsAt: "2026-11-29T03:00:00.000Z",
                  },
                ],
              },
            },
          ],
        };
        yield* f.writeManifest({
          ...f.manifest,
          models: {
            ...f.manifest.models,
            "pooled-sonnet": {
              driverKind: ProviderDriverKind.make("pi"),
              model: "acct-a/claude-sonnet-5-5",
            },
          },
          lists: {
            ...f.manifest.lists,
            workhorse: [{ model: "pooled-sonnet" }],
          },
        });
        const routingLayer = Settings.layerTest({
          pooledModelKeys: ["claude-sonnet-5-5"],
          modelRouting: {
            "claude-sonnet-5-5": {
              primary: ["pi-test:acct-a", "pi-test:acct-b"],
              overflow: ["pi-test:acct-overflow"],
              primaryOrder: "soonest",
            },
          },
        });
        const accepted = yield* f
          .prepare({
            providers: [pi],
            selection: { model: "claude-sonnet-5-5" },
          })
          .pipe(Effect.provide(routingLayer));
        expect(accepted.binding.effective.model).toBe("acct-b/claude-sonnet-5-5");
        yield* f.service
          .validate({
            workspacePath: f.workspacePath,
            providers: [pi],
            ceiling: "full-access",
            binding: accepted.binding,
            selection: accepted.binding.effective,
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, f.environment),
            Effect.provide(routingLayer),
          );
        yield* f.service
          .validate({
            workspacePath: f.workspacePath,
            providers: [pi],
            ceiling: "full-access",
            binding: accepted.binding,
            selection: {
              ...accepted.binding.effective,
              model: "acct-overflow/claude-sonnet-5-5",
            },
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, f.environment),
            Effect.provide(routingLayer),
          );
      }),
  );

  it.effect(
    "a block on its account does not revoke a previously created managed conversation",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const availability = yield* AccountAvailability.AccountAvailability;
        const accepted = yield* f.prepare({ providers: [codex] });
        yield* availability.recordFailure({
          account: AccountId.make(codex.instanceId),
          model: pooledModelKeyOf(codex, { slug: codexModel, name: codexModel })!,
          reason: "usage-limit",
          resetAt: "2099-01-01T00:00:00.000Z",
          attemptId: "run:blocked",
        });
        yield* f.service
          .validate({
            workspacePath: f.workspacePath,
            providers: [codex],
            ceiling: "full-access",
            binding: accepted.binding,
            selection: accepted.binding.effective,
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, f.environment),
            Effect.ensuring(availability.clear({ account: AccountId.make(codex.instanceId) })),
          );
      }),
  );

  it.effect("refuses resume when the recorded read-only provider no longer enforces it", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const accepted = yield* f.prepare({
        request: request({ workspacePath: f.workspacePath, readOnly: true }),
      });
      const error = yield* f.service
        .validate({
          workspacePath: f.workspacePath,
          providers: [
            { ...codex, readOnlySourceAccess: undefined },
            { ...claude, readOnlySourceAccess: undefined },
          ],
          ceiling: "full-access",
          binding: accepted.binding,
          selection: accepted.binding.effective,
        })
        .pipe(Effect.provideService(HostProcess.Environment, f.environment), Effect.flip);
      expect(error.reason).toBe("selection");
      expect(error.cause).toMatchObject({
        candidates: expect.arrayContaining([
          expect.objectContaining({ reason: "read-only-unenforced" }),
        ]),
      });
    }),
  );
  it.effect(
    "admits trusted Claude only with destination opt-in and full caller and child access",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const settings = yield* Settings.ServerSettingsService;
        const writer = request({
          workspacePath: f.workspacePath,
          role: "implementer",
          taskClass: "ui",
        });
        const prepare = (overrides: Partial<Parameters<typeof f.prepare>[0]> = {}) =>
          f.prepare({ request: writer, providers: [claude], ...overrides });
        expect((yield* prepare().pipe(Effect.flip)).message).toContain("trusted-claude-disabled");
        yield* settings.updateSettings({ delegation: { allowTrustedClaudeWriters: true } });
        const accepted = yield* prepare();
        expect(accepted.binding).toMatchObject({
          executionRequirement: "trusted-host-allowed",
          executionBoundary: "trusted-host-access",
        });
        yield* f.validate(accepted.binding);
        // Exercise the real launch guard and emitted adapter policy, not only resolution.
        const runtimeLayer = RuntimePolicy.layerFromProjectStore.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
              }),
              Layer.mock(Projects.ProjectStoreV2)({
                get: () => Effect.succeedSome({ workspaceRoot: f.workspacePath } as never),
              }),
              Layer.mock(Providers.ProviderInstanceRegistry)({
                getInstance: () =>
                  Effect.succeed({
                    snapshot: { getSnapshot: Effect.succeed(claude) },
                  } as ProviderInstance),
              }),
            ),
          ),
          Layer.provide(
            ServerConfig.layerTest(f.workspacePath, { prefix: "t3-managed-policy-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* Effect.gen(function* () {
          const runtime = yield* RuntimePolicy.RuntimePolicyV2;
          const projectId = ProjectId.make("trusted-writer-runtime");
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [claude.instanceId]: { enabled: true } } },
            },
          });
          const resolved = yield* runtime.resolve({
            thread: {
              projectId,
              worktreePath: f.workspacePath,
              runtimeMode: "full-access",
              interactionMode: "default",
              agentTask: accepted.binding,
            } as OrchestrationV2AppThread,
            modelSelection: accepted.binding.effective,
          });
          expect(resolved.managedAgent).toBe(true);
          expect(resolved.sandboxPolicy).toEqual({ type: "dangerFullAccess" });
          expect(resolved.cwd).toBe(f.workspacePath);
          // Queued starts and resumes after a restart pass this guard with the recorded
          // binding; revoking the owner opt-in refuses the next one.
          yield* settings.updateSettings({ delegation: { allowTrustedClaudeWriters: false } });
          const revoked = yield* runtime
            .resolve({
              thread: {
                projectId,
                worktreePath: f.workspacePath,
                runtimeMode: "full-access",
                interactionMode: "default",
                agentTask: accepted.binding,
              } as OrchestrationV2AppThread,
              modelSelection: accepted.binding.effective,
            })
            .pipe(Effect.flip);
          expect(revoked.cause).toMatchObject({ _tag: "ManagedAgentError", reason: "selection" });
          yield* settings.updateSettings({ delegation: { allowTrustedClaudeWriters: true } });
        }).pipe(
          Effect.provide(runtimeLayer),
          Effect.provideService(HostProcess.Environment, f.environment),
        );
        for (const overrides of [
          { ceiling: "auto" as const },
          { runtimeMode: "auto-accept-edits" as const },
          { request: { ...writer, executionRequirement: "sandbox-required" as const } },
        ])
          expect((yield* prepare(overrides).pipe(Effect.flip)).reason).toBe("selection");
        yield* settings.updateSettings({
          delegation: { defaultChildRuntimeMode: "approval-required" },
        });
        expect((yield* prepare().pipe(Effect.flip)).reason).toBe("selection");
        // An explicit authorized override uses the existing child mode, not another permission system.
        yield* prepare({ runtimeMode: "full-access" });
        yield* settings.updateSettings({ delegation: { defaultChildRuntimeMode: "inherit" } });
        const {
          executionRequirement: _requirement,
          executionBoundary: _boundary,
          ...legacy
        } = accepted.binding;
        expect((yield* f.validate(legacy).pipe(Effect.flip)).reason).toBe("selection");
        expect(
          (yield* f
            .validate({ ...accepted.binding, executionBoundary: undefined })
            .pipe(Effect.flip)).reason,
        ).toBe("selection");
        // A task accepted inside a workspace sandbox before writers ran on the host resumes there.
        yield* f.validate({ ...accepted.binding, executionBoundary: "workspace-sandbox" });
        yield* settings.updateSettings({ delegation: { allowTrustedClaudeWriters: false } });
        expect((yield* f.validate(accepted.binding).pipe(Effect.flip)).reason).toBe("selection");
        expect(
          (yield* prepare({ recordedBinding: accepted.binding }).pipe(Effect.flip)).reason,
        ).toBe("selection");
      }).pipe(Effect.provide(Settings.layerTest())),
  );

  it.effect(
    "keeps discovery, preparation and preview treatment consistent without widening readers or Codex",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const settings = yield* Settings.ServerSettingsService;
        yield* f.writeManifest({
          ...f.manifest,
          roles: {
            ...f.manifest.roles,
            implementer: {
              ...f.manifest.roles.implementer,
              guidance: "Implement a settled change within the assigned scope.",
            },
          },
        });
        const roles = yield* f.service
          .roles({ ...f.prepareInput, request: { taskClass: "ui" } })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        const ui = roles.roles.find((role) => role.role === "implementer")!;
        expect(ui.executionBoundary).toBe("trusted-host-access");
        expect(ui.executionRequirement).toBe("trusted-host-allowed");
        expect(ui).toMatchObject({
          guidance: "Implement a settled change within the assigned scope.",
          permissionClass: "editor",
        });
        expect(ui).not.toHaveProperty("instructions");
        const selected = yield* f.service
          .roles({ ...f.prepareInput, request: { taskClass: "ui", role: "implementer" } })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        expect(selected.roles).toHaveLength(1);
        expect(selected.roles[0]).toMatchObject({
          role: "implementer",
          instructions: "Original roles/implementer.md\n",
          permissionClass: "editor",
        });
        const writer = yield* f.prepare({
          selection: { instanceId: codex.instanceId, model: codexModel },
        });
        expect(writer.binding.executionBoundary).toBe("trusted-host-access");
        yield* settings.updateSettings({ delegation: { allowTrustedClaudeWriters: false } });
        yield* f.validate(writer.binding);
        // A Codex writer accepted in a workspace sandbox before this default changed still resumes.
        yield* f.validate({ ...writer.binding, executionBoundary: "workspace-sandbox" });
        const fallback = yield* f
          .validate(writer.binding, {
            instanceId: claude.instanceId,
            model: claudeModel,
            options: [{ id: "effort", value: "medium" }],
          })
          .pipe(Effect.flip);
        expect(fallback.reason).toBe("selection");
        const reader = yield* f.prepare({
          request: request({ workspacePath: f.workspacePath, readOnly: true }),
        });
        expect(reader.binding.executionRequirement).toBe("sandbox-required");
        expect(reader.binding.executionBoundary).toBe("read-only");
      }).pipe(
        Effect.provide(Settings.layerTest({ delegation: { allowTrustedClaudeWriters: true } })),
      ),
  );

  it.effect(
    "checks regular hard links on admission and each protected start, while readers can inspect them",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const accepted = yield* f.prepare();
        yield* f.fs.writeFileString(`${f.root}/outside`, "preserve");
        const alias = `${f.workspacePath}/alias`;
        yield* f.fs.link(`${f.root}/outside`, alias);
        const error = yield* f.prepare().pipe(Effect.flip);
        expect(error.reason).toBe("hard-link");
        expect(error.message).toContain(alias);
        expect((yield* f.validate(accepted.binding).pipe(Effect.flip)).reason).toBe("hard-link");
        const deferred = yield* f.prepare({ deferWriterWorkspacePreflight: true });
        expect((yield* f.validate(deferred.binding).pipe(Effect.flip)).reason).toBe("hard-link");
        yield* f.prepare({ request: request({ workspacePath: f.workspacePath, readOnly: true }) });
        // A Spec lead names another project's main checkout but writes in its item's own
        // workspace, which the launch allocates.
        const specLead = {
          workspacePath: null,
          projectRoot: f.workspacePath,
          foreignProject: true,
          allocatesWorkspace: true,
        };
        const lead = yield* f.prepare({
          ...specLead,
          request: request({ role: "lead", workspacePath: f.workspacePath }),
        });
        yield* f.service
          .validate({
            ...specLead,
            providers: [codex, claude],
            ceiling: "full-access",
            binding: lead.binding,
            selection: lead.binding.effective,
          })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));
      }),
  );
  it.effect(
    "enforces read-only runtime authority for an explicit author-model reviewer at the project root",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const accepted = yield* f.prepare({
          workspacePath: null,
          projectRoot: f.workspacePath,
          request: request({
            role: "reviewer",
            workspacePath: f.workspacePath,
            readOnly: true,
            sourceRevision,
            review: changeReview,
            authorModel: codexModel,
          }),
          selection: { model: codexModel },
        });
        const provider = [codex, claude].find(
          (p) => p.instanceId === accepted.binding.effective.instanceId,
        )!;
        const runtimeLayer = RuntimePolicy.layerFromProjectStore.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
              }),
              Layer.mock(Projects.ProjectStoreV2)({
                get: () => Effect.succeedSome({ workspaceRoot: f.workspacePath } as never),
              }),
              Layer.mock(Providers.ProviderInstanceRegistry)({
                getInstance: () =>
                  Effect.succeed({
                    snapshot: { getSnapshot: Effect.succeed(provider) },
                  } as ProviderInstance),
              }),
            ),
          ),
          Layer.provide(
            ServerConfig.layerTest(f.workspacePath, { prefix: "t3-managed-policy-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* Effect.gen(function* () {
          const runtime = yield* RuntimePolicy.RuntimePolicyV2;
          const settings = yield* Settings.ServerSettingsService;
          const projectId = ProjectId.make("root-reader-project");
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [provider.instanceId]: { enabled: true } } },
            },
          });
          const thread = {
            projectId,
            worktreePath: null,
            runtimeMode: "full-access",
            interactionMode: "default",
            agentTask: accepted.binding,
          } as OrchestrationV2AppThread;
          const resolved = yield* runtime.resolve({
            thread,
            modelSelection: accepted.binding.effective,
          });
          expect(resolved.cwd).toBe(f.workspacePath);
          expect(resolved.managedAgent).toBe(true);
          expect(resolved.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: true });
          // The runtime must not turn its resolved cwd into explicit writer authority.
          const denied = yield* runtime
            .resolve({
              thread: {
                ...thread,
                agentTask: { ...accepted.binding, sourceAccess: "scoped-write" },
              },
              modelSelection: accepted.binding.effective,
            })
            .pipe(Effect.flip);
          expect(denied.cause).toMatchObject({ reason: "workspace" });
        }).pipe(
          Effect.provide(runtimeLayer.pipe(Layer.provideMerge(Settings.layerTest()))),
          Effect.provideService(HostProcess.Environment, f.environment),
        );
      }),
  );

  it.effect("allows only read-only lead work at an unbound thread's canonical project root", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const authority = { workspacePath: null, projectRoot: f.workspacePath };
      const input = request({ workspacePath: f.workspacePath, readOnly: true });
      const accepted = yield* f.prepare({ ...authority, request: input });
      expect(accepted.binding.sourceAccess).toBe("read-only");
      expect(accepted.binding.workspacePath).toBe(f.workspacePath);
      yield* f.service
        .validate({
          ...f.prepareInput,
          ...authority,
          binding: accepted.binding,
          selection: accepted.binding.effective,
        })
        .pipe(Effect.provideService(HostProcess.Environment, f.environment));
      for (const invalid of [
        request({ workspacePath: f.workspacePath }),
        request({
          workspacePath: f.workspacePath,
          readOnly: true,
          workspaceAssignment: "isolated",
        }),
        request({ workspacePath: f.root, readOnly: true }),
        request({ workspacePath: `${f.workspacePath}/../workspace`, readOnly: true }),
      ]) {
        expect(
          (yield* f.prepare({ ...authority, request: invalid }).pipe(Effect.flip)).reason,
        ).toBe("workspace");
      }
      const alias = `${f.root}/root-alias`;
      yield* f.fs.symlink(f.workspacePath, alias);
      expect(
        (yield* f
          .prepare({
            workspacePath: null,
            projectRoot: alias,
            request: request({ workspacePath: alias, readOnly: true }),
          })
          .pipe(Effect.flip)).reason,
      ).toBe("workspace");
    }),
  );

  it.effect("requires an exact existing canonical workspace", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      expect((yield* f.prepare({ workspacePath: null }).pipe(Effect.flip)).reason).toBe(
        "workspace",
      );
      expect(
        (yield* f
          .prepare({ request: request({ workspacePath: `${f.workspacePath}/../workspace` }) })
          .pipe(Effect.flip)).reason,
      ).toBe("workspace");
      expect(
        (yield* f
          .prepare({
            workspacePath: `${f.root}/missing`,
            request: request({ workspacePath: `${f.root}/missing` }),
          })
          .pipe(Effect.flip)).reason,
      ).toBe("workspace");
      const alias = `${f.root}/alias`;
      yield* f.fs.symlink(f.workspacePath, alias);
      expect(
        (yield* f
          .prepare({ workspacePath: alias, request: request({ workspacePath: alias }) })
          .pipe(Effect.flip)).reason,
      ).toBe("workspace");
      const result = yield* f.prepare();
      expect(result.binding.workspacePath).toBe(f.workspacePath);
      expect(result.binding.requestFingerprint).toBe(f.prepareInput.requestFingerprint);
    }),
  );

  it.effect(
    "tells a UI or mixed implementer task, and only that, to check its work in a browser",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        for (const taskClass of ["non-ui", "ui", "mixed"] as const) {
          const prepared = yield* f.prepare({
            request: request({ workspacePath: f.workspacePath, taskClass }),
          });
          expect(prepared.binding.role).toBe("implementer");
          expect(prepared.brief.includes(Managed.UI_TASK_INSTRUCTION)).toBe(taskClass !== "non-ui");
        }
      }),
  );

  it.effect(
    "persists original policy and brief bytes across edits without rewriting accepted treatment",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const accepted = yield* f.prepare();
        const store = yield* Store.AgentPolicyStore;
        const original = yield* store.get(accepted.binding.policyHash);
        expect(original.briefs["implementer"].text).toBe(accepted.brief);
        yield* f.fs.writeFileString(
          `${f.policyRoot}/roles/implementer.md`,
          "Revised instructions\n",
        );
        const policy = yield* Policy.AgentPolicyService;
        const changed = yield* policy.snapshot(f.policyRoot);
        expect(changed.hash).not.toBe(accepted.binding.policyHash);
        yield* f.validate(accepted.binding);
        const retained = yield* store.get(accepted.binding.policyHash);
        expect(retained).toEqual(original);
        expect(retained.briefs["implementer"].hash).toBe(accepted.binding.briefHash);
        expect(retained.briefs["implementer"].text).toBe(accepted.brief);
      }),
  );

  it.effect("denies current model and role authority revocation", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const accepted = yield* f.prepare();
      yield* f.writeManifest({
        ...f.manifest,
        models: {
          ...f.manifest.models,
          sol: { ...f.manifest.models.sol!, model: "gpt-replacement-test" },
        },
      });
      expect((yield* f.validate(accepted.binding).pipe(Effect.flip)).reason).toBe("revoked");
      yield* f.writeManifest({
        ...f.manifest,
        roles: {
          ...f.manifest.roles,
          implementer: {
            ...f.manifest.roles["implementer"],
            sourceAccess: "read-only",
          },
        },
      });
      expect((yield* f.validate(accepted.binding).pipe(Effect.flip)).reason).toBe("revoked");
    }),
  );

  it.effect("keeps a retired trial's assigned model and effort for later rounds", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const accepted = yield* f.prepare();
      // Off the implementer's list: only a recorded assignment admits it.
      const assigned = {
        instanceId: codex.instanceId,
        model: "gpt-astra-test",
        options: [{ id: "reasoning", value: "high" }],
      };
      const binding = { ...accepted.binding, assigned, effective: assigned };
      yield* f.validate(binding);
      expect(
        (yield* f.validate(binding, accepted.binding.effective).pipe(Effect.flip)).reason,
      ).toBe("selection");
      expect(
        (yield* f
          .validate(binding, { ...assigned, options: [{ id: "reasoning", value: "medium" }] })
          .pipe(Effect.flip)).reason,
      ).toBe("selection");
    }),
  );

  it.effect("rejects a forbidden effective model and effort before execution", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const accepted = yield* f.prepare();
      expect(
        (yield* f
          .validate(accepted.binding, { ...accepted.binding.effective, model: "gpt-astra-test" })
          .pipe(Effect.flip)).reason,
      ).toBe("selection");
      expect(
        (yield* f
          .validate(accepted.binding, {
            ...accepted.binding.effective,
            options: [{ id: "reasoning", value: "high" }],
          })
          .pipe(Effect.flip)).reason,
      ).toBe("selection");
    }),
  );

  it.effect("records bounded browser tasks on a binding only from the role's policy", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const reviewerRequest = request({
        workspacePath: f.workspacePath,
        role: "reviewer",
        sourceRevision,
        review: changeReview,
      });
      // A request that asks for the grant gets nothing from asking.
      const ungranted = yield* f.prepare({
        request: { ...reviewerRequest, browserTasks: true } as typeof reviewerRequest,
      });
      expect(ungranted.binding.browserTasks).toBeUndefined();

      yield* f.writeManifest({
        ...f.manifest,
        roles: {
          ...f.manifest.roles,
          reviewer: { ...f.manifest.roles.reviewer, browserTasks: true },
        },
      });
      const granted = yield* f.prepare({ request: reviewerRequest });
      expect(granted.binding.browserTasks).toBe(true);
      expect(granted.binding.sourceAccess).toBe("read-only");
      expect(granted.binding.toolProfile).toBe("source-reader");
      // A resumed task keeps what it was bound with, whatever the policy says now.
      const resumed = yield* f.prepare({
        request: reviewerRequest,
        recordedBinding: ungranted.binding,
      });
      expect(resumed.binding.browserTasks).toBeUndefined();
    }),
  );

  it.effect("requires the pinned source revision at preparation and validation", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const reviewerRequest = request({
        workspacePath: f.workspacePath,
        role: "reviewer",
        sourceRevision,
        review: changeReview,
      });
      const accepted = yield* f.prepare({ request: reviewerRequest });
      yield* f.validate(accepted.binding);
      expect(
        (yield* f
          .prepare({ request: { ...reviewerRequest, sourceRevision: "wrong-source" } })
          .pipe(Effect.flip)).reason,
      ).toBe("source");
      const refused = yield* f
        .validate({ ...accepted.binding, sourceRevision: "wrong-source" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("source");
      // The caller learns what to pass, not only that dispatch was refused.
      expect(refused.message).toContain("full commit id");
      expect(refused.message).toContain("jj log -r @");
      expect(refused.message).toContain(
        `Managed agent dispatch refused (source: ${f.workspacePath} is at ${sourceRevision}, not the stated sourceRevision).`,
      );
      expect(refused.message).not.toContain("wrong-source");
      expect(refused.message).not.toContain("The workspace is not at the stated sourceRevision");
    }),
  );

  it.effect("explains unreadable revisions and dirty git checkouts", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const reviewer = request({
        workspacePath: f.workspacePath,
        role: "reviewer",
        sourceRevision,
        review: changeReview,
      });
      const refused = f.prepare({ request: reviewer }).pipe(Effect.flip);
      try {
        workingCopy.stderr = "fatal: cannot resolve HEAD\nadditional diagnostics";
        const unreadable = yield* refused;
        expect(unreadable.message).toContain(
          `Managed agent dispatch refused (source: could not read the revision of ${f.workspacePath}: fatal: cannot resolve HEAD).`,
        );
        expect(unreadable.message).not.toContain("additional diagnostics");
        workingCopy.stderr = "";
        workingCopy.status = " M file.ts\n?? new file.ts\n";
        expect((yield* refused).message).toContain(
          `Managed agent dispatch refused (source: ${f.workspacePath} has uncommitted changes (2 paths, e.g. file.ts)).`,
        );
      } finally {
        workingCopy.stderr = "";
        workingCopy.status = "";
      }
    }),
  );

  it.effect("refuses an abbreviated pin even when it names the jj working copy", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.makeDirectory(`${f.workspacePath}/.jj`);
      const full = "ab".repeat(20);
      const short = full.slice(0, 8);
      const reviewer = request({
        workspacePath: f.workspacePath,
        role: "reviewer",
        sourceRevision: short,
        review: changeReview,
      });
      try {
        workingCopy.output = full;
        diffs[`jj:${short}..@`] = "";
        const refused = yield* f.prepare({ request: reviewer }).pipe(Effect.flip);
        const detail = `Managed agent dispatch refused (source: sourceRevision is abbreviated; state the full commit id (${f.workspacePath}'s working copy is ${full})).`;
        expect(refused.message).toContain(detail);
        workingCopy.output = `${"cd".repeat(20)} ${full}`;
        expect((yield* f.prepare({ request: reviewer }).pipe(Effect.flip)).message).toContain(
          detail,
        );
        workingCopy.output = "cd".repeat(20);
        const unrelated = yield* f.prepare({ request: reviewer }).pipe(Effect.flip);
        expect(unrelated.message).toContain(
          "Managed agent dispatch refused (source: sourceRevision is abbreviated; state the full commit id).",
        );
        expect(unrelated.message).not.toContain(short);
        // resolveSourceRevision expands unambiguous >=7-char prefixes against the working copy.
        workingCopy.output = full;
        expect(yield* f.service.resolveSourceRevision(f.workspacePath, short)).toBe(full);
        workingCopy.output = `${"cd".repeat(20)} ${full}`;
        expect(yield* f.service.resolveSourceRevision(f.workspacePath, short)).toBe(full);
        expect(yield* f.service.resolveSourceRevision(f.workspacePath, full.slice(0, 5))).toBe(
          full.slice(0, 5),
        );
      } finally {
        workingCopy.output = sourceRevision;
        delete diffs[`jj:${short}..@`];
      }
    }),
  );

  it.effect.each(["jj", "git"] as const)(
    "accepts a full %s pin only while the files match",
    (vcs) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        if (vcs === "jj") yield* f.fs.makeDirectory(`${f.workspacePath}/.jj`);
        const stated = "ab".repeat(20);
        const current = "cd".repeat(20);
        const parent = "ef".repeat(20);
        const reviewer = request({
          workspacePath: f.workspacePath,
          role: "reviewer",
          sourceRevision: stated,
          review: changeReview,
        });
        const key = vcs === "jj" ? `jj:${stated}..@` : `${stated}^{commit}..HEAD`;
        try {
          workingCopy.output = vcs === "jj" ? `${current} ${parent}` : current;
          diffs[key] = "";
          const accepted = yield* f.prepare({ request: reviewer });
          yield* f.validate(accepted.binding);
          const binding = { ...accepted.binding, sourceRevision: stated };
          expect(yield* f.service.movedRevision(binding)).toBeUndefined();
          if (vcs === "git") {
            workingCopy.status = " M changed.ts\n";
            const dirty = yield* f.validate(accepted.binding).pipe(Effect.flip);
            expect(dirty.message).toContain("has uncommitted changes (1 path, e.g. changed.ts)");
            workingCopy.status = "";
          }
          diffs[key] = "M different.ts\n";
          const refused = yield* f.validate(accepted.binding).pipe(Effect.flip);
          const checkout = vcs === "jj" ? `${current}, an empty change on ${parent}` : current;
          expect(refused.message).toContain(
            `source: ${f.workspacePath} is at ${checkout}, not the stated sourceRevision`,
          );
          expect(refused.message).not.toContain(stated);
          expect(yield* f.service.movedRevision(binding)).toBe(vcs === "jj" ? parent : current);
          delete diffs[key];
          expect((yield* f.validate(accepted.binding).pipe(Effect.flip)).message).toBe(
            refused.message,
          );
        } finally {
          workingCopy.output = sourceRevision;
          workingCopy.status = "";
          delete diffs[key];
        }
      }),
  );

  it.effect("fails closed with missing destination policy configuration", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const error = yield* f.service
        .prepare(f.prepareInput)
        .pipe(Effect.provideService(HostProcess.Environment, {}), Effect.flip);
      expect(error.reason).toBe("policy");
      expect(error.message).toContain("T3CODE_AGENT_POLICY_ROOT");
    }),
  );
  it.effect("takes the policy root from the environment the desktop patches after startup", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      // A desktop started by launchd learns this value after the server's config snapshot, which
      // still reads as unset here.
      const accepted = yield* f.service
        .prepare(f.prepareInput)
        .pipe(
          Effect.provideService(HostProcess.Environment, f.environment),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
        );
      expect(accepted.binding.role).toBe("implementer");
    }),
  );
  it.effect("reports the policy file and hash a refusal could not read or admit", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.remove(`${f.policyRoot}/roles/policy.json`);
      const unreadable = yield* f.prepare().pipe(Effect.flip);
      expect(unreadable.reason).toBe("policy");
      expect(unreadable.message).toContain("roles/policy.json");
      const hash = "0".repeat(64);
      const unadmitted = yield* f.prepare({ policyHash: hash }).pipe(Effect.flip);
      expect(unadmitted.reason).toBe("policy");
      expect(unadmitted.message).toContain(hash);
    }),
  );
  it.effect("role discovery names the policy file and field it could not load", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const discover = f.service
        .roles({ ...f.prepareInput, request: { taskClass: "non-ui" } })
        .pipe(Effect.provideService(HostProcess.Environment, f.environment), Effect.flip);
      yield* f.writeManifest({ ...f.manifest, revision: "" });
      const invalid = yield* discover;
      expect(invalid.reason).toBe("policy");
      expect(invalid.message).toContain("roles/policy.json");
      expect(invalid.message).toContain('["revision"]');
      yield* f.fs.remove(`${f.policyRoot}/roles/policy.json`);
      const unreadable = yield* discover;
      expect(unreadable.reason).toBe("policy");
      expect(unreadable.message).toContain("roles/policy.json");
    }),
  );
  it.effect("recovers the recorded binding and original brief on retry after policy edits", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const original = yield* f.prepare();
      yield* f.fs.writeFileString(
        `${f.policyRoot}/roles/implementer.md`,
        "Changed after accepted dispatch\n",
      );
      // The binding as persisted, decoded by today's schema, still resumes (T3-532 kept its shape).
      const stored = JSON.parse(JSON.stringify(yield* encodeBinding(original.binding)));
      const recordedBinding = yield* decodeBinding(stored);
      const retry = yield* f.prepare({ recordedBinding });
      expect(retry.binding).toEqual(original.binding);
      expect(retry.brief).toBe(original.brief);
      const current = yield* f.prepare();
      expect(current.binding.policyHash).not.toBe(original.binding.policyHash);
      expect(current.brief).not.toBe(original.brief);
      const conflict = yield* f
        .prepare({ recordedBinding: original.binding, requestFingerprint: "d".repeat(64) })
        .pipe(Effect.flip);
      expect(conflict.reason).toBe("policy");
    }),
  );

  it.effect("rejects tampered source access and tool authority in a durable binding", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const accepted = yield* f.prepare({
        request: request({ workspacePath: f.workspacePath, readOnly: true }),
      });
      yield* f.validate(accepted.binding);
      expect(
        (yield* f.validate({ ...accepted.binding, sourceAccess: "scoped-write" }).pipe(Effect.flip))
          .reason,
      ).toBe("policy");
      expect(
        (yield* f
          .validate({ ...accepted.binding, toolProfile: "implementation" })
          .pipe(Effect.flip)).reason,
      ).toBe("policy");
    }),
  );

  it.effect("keeps a scout's web access when the task asks for read-only", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const brief = "roles/scout.md";
      yield* f.fs.writeFileString(`${f.policyRoot}/${brief}`, "Scout\n");
      yield* f.writeManifest({
        ...f.manifest,
        roles: {
          ...f.manifest.roles,
          scout: {
            list: "fast",
            brief,
            sourceAccess: "read-only",
            toolProfile: "web-research",
            taskClasses: ["non-ui"],
          },
        },
      });
      const accepted = yield* f.prepare({
        request: request({ workspacePath: f.workspacePath, role: "scout", readOnly: true }),
      });
      expect(accepted.binding).toMatchObject({
        sourceAccess: "read-only",
        toolProfile: "web-research",
      });
      yield* f.validate(accepted.binding);
    }),
  );

  it.effect("accepts the empty working copy `jj commit` leaves on top of the pin", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.makeDirectory(`${f.workspacePath}/.jj`);
      const reviewer = request({
        workspacePath: f.workspacePath,
        role: "reviewer",
        sourceRevision,
        review: changeReview,
      });
      const reason = Effect.flip(f.prepare({ request: reviewer })).pipe(
        Effect.map((error) => error.reason),
      );
      try {
        workingCopy.output = `empty-working-copy ${sourceRevision}`;
        yield* f.prepare({ request: reviewer });
        // An empty merge has no single parent to stand for the pin.
        workingCopy.output = `empty-working-copy ${sourceRevision} other-parent`;
        expect(yield* reason).toBe("source");
        // A working copy with its own edits is not the pinned source.
        workingCopy.output = "edited-working-copy";
        expect(yield* reason).toBe("source");
      } finally {
        workingCopy.output = sourceRevision;
      }
    }),
  );

  it.effect("names the commit a pinned task's workspace moved to", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.makeDirectory(`${f.workspacePath}/.jj`);
      const accepted = yield* f.prepare({
        request: request({
          workspacePath: f.workspacePath,
          role: "reviewer",
          sourceRevision,
          review: changeReview,
        }),
      });
      const binding = { ...accepted.binding, sourceRevision };
      try {
        expect(yield* f.service.movedRevision(binding)).toBeUndefined();
        workingCopy.output = `empty-working-copy ${sourceRevision}`;
        expect(yield* f.service.movedRevision(binding)).toBeUndefined();
        workingCopy.output = "empty-working-copy later-commit";
        expect(yield* f.service.movedRevision(binding)).toBe("later-commit");
        workingCopy.output = "edited-working-copy";
        expect(yield* f.service.movedRevision(binding)).toBe("edited-working-copy");
      } finally {
        workingCopy.output = sourceRevision;
      }
    }),
  );

  it.effect("lets a root-bound lead send pinned readers and isolated writers elsewhere", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const store = `${f.root}/repo-store`;
      const otherStore = `${f.root}/other-store`;
      yield* f.fs.makeDirectory(store);
      yield* f.fs.makeDirectory(otherStore);
      const workspace = (name: string, target: string) =>
        Effect.gen(function* () {
          const path = `${f.root}/${name}`;
          yield* f.fs.makeDirectory(`${path}/.jj`, { recursive: true });
          yield* f.fs.writeFileString(`${path}/.jj/repo`, target);
          return path;
        });
      const projectRoot = yield* workspace("main", store);
      const allocated = yield* workspace("allocated", store);
      const foreign = yield* workspace("foreign", otherStore);
      // An unbound thread: no worktree of its own, only the project's main checkout.
      const rootBound = { workspacePath: null, projectRoot, owner: "lead-thread" };
      const reviewer = (path: string) =>
        request({
          workspacePath: path,
          role: "reviewer",
          sourceRevision,
          review: changeReview,
        });
      const refused = (input: Partial<Parameters<typeof f.service.prepare>[0]>) =>
        f.prepare({ ...rootBound, ...input }).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );

      const accepted = yield* f.prepare({ ...rootBound, request: reviewer(allocated) });
      expect(accepted.binding).toMatchObject({
        workspacePath: allocated,
        sourceAccess: "read-only",
      });
      expect(yield* refused({ request: reviewer(foreign) })).toBe("workspace");
      // Another lead's idle workspace is readable; a live writer's is not.
      const writer = {
        threadId: ThreadId.make("occupant-thread"),
        lastRunRequestedAt: null,
        workspacePath: allocated,
        owner: "other-lead",
        workId: "other-work",
        attemptId: "attempt-test",
        writes: true,
        running: false,
      };
      yield* f.prepare({ ...rootBound, request: reviewer(allocated), occupants: [writer] });
      expect(
        yield* refused({ request: reviewer(allocated), occupants: [{ ...writer, running: true }] }),
      ).toBe("workspace");
      // An unpinned reader or a writer sharing the lead's checkout still needs a binding.
      expect(
        yield* refused({ request: request({ workspacePath: allocated, readOnly: true }) }),
      ).toBe("workspace");
      expect(yield* refused({ request: request({ workspacePath: allocated }) })).toBe("workspace");

      // An isolated writer may use an allocated workspace, with the usual ownership checks.
      const isolated = (path: string) =>
        request({ workspacePath: path, workspaceAssignment: "isolated" });
      const helper = yield* f.prepare({ ...rootBound, request: isolated(allocated) });
      expect(helper.binding).toMatchObject({
        workspacePath: allocated,
        workspaceAssignment: "isolated",
        sourceAccess: "scoped-write",
      });
      yield* f.service
        .validate({
          ...f.prepareInput,
          ...rootBound,
          binding: helper.binding,
          selection: helper.binding.effective,
        })
        .pipe(Effect.provideService(HostProcess.Environment, f.environment));
      expect(yield* refused({ request: isolated(projectRoot) })).toBe("workspace");
      expect(yield* refused({ request: isolated(foreign) })).toBe("workspace");
      // A project registered in a subdirectory still owns the checkout containing it.
      const subdirectory = `${projectRoot}/apps/web`;
      yield* f.fs.makeDirectory(subdirectory, { recursive: true });
      expect(yield* refused({ projectRoot: subdirectory, request: isolated(projectRoot) })).toBe(
        "workspace",
      );
      yield* f.prepare({ ...rootBound, projectRoot: subdirectory, request: isolated(allocated) });
      expect(
        yield* refused({ request: isolated(allocated), occupants: [{ ...writer, running: true }] }),
      ).toBe("workspace");
    }),
  );

  it.effect(
    "launches a root-bound lead's explicitly sandboxed writer through the real runtime guard",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const store = `${f.root}/repo-store`;
        yield* f.fs.makeDirectory(store);
        const workspace = (name: string) =>
          Effect.gen(function* () {
            const path = `${f.root}/${name}`;
            yield* f.fs.makeDirectory(`${path}/.jj`, { recursive: true });
            yield* f.fs.writeFileString(`${path}/.jj/repo`, store);
            return path;
          });
        const projectRoot = yield* workspace("main");
        const allocated = yield* workspace("allocated");
        // jj keeps its commits in a git directory the store points at, shared by every workspace.
        const gitDirectory = `${f.root}/git-directory`;
        yield* f.fs.makeDirectory(gitDirectory);
        yield* f.fs.makeDirectory(`${store}/store`);
        yield* f.fs.writeFileString(`${store}/store/git_target`, "../../git-directory\n");
        const accepted = yield* f.prepare({
          workspacePath: null,
          projectRoot,
          owner: "lead-thread",
          request: request({
            workspacePath: allocated,
            workspaceAssignment: "isolated",
            executionRequirement: "sandbox-required",
          }),
        });
        const runtimeLayer = RuntimePolicy.layerFromProjectStore.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
              }),
              Layer.mock(Projects.ProjectStoreV2)({
                get: () => Effect.succeedSome({ workspaceRoot: projectRoot } as never),
              }),
              Layer.mock(Providers.ProviderInstanceRegistry)({
                getInstance: () =>
                  Effect.succeed({
                    snapshot: { getSnapshot: Effect.succeed(codex) },
                  } as ProviderInstance),
              }),
            ),
          ),
          Layer.provide(
            ServerConfig.layerTest(projectRoot, { prefix: "t3-managed-policy-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* Effect.gen(function* () {
          const runtime = yield* RuntimePolicy.RuntimePolicyV2;
          const settings = yield* Settings.ServerSettingsService;
          const projectId = ProjectId.make("isolated-writer-project");
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [codex.instanceId]: { enabled: true } } },
            },
          });
          // The child thread is bound to the helper's own workspace, as the orchestrator creates it.
          const thread = {
            projectId,
            worktreePath: allocated,
            runtimeMode: "full-access",
            interactionMode: "default",
            agentTask: accepted.binding,
          } as OrchestrationV2AppThread;
          const resolved = yield* runtime.resolve({
            thread,
            modelSelection: accepted.binding.effective,
          });
          expect(resolved.managedAgent).toBe(true);
          expect(resolved.cwd).toBe(allocated);
          // It can commit: the sandbox also writes the shared store, its git directory and one
          // temp root of its own outside the workspace.
          expect(resolved.sandboxTempRoot).toMatch(/\/sandbox-tmp\/\d+-[0-9a-f]{16}$/);
          expect(resolved.sandboxPolicy).toMatchObject({
            type: "workspaceWrite",
            writableRoots: [
              allocated,
              yield* f.fs.realPath(store),
              gitDirectory,
              resolved.sandboxTempRoot,
            ],
          });
          // A writer in the lead's own workspace commits there too, so it shares the same roots.
          expect(
            yield* f.service.repositoryRoots({ ...accepted.binding, workspaceAssignment: "lead" }),
          ).toEqual([yield* f.fs.realPath(store), gitDirectory]);
          expect(
            yield* f.service.repositoryRoots({ ...accepted.binding, sourceAccess: "read-only" }),
          ).toEqual([]);
          // A helper bound to the project's main checkout is still refused.
          const main = yield* runtime
            .resolve({
              thread: {
                ...thread,
                worktreePath: projectRoot,
                agentTask: { ...accepted.binding, workspacePath: projectRoot },
              },
              modelSelection: accepted.binding.effective,
            })
            .pipe(Effect.flip);
          expect(main.cause).toMatchObject({ reason: "workspace" });
        }).pipe(
          Effect.provide(runtimeLayer.pipe(Layer.provideMerge(Settings.layerTest()))),
          Effect.provideService(HostProcess.Environment, f.environment),
        );
      }),
  );

  it.effect("binds an isolated helper only to a separate workspace of the lead's repository", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      // jj workspaces point at a shared repository store through `.jj/repo`.
      const store = `${f.root}/repo-store`;
      const otherStore = `${f.root}/other-store`;
      yield* f.fs.makeDirectory(store);
      yield* f.fs.makeDirectory(otherStore);
      const workspace = (name: string, target: string) =>
        Effect.gen(function* () {
          const path = `${f.root}/${name}`;
          yield* f.fs.makeDirectory(`${path}/.jj`, { recursive: true });
          yield* f.fs.writeFileString(`${path}/.jj/repo`, target);
          return path;
        });
      const lead = yield* workspace("lead", store);
      const helper = yield* workspace("helper", store);
      // The project's main checkout is a workspace of the same repository.
      yield* f.fs.makeDirectory(`${f.workspacePath}/.jj`);
      yield* f.fs.writeFileString(`${f.workspacePath}/.jj/repo`, store);
      const foreign = yield* workspace("foreign", otherStore);
      const nested = `${helper}/packages`;
      yield* f.fs.makeDirectory(nested);
      const isolated = (path: string, overrides: Partial<ReturnType<typeof request>> = {}) =>
        request({ workspacePath: path, workspaceAssignment: "isolated", ...overrides });
      const refused = (input: Partial<Parameters<typeof f.service.prepare>[0]>) =>
        f
          .prepare({
            workspacePath: lead,
            projectRoot: f.workspacePath,
            owner: "lead-thread",
            ...input,
          })
          .pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          );

      const accepted = yield* f.prepare({
        workspacePath: lead,
        projectRoot: f.workspacePath,
        owner: "lead-thread",
        request: isolated(helper),
      });
      expect(accepted.binding).toMatchObject({
        workspacePath: helper,
        workspaceAssignment: "isolated",
        sourceAccess: "scoped-write",
      });
      // Not the lead's own checkout, the main checkout, a subdirectory or another repository.
      expect(yield* refused({ request: isolated(lead) })).toBe("workspace");
      expect(yield* refused({ request: isolated(f.workspacePath) })).toBe("workspace");
      expect(yield* refused({ request: isolated(nested) })).toBe("workspace");
      expect(yield* refused({ request: isolated(foreign) })).toBe("workspace");
      // Without the explicit assignment a different path is still a wrong lead workspace.
      expect(yield* refused({ request: request({ workspacePath: helper }) })).toBe("workspace");

      // One writer at a time; a retry of the same work is not a second writer.
      const writer = {
        threadId: ThreadId.make("occupant-thread"),
        lastRunRequestedAt: null,
        workspacePath: helper,
        owner: "lead-thread",
        workId: "other-work",
        attemptId: "attempt-test",
        writes: true,
        running: true,
      };
      expect(yield* refused({ request: isolated(helper), occupants: [writer] })).toBe("workspace");
      yield* f.prepare({
        workspacePath: lead,
        owner: "lead-thread",
        request: isolated(helper),
        occupants: [{ ...writer, workId: "work-test" }],
      });
      // A new attempt of the same work waits for the previous writer to stop.
      expect(
        yield* refused({
          request: isolated(helper, { attemptId: "attempt-2" }),
          occupants: [{ ...writer, workId: "work-test" }],
        }),
      ).toBe("workspace");
      // Another lead's live thread holds the workspace, reader or writer.
      expect(
        yield* refused({
          request: isolated(helper),
          occupants: [{ ...writer, owner: "other-lead", writes: false }],
        }),
      ).toBe("workspace");
      // Its idle threads do not: SlipJay may have reassigned the workspace since.
      yield* f.prepare({
        workspacePath: lead,
        owner: "lead-thread",
        request: isolated(helper),
        occupants: [{ ...writer, owner: "other-lead", running: false }],
      });
      // This lead's own finished helper workspace can take its next task.
      yield* f.prepare({
        workspacePath: lead,
        owner: "lead-thread",
        request: isolated(helper),
        occupants: [{ ...writer, running: false }],
      });
      // A pinned read-only view tolerates other readers but not a live writer.
      const reviewer = isolated(helper, {
        role: "reviewer",
        sourceRevision,
        review: changeReview,
      });
      yield* f.prepare({
        workspacePath: lead,
        owner: "lead-thread",
        request: reviewer,
        occupants: [{ ...writer, writes: false }],
      });
      expect(yield* refused({ request: reviewer, occupants: [writer] })).toBe("workspace");
      // SlipJay released the lead's workspace while the lead still works from it: the
      // project, not the emptied folder, decides which repository a pinned reader may read.
      const released = `${f.root}/released`;
      yield* f.fs.makeDirectory(released);
      const pinnedReviewer = request({
        workspacePath: helper,
        role: "reviewer",
        sourceRevision,
        review: changeReview,
      });
      yield* f.prepare({
        workspacePath: released,
        projectRoot: f.workspacePath,
        owner: "lead-thread",
        request: pinnedReviewer,
      });
      // A refusal names the rule that failed.
      const foreignReview = yield* f
        .prepare({
          workspacePath: released,
          projectRoot: f.workspacePath,
          owner: "lead-thread",
          request: { ...pinnedReviewer, workspacePath: foreign },
        })
        .pipe(Effect.flip);
      expect(foreignReview.message).toBe(
        `Managed agent dispatch refused (workspace: ${foreign} is not a checkout of the project's repository).`,
      );
      // The lead is always a live writer in its own checkout, and may still read it pinned.
      const leadThread = { ...writer, workspacePath: lead, workId: null, attemptId: null };
      yield* f.prepare({
        workspacePath: lead,
        owner: "lead-thread",
        request: request({ workspacePath: lead, role: "advisor", readOnly: true, sourceRevision }),
        occupants: [leadThread],
      });

      // Validation re-checks against the lead it was accepted under.
      yield* f.service
        .validate({
          workspacePath: lead,
          providers: [codex, claude],
          ceiling: "full-access",
          binding: accepted.binding,
          selection: accepted.binding.effective,
        })
        .pipe(Effect.provideService(HostProcess.Environment, f.environment));
      expect(
        (yield* f.service
          .validate({
            workspacePath: foreign,
            providers: [codex, claude],
            ceiling: "full-access",
            binding: accepted.binding,
            selection: accepted.binding.effective,
          })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment), Effect.flip)).reason,
      ).toBe("workspace");
    }),
  );

  it.effect("keeps a follow-up in its task's workspace after the lead moves", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const store = `${f.root}/repo-store`;
      yield* f.fs.makeDirectory(store);
      const workspace = (name: string) =>
        Effect.gen(function* () {
          const path = `${f.root}/${name}`;
          yield* f.fs.makeDirectory(`${path}/.jj`, { recursive: true });
          yield* f.fs.writeFileString(`${path}/.jj/repo`, store);
          return path;
        });
      const assigned = yield* workspace("assigned");
      const moved = yield* workspace("moved");
      const accepted = yield* f.prepare({
        workspacePath: assigned,
        request: request({ role: "lead", workspacePath: assigned }),
      });
      const validate = (binding: AgentTaskBinding, retainsWorkspace?: boolean) =>
        f.service
          .validate({
            workspacePath: moved,
            providers: [codex, claude],
            ceiling: "full-access",
            binding,
            selection: binding.effective,
            ...(retainsWorkspace === true ? { retainsWorkspace: true } : {}),
          })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));

      // A new dispatch sharing the lead's workspace still follows the lead.
      expect((yield* validate(accepted.binding).pipe(Effect.flip)).reason).toBe("workspace");
      yield* validate(accepted.binding, true);
      // A released workspace is the turn start's to restore, but never a leaf's.
      yield* f.fs.remove(assigned, { recursive: true });
      yield* validate(accepted.binding, true);
      expect(
        (yield* validate({ ...accepted.binding, role: "advisor" }, true).pipe(Effect.flip)).reason,
      ).toBe("workspace");
    }),
  );

  it.effect("keeps the source a finished isolated writer handed back", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const lead = yield* f.prepare();
      const run = (runId: string) => ({
        threadId: ThreadId.make("helper-thread"),
        runId: RunId.make(runId),
      });
      yield* f.service.recordHandoff(lead.binding, run("run-1"));
      expect(yield* f.service.handoff(lead.binding, run("run-1"))).toBeUndefined();
      const isolated = { ...lead.binding, workspaceAssignment: "isolated" as const };
      const finished = {
        workspacePath: f.workspacePath,
        revision: sourceRevision,
        quiescent: true,
      };
      yield* f.service.recordHandoff(isolated, run("run-1"));
      // Later work in the workspace, or a repeated finalisation, does not change the record.
      workingCopy.output = "later-commit";
      yield* f.service.recordHandoff(isolated, run("run-1"));
      expect(yield* f.service.handoff(isolated, run("run-1"))).toEqual(finished);
      // A run that recorded nothing has no revision; status never reads the live workspace.
      expect(yield* f.service.handoff(isolated, run("run-0"))).toEqual({
        workspacePath: f.workspacePath,
        revision: null,
        quiescent: false,
      });
      workingCopy.output = sourceRevision;
      expect(
        yield* f.service.handoff({ ...isolated, sourceAccess: "read-only" }, run("run-1")),
      ).toBeUndefined();
    }),
  );

  it.effect("discovers the reviewer as a change review unless another scope is asked", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.writeManifest({
        ...f.manifest,
        roles: {
          ...f.manifest.roles,
          reviewer: { ...f.manifest.roles.reviewer, list: "advisor" },
        },
      });
      const reviewer = (reviewScope?: "change" | "spec") =>
        f.service
          .roles({
            providers: [codex, claude],
            ceiling: "full-access",
            request: {
              taskClass: "non-ui",
              sourceRevision,
              ...(reviewScope === undefined ? {} : { reviewScope }),
            },
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, f.environment),
            Effect.map((result) => result.roles.find((role) => role.role === "reviewer")!),
          );
      expect((yield* reviewer()).selection).toBeNull();
      expect((yield* reviewer("change")).selection).toBeNull();
      expect((yield* reviewer("spec")).selection).toBeNull();
      expect((yield* reviewer("spec")).refusal).toContain("choose a model");
      // Without a source pin a review cannot start, but its models still show whether they can.
      const unpinned = yield* f.service
        .roles({
          providers: [codex, claude],
          ceiling: "full-access",
          request: { taskClass: "non-ui" },
        })
        .pipe(
          Effect.provideService(HostProcess.Environment, f.environment),
          Effect.map((result) => result.roles.find((role) => role.role === "reviewer")!),
        );
      expect(unpinned.refusal).toBe("source-pin-required");
      expect(unpinned.models.map((model) => model.available)).toEqual(
        (yield* reviewer()).models.map((model) => model.available),
      );
      expect(unpinned.models.some((model) => model.available)).toBe(true);
      // Discovery names the permission class, and a tool profile only for the narrow web readers.
      expect((yield* reviewer()).permissionClass).toBe("read-only");
      expect((yield* reviewer()).toolProfile).toBeUndefined();
    }),
  );

  it.effect(
    "discovery lists a role's models, and names a model only when no account can serve it",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const availability = yield* AccountAvailability.AccountAvailability;
        const sol = { ...f.manifest.models.sol!, note: "Careful coder" };
        yield* f.writeManifest({ ...f.manifest, models: { ...f.manifest.models, sol } });
        const skippedKey = pooledModelKeyOf(claude, { slug: claudeModel, name: claudeModel })!;
        yield* availability.recordFailure({
          account: AccountId.make(claude.instanceId),
          model: skippedKey,
          reason: "usage-limit",
          resetAt: "2099-01-01T00:00:00.000Z",
          attemptId: "run:limited",
        });
        const discovered = yield* f.service
          .roles({
            providers: [codex, claude],
            ceiling: "full-access",
            request: { taskClass: "non-ui", sourceRevision },
          })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        const reviewer = discovered.roles.find((role) => role.role === "reviewer")!;
        expect(reviewer.selection).toBeNull();
        expect(reviewer.refusal).toContain("choose a model");
        // Its one account is out, so the model is reported once, with when it returns.
        expect(reviewer.usageLimited).toEqual([
          {
            alias: "sonnet",
            model: claudeModel,
            reason: "usage-limited",
            until: "2099-01-01T00:00:00.000Z",
          },
        ]);
        // Every listed model in list order, with its note and whether it can start now.
        expect(reviewer.models).toEqual([
          {
            model: claudeModel,
            effort: "medium",
            available: false,
            returnsAt: "2099-01-01T00:00:00.000Z",
          },
          { model: codexModel, effort: "medium", note: "Careful coder", available: true },
        ]);
        const omitted = yield* f
          .prepare({
            requireExplicitSelection: true,
            request: request({ role: "implementer", workspacePath: f.workspacePath }),
          })
          .pipe(Effect.flip);
        expect(omitted.reason).toBe("selection");
        expect(omitted.message).toContain("choose a model");
        // A choice that must start now, such as a Champion replay, skips the exhausted account.
        const ranked = yield* f.service
          .ranked({
            providers: [codex, claude],
            ceiling: "full-access",
            request: { taskClass: "non-ui", sourceRevision },
            role: "reviewer",
          })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        expect(ranked.map((selection) => selection.model)).toEqual([codexModel]);
        // A named model's standing: on the list, off it on a reason, or unable to start now.
        const standing = (
          model: string,
          providers = [codex, claude],
          options?: ModelSelection["options"],
        ) =>
          f.service
            .startable({
              providers,
              ceiling: "full-access",
              request: { taskClass: "non-ui", sourceRevision },
              role: "reviewer",
              selection: {
                instanceId: codex.instanceId,
                model,
                ...(options === undefined ? {} : { options }),
              },
              offPolicyReason: "A Champion's own replay model.",
            })
            .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        expect(yield* standing(codexModel)).toBe("listed");
        expect(yield* standing("gpt-astra-test")).toBe("off-list");
        // An effort the role does not list is refused, though the account itself could start.
        expect(
          yield* standing(codexModel, [codex, claude], [{ id: "reasoning", value: "high" }]),
        ).toBeUndefined();
        const signedOut = { ...codex, auth: { ...codex.auth, status: "unauthenticated" as const } };
        expect(yield* standing("gpt-astra-test", [signedOut, claude])).toBeUndefined();
        expect(yield* standing(codexModel, [signedOut, claude])).toBeUndefined();
        yield* availability.clear({ account: AccountId.make(claude.instanceId) });
        const unlimited = yield* f.service
          .roles({
            providers: [codex, claude],
            ceiling: "full-access",
            request: { taskClass: "non-ui", sourceRevision },
          })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        expect(
          unlimited.roles.find((role) => role.role === "reviewer")!.usageLimited,
        ).toBeUndefined();
      }).pipe(Effect.provide(Settings.layerTest())),
  );

  it.effect(
    "defaults browser tasks to integrated without probing Phi and preserves the selection on retry/resume",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const settings = yield* Settings.ServerSettingsService;
        const discover = () =>
          f.service
            .roles({
              providers: [codex, claude],
              ceiling: "full-access",
              request: { taskClass: "ui" },
            })
            .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        const found = yield* discover();
        for (const role of ["browser", "ui-verifier"] as const)
          expect(found.roles.find((entry) => entry.role === role)?.refusal).toBeNull();
        const accepted = yield* f.prepare({
          request: request({
            role: "ui-verifier",
            taskClass: "ui",
            workspacePath: f.workspacePath,
          }),
        });
        expect(accepted.binding.browser).toEqual({ backend: "integrated" });
        yield* f.validate(accepted.binding);
        const retry = yield* f.prepare({
          request: request({
            role: "ui-verifier",
            taskClass: "ui",
            workspacePath: f.workspacePath,
            browser: { backend: "phi" },
          }),
          recordedBinding: accepted.binding,
        });
        expect(retry.binding.browser).toEqual({ backend: "integrated" });
        yield* settings.updateSettings({
          agentBrowserBackends: { enabled: ["phi"], default: "phi" },
        });
        expect((yield* discover()).roles.find((entry) => entry.role === "browser")?.refusal).toBe(
          "integrated-disabled",
        );
        expect((yield* f.validate(accepted.binding).pipe(Effect.flip)).message).toContain(
          "integrated-disabled",
        );
      }).pipe(Effect.provide(Settings.layerTest())),
  );

  it.effect("starts a Phi role only on a checked route, and says which check refused it", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const settings = yield* Settings.ServerSettingsService;
      const probes: Array<boolean> = [];
      let availability: PhiBrowser.PhiAvailability = "available";
      const phi = PhiBrowser.PhiBrowser.of({
        hasTab: () => Effect.succeed(false),
        invoke: () => Effect.die("unused"),
        list: () => Effect.succeed([]),
        releaseSession: () => Effect.void,
        availability: ({ probe }) =>
          Effect.sync(() => {
            probes.push(probe);
            return availability;
          }),
      });
      const browserRequest = request({
        role: "browser",
        taskClass: "ui",
        readOnly: false,
        browser: { backend: "phi" },
      });
      const discover = f.service
        .roles({
          providers: [codex, claude],
          ceiling: "full-access",
          request: { taskClass: "ui", browser: { backend: "phi" } },
        })
        .pipe(
          Effect.provideService(HostProcess.Environment, f.environment),
          Effect.provideService(PhiBrowser.PhiBrowser, phi),
          Effect.map((result) => result.roles.find((entry) => entry.role === "browser")!),
        );
      const launch = () =>
        f
          .prepare({
            request: { ...browserRequest, workspacePath: f.workspacePath },
            providers: [codex, claude],
          })
          .pipe(Effect.provideService(PhiBrowser.PhiBrowser, phi));

      // Phi is off by default, and an owner's access switch beats every other setting.
      expect((yield* discover).refusal).toBe("phi-disabled");
      yield* settings.updateSettings({
        agentBrowserBackends: { enabled: ["phi", "integrated"], default: "integrated" },
        enableAgentBrowserAccess: false,
      });
      expect((yield* discover).refusal).toBe("browser-access-off");
      expect((yield* launch().pipe(Effect.flip)).message).toContain("browser-access-off");
      yield* settings.updateSettings({ enableAgentBrowserAccess: true });

      availability = "skill-missing";
      expect((yield* discover).refusal).toBe("phi-skill-missing");
      availability = "unreachable";
      expect((yield* discover).refusal).toBe("phi-unreachable");
      expect((yield* launch().pipe(Effect.flip)).message).toContain("phi-unreachable");

      // The general default is integrated, yet the role is admitted for Phi alone.
      availability = "available";
      probes.length = 0;
      const found = yield* discover;
      expect(found.refusal).toBeNull();
      expect(found.selection?.model).toBe("claude-haiku-test");
      const accepted = yield* launch();
      expect(accepted.binding.toolProfile).toBe("phi");
      // Discovery (browser and ui-verifier) reads the last answer; only a launch asks Phi now.
      expect(probes).toEqual([false, false, true]);

      // A browser role already writes nothing, so a read-only request keeps its browser.
      const readOnlyVerifier = yield* f
        .prepare({
          request: {
            ...request({
              role: "ui-verifier",
              taskClass: "ui",
              readOnly: true,
              browser: { backend: "phi" },
            }),
            workspacePath: f.workspacePath,
          },
          providers: [codex, claude],
        })
        .pipe(Effect.provideService(PhiBrowser.PhiBrowser, phi));
      expect(readOnlyVerifier.binding.toolProfile).toBe("phi");

      // A running task is not stranded by a brief outage: resuming never probes or refuses.
      availability = "unreachable";
      probes.length = 0;
      yield* f.validate(accepted.binding).pipe(Effect.provideService(PhiBrowser.PhiBrowser, phi));
      expect(probes).toEqual([]);
    }).pipe(Effect.provide(Settings.layerTest())),
  );

  it.effect(
    "starts and resumes a UI worker from a saved Phi-writer policy with bounded browser tasks and no Phi",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const phi = PhiBrowser.PhiBrowser.of({
          hasTab: () => Effect.succeed(false),
          invoke: () => Effect.die("unused"),
          list: () => Effect.succeed([]),
          releaseSession: () => Effect.void,
          availability: () => Effect.die("A UI worker never asks Phi"),
        });
        yield* f.fs.writeFileString(
          `${f.policyRoot}/roles/policy.json`,
          JSON.stringify({
            ...f.manifest,
            roles: {
              ...f.manifest.roles,
              implementer: { ...f.manifest.roles.implementer, toolProfile: "implementation-phi" },
            },
          }),
        );
        const settings = yield* Settings.ServerSettingsService;
        yield* settings.updateSettings({ delegation: { allowTrustedClaudeWriters: true } });
        const launch = (readOnly: boolean) =>
          f
            .prepare({
              request: {
                ...request({ role: "implementer", taskClass: "ui", readOnly }),
                workspacePath: f.workspacePath,
              },
            })
            .pipe(Effect.provideService(PhiBrowser.PhiBrowser, phi));
        const writer = yield* launch(false);
        expect(writer.binding).toMatchObject({
          sourceAccess: "scoped-write",
          toolProfile: "implementation",
          browserTasks: true,
        });
        expect(writer.brief).not.toContain("Phi");
        expect((yield* launch(true)).binding).toMatchObject({
          sourceAccess: "read-only",
          toolProfile: "source-reader",
          browserTasks: true,
        });
        // A UI worker bound while its profile drove Phi, even one that selected Phi, resumes as
        // an implementer the same way.
        const stored = yield* decodeBinding({
          ...(yield* encodeBinding(writer.binding)),
          role: "ui-worker",
          toolProfile: "implementation-phi",
          browserTasks: undefined,
          browser: { backend: "phi" },
        }).pipe(Effect.orDie);
        yield* f.validate(stored).pipe(Effect.provideService(PhiBrowser.PhiBrowser, phi));
        const resumed = yield* f
          .prepare({
            request: request({
              role: "implementer",
              taskClass: "ui",
              workspacePath: f.workspacePath,
            }),
            recordedBinding: stored,
          })
          .pipe(Effect.provideService(PhiBrowser.PhiBrowser, phi));
        expect(resumed.binding).toMatchObject({
          toolProfile: "implementation",
          browserTasks: true,
        });
      }).pipe(Effect.provide(Settings.layerTest())),
  );

  it.effect(
    "lists no ui-verifier once the policy drops it, and still resumes one bound before",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const settings = yield* Settings.ServerSettingsService;
        yield* settings.updateSettings({
          agentBrowserBackends: { enabled: ["integrated"], default: "integrated" },
        });
        const verifier = yield* f.prepare({
          request: request({
            role: "ui-verifier",
            taskClass: "ui",
            readOnly: true,
            workspacePath: f.workspacePath,
          }),
        });
        const { "ui-verifier": _retired, ...roles } = f.manifest.roles;
        yield* f.writeManifest({ ...f.manifest, roles });
        const discovered = yield* f.service
          .roles({
            providers: [codex, claude],
            ceiling: "full-access",
            request: { taskClass: "ui" },
          })
          .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        expect(discovered.roles.map((role) => role.role)).not.toContain("ui-verifier");
        expect(discovered.roles.find((role) => role.role === "browser")?.refusal).toBeNull();
        const refused = yield* f
          .prepare({
            request: request({
              role: "ui-verifier",
              taskClass: "ui",
              readOnly: true,
              workspacePath: f.workspacePath,
            }),
          })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("selection");
        expect(refused.cause).toMatchObject({ reason: "role-not-configured" });
        // The task bound before keeps its own policy snapshot.
        yield* f.validate(verifier.binding);
        const resumed = yield* f.prepare({
          request: request({
            role: "ui-verifier",
            taskClass: "ui",
            readOnly: true,
            workspacePath: f.workspacePath,
          }),
          recordedBinding: verifier.binding,
        });
        expect(resumed.binding.role).toBe("ui-verifier");
      }).pipe(Effect.provide(Settings.layerTest())),
  );

  it.effect("discovers each role under a requested model, as a launch would resolve it", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const roles = (model: string, role: AgentTaskRequest["role"] = "advisor") =>
        f.service
          .roles({
            providers: [codex, claude],
            ceiling: "full-access",
            request: {
              taskClass: "non-ui",
              readOnly: true,
              sourceRevision: "reviewed-commit",
              authorModel: codexModel,
            },
            selection: { model },
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, f.environment),
            Effect.map((result) => result.roles.find((entry) => entry.role === role)!),
          );
      expect((yield* roles("gpt-astra-test")).selection?.model).toBe("gpt-astra-test");
      const outside = yield* roles(claudeModel);
      expect(outside.selection).toBeNull();
      expect(outside.refusal).toContain(
        "selection-denied: claude-sonnet-test is not eligible for advisor",
      );
      // Model identity is a preference; an explicit eligible author-model choice is allowed.
      const reviewer = yield* roles(codexModel, "reviewer");
      expect(reviewer.refusal).toBeNull();
      const accepted = yield* f.prepare({
        request: request({
          role: "reviewer",
          workspacePath: f.workspacePath,
          sourceRevision,
          review: changeReview,
          authorModel: codexModel,
          readOnly: true,
        }),
        selection: { model: codexModel },
      });
      expect(accepted.binding).toMatchObject({
        authorModel: codexModel,
        sourceAccess: "read-only",
        toolProfile: "source-reader",
        requested: reviewer.selection,
        assigned: null,
        effective: reviewer.selection,
      });
      yield* f.validate(accepted.binding);
      expect(
        (yield* f.validate({ ...accepted.binding, sourceRevision: "wrong-pin" }).pipe(Effect.flip))
          .reason,
      ).toBe("source");
      expect(
        (yield* f.validate({ ...accepted.binding, workspacePath: f.root }).pipe(Effect.flip))
          .reason,
      ).toBe("workspace");
      expect((yield* roles(claudeModel, "reviewer")).selection?.model).toBe(claudeModel);
      // A launch names why the choice was refused.
      const refused = yield* f.prepare({ selection: { model: claudeModel } }).pipe(Effect.flip);
      expect(refused.message).toContain("selection-denied");
    }),
  );

  it.effect.each(["advisor", "scout"] as const)(
    "lets a %s follow-up in a repository state a revision or omit it",
    (role) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const brief = "roles/scout.md";
        yield* f.fs.writeFileString(`${f.policyRoot}/${brief}`, "Scout\n");
        yield* f.writeManifest({
          ...f.manifest,
          roles: {
            ...f.manifest.roles,
            scout: { ...f.manifest.roles.advisor!, brief },
          },
        });
        yield* f.fs.makeDirectory(`${f.workspacePath}/.jj/repo`, { recursive: true });
        const consultant = (yield* f.prepare({
          request: request({ role, workspacePath: f.workspacePath, readOnly: true }),
        })).binding;
        const followup = (binding: typeof consultant) =>
          f.service
            .validate({
              workspacePath: f.workspacePath,
              providers: [codex, claude],
              ceiling: "full-access",
              binding,
              selection: consultant.effective,
            })
            .pipe(Effect.provideService(HostProcess.Environment, f.environment));
        yield* followup(consultant);
        yield* followup({ ...consultant, sourceRevision });
        // A stated revision is still checked against the workspace.
        expect(
          (yield* followup({ ...consultant, sourceRevision: "other-commit" }).pipe(Effect.flip))
            .reason,
        ).toBe("source");
      }),
  );

  it.effect("does not infer an ordinary choice from the caller's model", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const advisorFor = (callerModel: string) =>
        f.service
          .roles({
            providers: [codex, claude],
            ceiling: "full-access",
            request: { taskClass: "non-ui" },
            callerModel,
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, f.environment),
            Effect.map((result) => result.roles.find((role) => role.role === "advisor")!),
          );
      expect((yield* advisorFor("claude-opus-test")).selection).toBeNull();
      expect((yield* advisorFor(claudeModel)).selection).toBeNull();
    }),
  );
  it.effect("records an earlier review's change against a new base only when the diffs match", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const source = "b7fb".repeat(10);
      const recordedKey = `56520000565..${source}`;
      workingCopy.output = source;
      const prior = {
        workId: "review-1",
        sourceRevision: "42da00004242",
        baseRevision: "bd7100001bd7",
      };
      const recording = (priorReview = prior) =>
        request({
          workspacePath: f.workspacePath,
          role: "reviewer",
          readOnly: true,
          sourceRevision: source,
          review: { ...changeReview, baseRevision: "56520000565", priorReview },
        });
      const refusal = (priorReview?: typeof prior) =>
        f.prepare({ request: recording(priorReview) }).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      // Neither diff can be read: the claim of equivalence is refused, never assumed.
      expect(yield* refusal()).toContain("could not be read");
      diffs["bd7100001bd7..42da00004242"] = "+one\n";
      diffs[recordedKey] = "+two\n";
      expect(yield* refusal()).toContain("differ beyond line positions");
      expect(yield* refusal({ ...prior, baseRevision: "not a commit" })).toContain("hex");
      // Whitespace is behaviour in some files, so a whitespace-only difference is not equal.
      diffs["bd7100001bd7..42da00004242"] = "@@ -1,2 +1,2 @@ fn\n+ one\n";
      diffs[recordedKey] = "@@ -9,2 +9,2 @@ fn\n+one\n";
      expect(yield* refusal()).toContain("differ beyond line positions");
      // Blob ids and hunk positions follow the base, so they do not count.
      diffs[recordedKey] = "index 1..2 100644\n@@ -9,2 +9,2 @@ fn\n+ one\n";
      yield* f.prepare({ request: recording() });
      workingCopy.output = sourceRevision;
      for (const key of Object.keys(diffs)) delete diffs[key];
    }),
  );
  it.effect("uses Jujutsu's Git-format diff for a non-colocated checkout", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const source = "b7fb".repeat(10);
      const base = "56520000565";
      const prior = {
        workId: "review-1",
        sourceRevision: "42da00004242",
        baseRevision: "bd7100001bd7",
      };
      const recording = request({
        workspacePath: f.workspacePath,
        role: "reviewer",
        readOnly: true,
        sourceRevision: source,
        review: { ...changeReview, baseRevision: base, priorReview: prior },
      });
      const earlierKey = `jj:${prior.baseRevision}..${prior.sourceRevision}`;
      const recordedKey = `jj:${base}..${source}`;
      yield* f.fs.makeDirectory(`${f.workspacePath}/.jj`, { recursive: true });
      try {
        workingCopy.output = source;
        for (const summary of ["Binary files differ", "Binary files a/file and b/file differ"]) {
          diffs[earlierKey] = `diff --git a/file b/file\nindex old..old2 100644\n${summary}\n`;
          diffs[recordedKey] = `diff --git a/file b/file\nindex new..new2 100644\n${summary}\n`;
          const binaryError = yield* f.prepare({ request: recording }).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
          expect(binaryError).toContain("could not be read");
        }
        diffs[earlierKey] =
          "diff --git a/file b/file\nindex old..old2 100644\n@@ -1,2 +1,2 @@\n+same\n";
        diffs[recordedKey] =
          "diff --git a/file b/file\nindex new..new2 100644\n@@ -9,2 +9,2 @@\n+same\n";
        yield* f.prepare({ request: recording });
      } finally {
        workingCopy.output = sourceRevision;
        delete diffs[earlierKey];
        delete diffs[recordedKey];
      }
    }),
  );

  const astra = provider("codex", "codex-astra", ["gpt-astra-test"]);
  const recoveryContext = {
    projectId: ProjectId.make("project-recovery"),
    taskClass: "non-ui" as const,
    ceiling: "full-access" as const,
  };
  const blockedThread = ThreadId.make("thread-blocked");
  const withLive = <A, E, R>(
    environment: Record<string, string>,
    live: { providers: ReadonlyArray<ServerProvider>; reads: number },
    effect: Effect.Effect<A, E, R>,
  ) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, environment),
      Effect.provideService(ProviderRegistry.ProviderRegistry, {
        ...makeProviderRegistryMock(),
        getProviders: Effect.sync(() => {
          live.reads++;
          return live.providers;
        }),
      }),
    );

  it.effect("tells a thread once when each blocked role recovers", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const live = { providers: [] as ReadonlyArray<ServerProvider>, reads: 0 };
      const recovered = () =>
        withLive(f.environment, live, f.service.recoveredRoles(blockedThread));
      yield* f.service.observeRoleAvailability({
        threadId: blockedThread,
        context: recoveryContext,
        roles: [
          { role: "advisor", available: false },
          { role: "implementer", available: false },
          { role: "lead", available: false },
        ],
      });
      expect(yield* recovered()).toEqual([]);
      // The advisor's list has two models; one is enough for it to be available again.
      live.providers = [astra];
      expect(yield* recovered()).toEqual(["advisor"]);
      expect(yield* recovered()).toEqual(["advisor"]);
      yield* f.service.acknowledgeRecoveredRoles(blockedThread, ["advisor"]);
      expect(yield* recovered()).toEqual([]);
      live.providers = [codex, claude];
      expect(yield* recovered()).toEqual(["implementer"]);
      yield* f.service.acknowledgeRecoveredRoles(blockedThread, ["implementer"]);
      const reads = live.reads;
      expect(yield* recovered()).toEqual([]);
      expect(live.reads).toBe(reads);
    }),
  );

  it.effect("forgets a role the thread saw available again", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const live = { providers: [astra] as ReadonlyArray<ServerProvider>, reads: 0 };
      yield* f.service.observeRoleAvailability({
        threadId: blockedThread,
        context: recoveryContext,
        roles: [{ role: "advisor", available: false }],
      });
      yield* f.service.observeRoleAvailability({
        threadId: blockedThread,
        context: recoveryContext,
        roles: [{ role: "advisor", available: true }],
      });
      expect(yield* withLive(f.environment, live, f.service.recoveredRoles(blockedThread))).toEqual(
        [],
      );
    }),
  );

  it.effect("reads nothing for a thread that never saw a blocked role", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const live = { providers: [codex, claude] as ReadonlyArray<ServerProvider>, reads: 0 };
      expect(
        yield* withLive(
          f.environment,
          live,
          f.service.recoveredRoles(ThreadId.make("thread-untouched")),
        ),
      ).toEqual([]);
      expect(live.reads).toBe(0);
    }),
  );

  it.effect(
    "validates an Antigravity advisor model whose thought_level is cached in ProviderRegistry but absent from the raw instance snapshot",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const antigravity = (carbonHasOptions: boolean): ServerProvider => ({
          ...provider("antigravity", "antigravity", []),
          readOnlySourceAccess: "enforced",
          models: [
            {
              slug: "gemini-4-neon",
              name: "Gemini 4 Neon",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "thought_level",
                    label: "Thinking Level",
                    type: "select",
                    options: ["low", "medium", "high", "xhigh"].map((id) => ({ id, label: id })),
                  },
                ],
              },
            },
            {
              slug: "gemini-4-carbon",
              name: "Gemini 4 Carbon",
              isCustom: false,
              capabilities: {
                optionDescriptors: carbonHasOptions
                  ? [
                      {
                        id: "thought_level",
                        label: "Thinking Level",
                        type: "select",
                        options: ["low", "medium", "high"].map((id) => ({ id, label: id })),
                      },
                    ]
                  : [],
              },
            },
          ],
        });
        const cachedProvider = antigravity(true);
        const rawUnobservedProvider = antigravity(false);
        yield* f.writeManifest({
          ...f.manifest,
          models: {
            ...f.manifest.models,
            neon: {
              driverKind: ProviderDriverKind.make("antigravity"),
              model: "gemini-4-neon",
              effortOption: "thought_level",
            },
            carbon: {
              driverKind: ProviderDriverKind.make("antigravity"),
              model: "gemini-4-carbon",
              effortOption: "thought_level",
            },
          },
          lists: {
            ...f.manifest.lists,
            advisor: [
              { model: "neon", effort: "high" },
              { model: "carbon", effort: "high" },
            ],
          },
          roles: {
            ...f.manifest.roles,
            advisor: {
              list: "advisor",
              brief: f.manifest.roles.advisor.brief,
              sourceAccess: f.manifest.roles.advisor.sourceAccess,
              toolProfile: f.manifest.roles.advisor.toolProfile,
              taskClasses: f.manifest.roles.advisor.taskClasses,
            },
          },
        });
        const accepted = yield* f.prepare({
          providers: [cachedProvider],
          request: request({
            role: "advisor",
            workspacePath: f.workspacePath,
            readOnly: true,
          }),
          selection: { model: "gemini-4-carbon" },
        });
        expect(accepted.binding.effective).toEqual({
          instanceId: cachedProvider.instanceId,
          model: "gemini-4-carbon",
          pinned: true,
          options: [{ id: "thought_level", value: "high" }],
        });
        const runtimeLayer = RuntimePolicy.layerFromProjectStore.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
              }),
              Layer.mock(Projects.ProjectStoreV2)({
                get: () => Effect.succeedSome({ workspaceRoot: f.workspacePath } as never),
              }),
              Layer.mock(Providers.ProviderInstanceRegistry)({
                getInstance: () =>
                  Effect.succeed({
                    snapshot: { getSnapshot: Effect.succeed(rawUnobservedProvider) },
                  } as ProviderInstance),
              }),
            ),
          ),
          Layer.provide(
            ServerConfig.layerTest(f.workspacePath, { prefix: "t3-managed-antigravity-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const projectId = ProjectId.make("antigravity-advisor-project");
        const resolved = yield* Effect.gen(function* () {
          const runtime = yield* RuntimePolicy.RuntimePolicyV2;
          const settings = yield* Settings.ServerSettingsService;
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [cachedProvider.instanceId]: { enabled: true } },
              },
            },
          });
          return yield* runtime.resolve({
            thread: {
              projectId,
              worktreePath: f.workspacePath,
              runtimeMode: "full-access",
              interactionMode: "default",
              agentTask: accepted.binding,
            } as OrchestrationV2AppThread,
            modelSelection: accepted.binding.effective,
          });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              runtimeLayer,
              Layer.succeed(
                ProviderRegistry.ProviderRegistry,
                makeProviderRegistryMock([cachedProvider]),
              ),
            ).pipe(Layer.provideMerge(Settings.layerTest())),
          ),
          Effect.provideService(HostProcess.Environment, f.environment),
        );
        expect(resolved.managedAgent).toBe(true);
        expect(resolved.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: true });
      }),
  );
});
