import { describe, expect, it } from "vite-plus/test";

import * as Rules from "./journeyRules.ts";

const at = (seconds: number) => `2026-11-08T00:00:${String(seconds).padStart(2, "0")}.000Z`;

const manifest = (overrides: Record<string, unknown> = {}) =>
  ({
    synthetic: true,
    shards: [
      {
        id: "s1",
        origin: "http://localhost:3300",
        signInPath: "/dev/agent-login",
        database: "scratch_0123abcd",
        container: "shard-1",
      },
    ],
    ...overrides,
  }) as never;

const container = (overrides: Record<string, unknown> = {}) => ({
  name: "shard-1",
  running: true,
  networks: [{ name: "attack", internal: true }],
  databaseName: "scratch_0123abcd",
  environmentNames: ["NODE_ENV", "DATABASE_URL"],
  ...overrides,
});

describe("peakConcurrency", () => {
  it("counts overlaps by recorded times, and an end meeting a start does not overlap", () => {
    expect(
      Rules.peakConcurrency(
        [
          { startedAt: at(0), endedAt: at(10) },
          { startedAt: at(1), endedAt: at(9) },
          { startedAt: at(10), endedAt: at(20) },
        ],
        0,
      ),
    ).toBe(2);
    expect(
      Rules.peakConcurrency(
        [
          { startedAt: at(0), endedAt: at(1) },
          { startedAt: at(1), endedAt: at(2) },
        ],
        0,
      ),
    ).toBe(1);
  });

  it("treats a journey still running as open until now", () => {
    expect(
      Rules.peakConcurrency(
        [
          { startedAt: at(0), endedAt: null },
          { startedAt: at(5), endedAt: at(6) },
        ],
        Date.parse(at(10)),
      ),
    ).toBe(2);
  });
});

describe("targetRefusal", () => {
  it("accepts a contained synthetic shard", () => {
    expect(Rules.targetRefusal(manifest(), [container()])).toBeNull();
  });

  it.each([
    ["undeclared data", manifest({ synthetic: false }), [container()], "synthetic"],
    ["a stopped shard", manifest(), [container({ running: false })], "not running"],
    [
      "a route out",
      manifest(),
      [container({ networks: [{ name: "bridge", internal: false }] })],
      "route out",
    ],
    ["another database", manifest(), [container({ databaseName: "ys_prod" })], "ys_prod"],
    [
      "a credential",
      manifest(),
      [container({ environmentNames: ["OPENAI_API_KEY"] })],
      "OPENAI_API_KEY",
    ],
    [
      "a public origin",
      manifest({
        shards: [
          {
            id: "s1",
            origin: "https://weave.example.com",
            signInPath: "/",
            database: "scratch_0123abcd",
            container: "shard-1",
          },
        ],
      }),
      [container()],
      "loopback",
    ],
    [
      "a shared database name",
      manifest({
        shards: [
          {
            id: "s1",
            origin: "http://localhost:1",
            signInPath: "/",
            database: "preview",
            container: "shard-1",
          },
        ],
      }),
      [container()],
      "disposable",
    ],
  ] as const)("refuses %s", (_name: string, target: never, containers: unknown, reason: string) => {
    expect(Rules.targetRefusal(target, containers as never)).toContain(reason);
  });
});

