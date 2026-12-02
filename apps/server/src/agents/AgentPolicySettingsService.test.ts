import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { AgentPolicyManifest } from "@t3tools/contracts";
import * as Settings from "./AgentPolicySettingsService.ts";
import * as Policy from "./AgentPolicyService.ts";
import * as Processes from "../processRunner.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { snapshot, provider } from "./agentPolicy.testkit.ts";

const decodeAgentPolicyManifest = Schema.decodeEffect(AgentPolicyManifest);

const encode = Schema.encodeSync(Schema.fromJsonString(AgentPolicyManifest));
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "policy-settings-test-" });
  yield* fs.makeDirectory(`${root}/roles`);
  const manifest = snapshot().manifest;
  yield* fs.writeFileString(`${root}/roles/policy.json`, encode(manifest));
  for (const role of Object.values(manifest.roles))
    yield* fs.writeFileString(`${root}/${role.brief}`, `Brief: ${role.brief}\n`);
  const catalog = [
    ...["codex", "claudeAgent"].map((driver) =>
      provider(
        driver,
        `${driver}-test`,
        Object.values(manifest.models)
          .filter((binding) => binding.driverKind === driver)
          .map((binding) => binding.model),
      ),
    ),
    {
      ...provider("pi", "pi-test", []),
      models: [
        {
          slug: "deepseek-v4",
          name: "DeepSeek V4.1 Flash",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
      ],
    },
  ];
  const layer = Settings.layer.pipe(
    Layer.provide(
      Layer.mock(Providers.ProviderRegistry)({ getProviders: Effect.succeed(catalog) }),
    ),
  );
  return {
    root,
    manifest,
    catalog,
    run: <A, E, R>(effect: Effect.Effect<A, E, Settings.AgentPolicySettingsService | R>) =>
      effect.pipe(
        Effect.provide(Layer.fresh(layer)),
        Effect.provideService(HostProcess.Environment, { T3CODE_AGENT_POLICY_ROOT: root }),
      ),
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("policy settings", (it) => {
  it.effect("reads source status and the installed catalog without changing policy", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const before = yield* fs.readFileString(`${f.root}/roles/policy.json`);
      const read = yield* f.run(
        Effect.gen(function* () {
          return yield* (yield* Settings.AgentPolicySettingsService).read();
        }),
      );
      expect(read.sourceRoot).toBe(f.root);
      expect(read.providers).toEqual(f.catalog);
      expect(read.uncommitted).toBeNull();
      expect(yield* fs.readFileString(`${f.root}/roles/policy.json`)).toBe(before);
    }),
  );
  it.effect("reports a schema-invalid policy file apart from an unreadable one", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const readError = f.run(
        Effect.gen(function* () {
          return yield* (yield* Settings.AgentPolicySettingsService).read();
        }).pipe(Effect.flip),
      );
      yield* fs.writeFileString(`${f.root}/roles/policy.json`, JSON.stringify({ nope: true }));
      const invalid = yield* readError;
      expect(invalid.reason).toBe("invalid");
      expect(invalid.message).toBe(
        "The policy file does not match this server's schema. Update the server or check roles/policy.json.",
      );
      yield* fs.remove(`${f.root}/roles/policy.json`);
      expect((yield* readError).reason).toBe("read");
    }),
  );

  it.effect("saves supported choices and reads them back", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const result = yield* f.run(
        Effect.gen(function* () {
          const settings = yield* Settings.AgentPolicySettingsService;
          const first = yield* settings.read();
          const manifest = {
            ...f.manifest,
            models: {
              ...f.manifest.models,
              sol: { ...f.manifest.models.sol!, defaultStance: "auto" as const },
            },
            lists: {
              ...f.manifest.lists,
              workhorse: [
                { model: "sol", effort: "medium" },
                { model: "sonnet", effort: "high" },
              ],
            },
          };
          const saved = yield* settings.save({ expectedHash: first.snapshot.hash, manifest });
          const reread = yield* settings.read();
          return { first, saved, reread };
        }),
      );
      expect(result.saved.snapshot.hash).not.toBe(result.first.snapshot.hash);
      expect(result.saved.snapshot.manifest.models.sol?.defaultStance).toBe("auto");
      expect(result.reread.snapshot.manifest.models.sol?.defaultStance).toBe("auto");
      // The result also says whether the file reached the shared checkout's remote.
      expect(result.saved.publish).toEqual({ pushed: false, detail: "not a git checkout" });
      const savedWorkhorse = result.saved.snapshot.manifest.lists["workhorse"];
      expect(Array.isArray(savedWorkhorse) ? savedWorkhorse.map((e) => e.model) : null).toEqual([
        "sol",
        "sonnet",
      ]);
    }),
  );
  it.effect.each([
    { reason: "stale" as const, attention: undefined },
    { reason: "write" as const, attention: {} },
    { reason: "write" as const, attention: { commit: "a".repeat(40) } },
  ])("maps policy save refusal to $reason with attention $attention", ({ reason, attention }) =>
    Effect.gen(function* () {
      const service = yield* Settings.make;
      const error = yield* service
        .save({
          expectedHash: "b".repeat(64),
          manifest: snapshot().manifest,
          validateCatalog: false,
        })
        .pipe(Effect.flip);
      expect(error.reason).toBe(reason);
      expect(error.attention).toEqual(attention);
      if (attention === undefined) expect(error.message).toContain("policy changed on disk");
      else if ("commit" in attention)
        expect(error.message).toBe(
          "The policy folder has a Settings change that was not published. An agent needs to look at it (commit aaaaaaaaaaaa).",
        );
      else
        expect(error.message).toBe(
          "The policy folder is out of step with the shared copy and could not be updated. Nothing was saved; an agent needs to look at it.",
        );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(Policy.AgentPolicyService)({
            save: () =>
              Effect.fail(
                new Policy.AgentPolicySaveError({
                  reason,
                  ...(attention === undefined ? {} : { attention }),
                }),
              ),
          }),
          Layer.mock(Providers.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Processes.layer,
        ),
      ),
      Effect.provideService(HostProcess.Environment, {
        T3CODE_AGENT_POLICY_ROOT: "/policy-fixture",
      }),
    ),
  );

  it.effect("saves models available on another environment, as well as installed models", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const saved = yield* f.run(
        Effect.gen(function* () {
          const settings = yield* Settings.AgentPolicySettingsService;
          const first = yield* settings.read();
          const manifest = yield* decodeAgentPolicyManifest({
            ...f.manifest,
            models: {
              ...f.manifest.models,
              deepseek: { driverKind: "pi", model: "deepseek-v4" },
              remote: { driverKind: "pi", model: "remote-model", effortOption: "thinking" },
            },
            lists: {
              ...f.manifest.lists,
              workhorse: [
                ...(Array.isArray(f.manifest.lists["workhorse"])
                  ? f.manifest.lists["workhorse"]
                  : []),
                { model: "deepseek" },
                { model: "remote", effort: "high" },
              ],
            },
          });
          return yield* settings.save({
            expectedHash: first.snapshot.hash,
            manifest,
            validateCatalog: false,
          });
        }),
      );
      expect(saved.snapshot.manifest.models["deepseek"]).toEqual({
        driverKind: "pi",
        model: "deepseek-v4",
      });
      const updatedWorkhorse = saved.snapshot.manifest.lists["workhorse"];
      expect(Array.isArray(updatedWorkhorse) ? updatedWorkhorse.slice(-2) : null).toEqual([
        { model: "deepseek" },
        { model: "remote", effort: "high" },
      ]);
    }),
  );
  it.effect("refuses stale saves, unsupported models and unsupported effort without writing", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const before = yield* fs.readFileString(`${f.root}/roles/policy.json`);
      yield* f.run(
        Effect.gen(function* () {
          const settings = yield* Settings.AgentPolicySettingsService;
          const first = yield* settings.read();
          const refused = (manifest: typeof f.manifest) =>
            settings.save({ expectedHash: first.snapshot.hash, manifest }).pipe(
              Effect.flip,
              Effect.map((error) => error.reason),
            );
          expect(
            (yield* settings
              .save({ expectedHash: "0".repeat(64), manifest: f.manifest })
              .pipe(Effect.flip)).reason,
          ).toBe("stale");
          expect(
            yield* refused({
              ...f.manifest,
              models: {
                ...f.manifest.models,
                sol: { ...f.manifest.models.sol!, model: "uninstalled-model" },
              },
            }),
          ).toBe("unsupported-model");
          expect(
            yield* refused({
              ...f.manifest,
              lists: { ...f.manifest.lists, workhorse: [{ model: "sol", effort: "unsupported" }] },
            }),
          ).toBe("unsupported-model");
        }),
      );
      expect(yield* fs.readFileString(`${f.root}/roles/policy.json`)).toBe(before);
    }),
  );

  it.effect(
    "validates effort against another pooled account's reasoning option when the binding's driver is offline",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const fs = yield* FileSystem.FileSystem;
        const manifest = yield* decodeAgentPolicyManifest({
          ...f.manifest,
          models: {
            ...f.manifest.models,
            neon: {
              driverKind: "antigravity",
              model: "gemini-4-neon",
              effortOption: "thought_level",
            },
          },
          lists: {
            ...f.manifest.lists,
            workhorse: [
              ...(Array.isArray(f.manifest.lists["workhorse"])
                ? f.manifest.lists["workhorse"]
                : []),
              { model: "neon", effort: "high" },
            ],
          },
        });
        yield* fs.writeFileString(`${f.root}/roles/policy.json`, encode(manifest));
        const catalog = [
          ...f.catalog,
          {
            ...provider("antigravity", "antigravity-disabled", []),
            enabled: false,
            status: "disabled" as const,
            models: [],
          },
          {
            ...provider("pi", "pi-neon", []),
            models: [
              {
                slug: "antigravity/gemini-4-neon",
                name: "Gemini 4 Neon",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thinking",
                      label: "Thinking",
                      type: "select" as const,
                      options: [
                        { id: "low", label: "Low" },
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High", isDefault: true },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ];
        const run = <A, E, R>(
          effect: Effect.Effect<A, E, Settings.AgentPolicySettingsService | R>,
        ) =>
          effect.pipe(
            Effect.provide(
              Layer.fresh(
                Settings.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.mock(Providers.ProviderRegistry)({
                        getProviders: Effect.succeed(catalog),
                      }),
                      ServerSettings.layerTest({ pooledModelKeys: ["gemini-4-neon"] }),
                    ),
                  ),
                ),
              ),
            ),
            Effect.provideService(HostProcess.Environment, { T3CODE_AGENT_POLICY_ROOT: f.root }),
          );

        yield* run(
          Effect.gen(function* () {
            const settings = yield* Settings.AgentPolicySettingsService;
            const first = yield* settings.read();
            const saved = yield* settings.save({
              expectedHash: first.snapshot.hash,
              manifest: {
                ...manifest,
                lists: {
                  ...manifest.lists,
                  workhorse: [{ model: "neon", effort: "high" }],
                },
              },
            });
            expect(saved.snapshot.manifest.lists["workhorse"]).toEqual([
              { model: "neon", effort: "high" },
            ]);
            const refused = yield* settings
              .save({
                expectedHash: saved.snapshot.hash,
                manifest: {
                  ...manifest,
                  lists: {
                    ...manifest.lists,
                    workhorse: [{ model: "neon", effort: "unsupported" }],
                  },
                },
              })
              .pipe(Effect.flip);
            expect(refused.reason).toBe("unsupported-model");
          }),
        );
      }),
  );
});