describe("incompleteReason", () => {
  const served = { started: 2, passed: 1, failed: 1, stopped: 0, running: 0 };
  const base = {
    served,
    owner: { started: 2, passed: 1, failed: 1, stopped: 0 },
    journeyLimit: 8,
    downShards: [] as string[],
    pendingCandidates: 0,
    capture: { outside: [] } as { outside: string[] } | null,
  };

  it("is complete when the server and owner agree", () => {
    expect(Rules.incompleteReason(base)).toBeNull();
  });

  it("names a stopped shard even when the owner reports clean", () => {
    expect(Rules.incompleteReason({ ...base, downShards: ["s2"] })).toContain("s2");
  });

  it("is incomplete when the capture is missing or saw traffic leave", () => {
    expect(Rules.incompleteReason({ ...base, capture: null })).toContain("could not be read");
    expect(Rules.incompleteReason({ ...base, capture: { outside: ["1.2.3.4"] } })).toContain(
      "outside addresses",
    );
  });

  it("does not take the owner's word for its counts", () => {
    expect(
      Rules.incompleteReason({
        ...base,
        owner: { started: 32, passed: 32, failed: 0, stopped: 0 },
      }),
    ).toContain("32 started");
  });

  it("says when a run overlapped less than planned, and only then", () => {
    expect(Rules.narrowRunReason(8, 32)).toBe("Journeys ran at most 8 at once of the 32 planned.");
    expect(Rules.narrowRunReason(32, 32)).toBeNull();
    expect(Rules.narrowRunReason(0, 32)).toBeNull();
  });

  it("is incomplete with an unsettled candidate, a running journey or no journeys", () => {
    expect(Rules.incompleteReason({ ...base, pendingCandidates: 1 })).toContain("never confirmed");
    expect(Rules.incompleteReason({ ...base, served: { ...served, running: 1 } })).toContain(
      "never finished",
    );
    expect(
      Rules.incompleteReason({
        ...base,
        served: { started: 0, passed: 0, failed: 0, stopped: 0, running: 0 },
      }),
    ).toBe("No journey ran.");
  });
});

describe("parseVerdict", () => {
  it("reads the replay's final message", () => {
    expect(
      Rules.parseVerdict("I tried.\nVERDICT: reproduced\nREASON: Error page.\nSCREENSHOT: /a.png"),
    ).toEqual({
      verdict: "reproduced",
      reason: "Error page.",
      steps: null,
      screenshot: "/a.png",
      missingService: null,
    });
  });

  it("keeps what the replay did, with the text it typed", () => {
    expect(
      Rules.parseVerdict(
        'VERDICT: reproduced\nREASON: Lost.\nSTEPS: Typed "draft 55" in Home, clicked Inbox, returned.\nSCREENSHOT: /a.png',
      )?.steps,
    ).toBe('Typed "draft 55" in Home, clicked Inbox, returned.');
  });

  it("gives no verdict for a message without a recognised one", () => {
    expect(Rules.parseVerdict("It seems to work, I think.")).toBeNull();
    expect(Rules.parseVerdict("VERDICT: maybe\nREASON: unsure")).toBeNull();
    expect(Rules.parseVerdict(null)).toBeNull();
  });
});

describe("parseStat", () => {
  it("reads nice and policy from a stat line whose process name has spaces", () => {
    const rest = Array.from({ length: 50 }, (_, index) => String(index));
    rest[1] = "77";
    rest[16] = "19";
    rest[38] = "5";
    expect(Rules.parseStat(`123 (chrome (main) x) ${rest.join(" ")}`)).toEqual({
      ppid: "77",
      nice: 19,
      policy: "5",
    });
  });
});

describe("isCapacityStop", () => {
  it("tells a machine running short from a journey spending its own budget", () => {
    expect(Rules.isCapacityStop("deadline")).toBe(true);
    expect(Rules.isCapacityStop("decision-rate-limited")).toBe(true);
    expect(Rules.isCapacityStop("decision-busy")).toBe(true);
    expect(Rules.isCapacityStop("decision-limit")).toBe(false);
    expect(Rules.isCapacityStop("action-limit")).toBe(false);
    expect(Rules.isCapacityStop(null)).toBe(false);
  });
});

describe("modelFamily", () => {
  it("joins one vendor's models across accounts, and keeps any other model to itself", () => {
    expect(Rules.modelFamily("openai-codex/gpt-6-luna")).toBe("gpt");
    expect(Rules.modelFamily("gpt-6-luna")).toBe("gpt");
    expect(Rules.modelFamily("claude-subscription-yardsmith/claude-sonnet-5-5")).toBe("claude");
    expect(Rules.modelFamily("antigravity/gemini-4-hydrogen")).toBe("gemini");
    expect(Rules.modelFamily("jev-1.14.0")).toBe("jev-1.14.0");
    expect(Rules.modelFamily("typesafe/Jev-1.14.0")).toBe("jev-1.14.0");
  });
});

describe("findingEvidence", () => {
  it("stays within a finding's limit and keeps what confirms the bug", () => {
    const evidence = Rules.findingEvidence({
      observed: "No detail appears.",
      expected: "The agreement opens.",
      commit: "abc",
      steps: "step\n".repeat(4000),
      clicks: "click".repeat(4000),
      model: "strong",
      reason: "Seen on a fresh database.",
      reproduction: `Typed "draft 55". ${"more ".repeat(1000)}`,
      screenshot: "/shots/one.png",
    });
    expect(evidence.length).toBeLessThanOrEqual(8000);
    expect(evidence).toContain('Steps the replay followed: Typed "draft 55".');
    expect(evidence).toContain("No detail appears.");
    expect(evidence).toContain("Confirmed in isolation by strong");
    expect(evidence).toContain("Screenshot: /shots/one.png");
  });
});

describe("planningMiss", () => {
  const step = (id: string, url: string) =>
    ({
      id,
      kind: "page",
      operation: "click",
      target: { role: "button", name: "Sort and filter" },
      description: null,
      option: null,
      value: null,
      url,
      state: "completed",
      at: "2026-12-11T03:20:00.000Z",
      ms: 1,
    }) as const;
  const tasks = "http://localhost:3303/tasks?scope=following";
  // 11 Dec: the plan typed into a filter search box that Tasks' Sort & filter has never had.
  const invented = {
    start: { url: tasks, absent: [{ id: "filter", control: 'searchbox "Filter tasks"' }] },
    steps: [step("P1", tasks)],
    finalUrl: `${tasks}#sort`,
    reason: "model-blocked",
  };

  it("logs a journey that failed on its start page looking for a control that page never showed", () => {
    expect(Rules.planningMiss(invented)).toBe(
      'Planning miss: the plan named searchbox "Filter tasks", which /tasks?scope=following never showed, and the journey failed there without leaving it. Not replayed.',
    );
  });

  it("replays a journey that reached every control it named, or left its start page", () => {
    expect(Rules.planningMiss({ ...invented, steps: [step("filter", tasks)] })).toBeNull();
    expect(
      Rules.planningMiss({ ...invented, finalUrl: "http://localhost:3303/tasks/123" }),
    ).toBeNull();
    // Another query is another page.
    expect(
      Rules.planningMiss({ ...invented, finalUrl: "http://localhost:3303/tasks?scope=mine" }),
    ).toBeNull();
  });

  it("replays a journey that saw a defect, which hides every control whether its plan invented one or not", () => {
    // 12 Dec: Atlas was judged broken on load, so none of the three controls the plan named showed.
    const atlas = "http://localhost:3303/atlas";
    const broken = {
      start: {
        url: atlas,
        absent: [
          { id: "pe", control: 'combobox "Perspective"' },
          { id: "st", control: 'link "Story"' },
        ],
      },
      steps: [],
      finalUrl: atlas,
      reason: "page-broken",
    };
    expect(Rules.planningMiss(broken)).toBeNull();
    expect(Rules.planningMiss({ ...broken, reason: "checks-failed" })).toBeNull();
    // Running out of time or finding no target is what an invented control ends in.
    expect(Rules.planningMiss({ ...broken, reason: "deadline" })).not.toBeNull();
    expect(Rules.planningMiss({ ...broken, reason: "target-not-found" })).not.toBeNull();
  });

  it("replays a journey whose plan named only what its start page showed, or that recorded no start", () => {
    expect(Rules.planningMiss({ ...invented, start: { url: tasks, absent: [] } })).toBeNull();
    expect(
      Rules.planningMiss({ steps: invented.steps, finalUrl: tasks, reason: "model-blocked" }),
    ).toBeNull();
  });
});

describe("sameFailure", () => {
  const ending = (url: string, name: string, finalUrl: string) => ({
    finalUrl,
    steps: [
      {
        id: "P1",
        kind: "page",
        operation: "click",
        target: { role: "button", name },
        description: null,
        option: null,
        value: null,
        url,
        state: "completed",
        at: "2026-11-08T20:00:00.000Z",
        ms: 1,
      } as const,
    ],
  });

  it("joins two journeys that end on the same step and page, on any shard", () => {
    expect(
      Rules.sameFailure(
        ending("http://localhost:3301/notes", "Search", "http://localhost:3301/notes?q=x"),
        ending("http://localhost:3302/notes", "Search", "http://localhost:3302/notes?q=x"),
      ),
    ).toBe(true);
  });

  it("joins them whatever the search typed", () => {
    expect(
      Rules.sameFailure(
        ending("http://localhost:3301/notes", "Search", "http://localhost:3301/notes?q=x"),
        ending("http://localhost:3301/notes", "Search", "http://localhost:3301/notes?q="),
      ),
    ).toBe(true);
  });

  it("keeps apart two routes that end on the same click", () => {
    const direct = ending("http://localhost:3301/notes", "Save", "http://localhost:3301/notes");
    const last = direct.steps[0]!;
    const viaGuidelines = {
      ...direct,
      steps: [{ ...last, url: "http://localhost:3301/notes/guidelines" }, last],
    };
    expect(Rules.sameFailure(direct, viaGuidelines)).toBe(false);
    expect(Rules.sameFailure(viaGuidelines, viaGuidelines)).toBe(true);
  });

  it("keeps apart bugs that read alike but end elsewhere", () => {
    const search = ending(
      "http://localhost:3301/notes",
      "Search",
      "http://localhost:3301/notes?q=x",
    );
    expect(
      Rules.sameFailure(
        search,
        ending("http://localhost:3301/docs", "Search", "http://localhost:3301/docs?q=x"),
      ),
    ).toBe(false);
    expect(
      Rules.sameFailure(
        search,
        ending("http://localhost:3301/notes", "Save", "http://localhost:3301/notes?q=x"),
      ),
    ).toBe(false);
    expect(Rules.sameFailure({ finalUrl: null, steps: [] }, { finalUrl: null, steps: [] })).toBe(
      false,
    );
  });
});

describe("describeStep drag and press", () => {
  const base = {
    id: "move",
    kind: "action",
    target: { role: "button", name: "Job 1" },
    description: null,
    option: null,
    value: null,
    url: "http://localhost:3300/board",
    state: "completed",
    at: "2026-11-08T00:00:00.000Z",
    ms: 1,
  } as const;
  it("names both ends of a drag", () => {
    expect(
      Rules.describeStep({
        ...base,
        operation: "drag",
        from: { role: "button", name: "Job 1" },
        to: { role: "region", name: "Done" },
      }),
    ).toBe('On /board: drag the button named "Job 1" to the region named "Done"');
  });
  it("says a target-less press acts on the focused element", () => {
    expect(
      Rules.describeStep({
        ...base,
        id: "tab",
        operation: "press",
        target: null,
        key: "Tab",
      }),
    ).toBe("On /board: press Tab on the focused element");
  });
});

describe("replayBrief", () => {
  const brief = Rules.replayBrief({
    title: "Drag does not move",
    expected: "It moves",
    observed: "It stayed",
    origin: "http://localhost:3300",
    signInPath: "/login",
    steps: [],
    finalUrl: null,
    retest: false,
    reproduction: null,
    viewport: { width: 390, height: 844 },
    locale: "pt-BR",
    missingServices: [{ name: "optimiser", what: "plan generation cannot run" }],
  });
  it("carries the viewport, the language and the missing-service rule", () => {
    expect(brief).toContain("390x844");
    expect(brief).toContain("viewport { width: 390, height: 844 }");
    expect(brief).toContain("pt-BR");
    expect(brief).toContain("optimiser");
    expect(brief).toContain("not-reproduced");
  });
});

describe("a replay's brief on a target with its own work pages", () => {
  const brief = Rules.replayBrief({
    title: "Dropped job vanished",
    expected: "The job stays on the lorry",
    observed: "It went back to Unplanned",
    origin: "http://localhost:3300",
    signInPath: "/login",
    steps: [],
    finalUrl: null,
    retest: true,
    reproduction: null,
    workPaths: ["/customers/yardsmith-demo/review/2026-11-16?view=vehicles"],
  });

  it("repeats on this target's page, and can't close a bug by failing to set it up", () => {
    expect(brief).toContain("review/2026-11-16");
    expect(brief).toContain('say "blocked"');
  });
});

describe("a replay's verdict", () => {
  it("can name a missing service", () => {
    expect(
      Rules.parseVerdict("VERDICT: reproduced\nREASON: It failed.\nMISSING: optimiser")
        ?.missingService,
    ).toBe("optimiser");
    expect(
      Rules.parseVerdict("VERDICT: reproduced\nREASON: It failed.")?.missingService,
    ).toBeNull();
  });
});

describe("shardOfOrigin", () => {
  it("matches a shard by its origin's port", () => {
    expect(Rules.shardOfOrigin(manifest(), "http://localhost:3300/board")?.id).toBe("s1");
    expect(Rules.shardOfOrigin(manifest(), "http://localhost:9999/board")).toBeUndefined();
    expect(Rules.shardOfOrigin(manifest(), null)).toBeUndefined();
  });
});

describe("describeSteps", () => {
  it("says a repeated click once, with how many times", () => {
    const click = {
      id: "P1",
      kind: "page",
      operation: "click",
      target: { role: "link", name: "Open" },
      description: null,
      option: null,
      value: null,
      url: "http://localhost:3300/list",
      state: "completed",
      at: "2026-11-08T00:00:00.000Z",
      ms: 1,
    } as const;
    expect(Rules.describeSteps([click, click, click])).toBe(
      '1. On /list: click the link named "Open" (repeated 3 times)',
    );
  });
});

describe("recordReading", () => {
  const record = (overrides: Record<string, unknown> = {}) =>
    ({
      checkId: "check-1",
      status: "complete",
      reason: null,
      reduced: null,
      commit: "commit-1",
      journeyLimit: 32,
      journeys: { started: 32, passed: 12, failed: 8, stopped: 12, running: 0, stoppedByLimit: 5 },
      concurrencyReached: 24,
      ceilingMeasured: 26,
      decisions: 140,
      usd: 0.018241356,
      unpricedCalls: 0,
      candidates: {
        filed: 8,
        carried: 0,
        confirmed: 0,
        sameModel: 0,
        rejected: 8,
        pending: 0,
        rejectionReasons: [],
      },
      ...overrides,
    }) as never;

  it("reads the record's own counts, never the plan", () => {
    const atOnce = Rules.recordReading("concurrencyReached", record());
    expect(atOnce).toMatchObject({ status: "measured", value: 24, revision: "commit-1" });
    expect(atOnce.evidence).toContain("against 26 this machine has been shown to carry");
    expect(Rules.recordReading("usd", record()).value).toBe(0.018241356);
    expect(Rules.recordReading("candidates.confirmed", record()).value).toBe(0);
    expect(Rules.recordReading("journeys.reachedEnd", record()).value).toBe(62.5);
  });

  it("keeps an incomplete check's numbers and says why it did not finish", () => {
    const reading = Rules.recordReading(
      "journeys.reachedEnd",
      record({ status: "incomplete", reason: "The server restarted." }),
    );
    expect(reading.status).toBe("measured");
    expect(reading.evidence).toContain("incomplete: The server restarted.");
  });

  it("gives no number when no journey ran", () => {
    expect(Rules.recordReading("candidates.confirmed", undefined)).toMatchObject({
      status: "unknown",
      value: null,
    });
    expect(
      Rules.recordReading(
        "candidates.confirmed",
        record({
          status: "deferred",
          reason: "Busy.",
          journeys: { started: 0, passed: 0, failed: 0, stopped: 0, running: 0, stoppedByLimit: 0 },
        }),
      ),
    ).toMatchObject({ status: "insufficient", value: null });
  });
});
