import type { WorkLogEntry } from "../../session-logic";
import { ThreadId } from "@t3tools/contracts";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunAttemptId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import type { ChatMessage } from "../../types";
import { describe, expect, it } from "vite-plus/test";
import { MessageId, RunId } from "@t3tools/contracts";
import {
  findRunFirstRowIndex,
  findSubagentCardRow,
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";

describe("deriveMessagesTimelineRows", () => {
  it("shows each compaction trigger as one live status, then a reasoned token divider", () => {
    const fixture = makeStreamingTimelineFixture();
    const [history0, history1, history2, liveUser, , liveAssistant] = fixture.visibleTurnItems;
    if (liveUser?.item.type !== "user_message" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    const compactPrompt = (idleCompaction: "beforeCacheExpires" | "onReturn" | undefined) => ({
      ...liveUser,
      item: { ...liveUser.item, text: "/compact", idleCompaction },
    });
    const compaction = {
      ...liveAssistant,
      item: {
        ...liveAssistant.item,
        type: "compaction" as const,
        driver: null,
        beforeTokenCount: 899_000,
      },
    };
    const rowsFor = (
      visibleTurnItems: OrchestrationV2ProjectedTurnItem[],
      isWorking = true,
      optimisticMessages: ChatMessage[] = [],
    ) =>
      deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [history0!, history1!, history2!, ...visibleTurnItems],
          optimisticMessages,
        }),
        isWorking,
        runningRunId: fixture.runId,
        latestRun: {
          runId: fixture.runId,
          status: isWorking ? "running" : "completed",
          startedAt: fixture.time(5),
          completedAt: isWorking ? null : fixture.time(9),
        },
        activeTurnStartedAt: fixture.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    const unsentRows = rowsFor([], true, [
      {
        id: MessageId.make("unsent-compact"),
        role: "user",
        text: "/compact",
        runId: null,
        createdAt: fixture.time(6),
        updatedAt: fixture.time(6),
        streaming: false,
      },
    ]);
    expect(
      unsentRows.slice(unsentRows.findIndex((row) => row.id.includes("history-assistant")) + 1),
    ).toMatchObject([{ kind: "context-compaction", active: true, label: "Compacting context" }]);
    const steeredRows = rowsFor([], true, [
      {
        id: MessageId.make("steered-compact"),
        role: "user",
        text: "/compact",
        runId: null,
        inputIntent: "steer",
        createdAt: fixture.time(6),
        updatedAt: fixture.time(6),
        streaming: false,
      },
    ]);
    expect(steeredRows.some((row) => row.kind === "context-compaction")).toBe(false);

    // Only compacting on return holds a sent message back, so only it speaks through the working
    // row; the others keep their live divider.
    for (const [reason, live, title] of [
      [
        "beforeCacheExpires",
        {
          kind: "context-compaction",
          active: true,
          label: "Compacting before the cache expires…",
        },
        "Auto-compacted before cache expiry",
      ],
      ["onReturn", { kind: "working", compacting: true }, "Context compacted before sending"],
      [undefined, { kind: "context-compaction", active: true }, undefined],
    ] as const) {
      const prompt = compactPrompt(reason);
      for (const rows of [rowsFor([prompt]), rowsFor([prompt, compaction])]) {
        const liveRows = rows.slice(
          rows.findIndex((row) => row.id.includes("history-assistant")) + 1,
        );
        expect(liveRows).toMatchObject([live]);
      }
      const completed = rowsFor(
        [
          prompt,
          {
            ...compaction,
            item: { ...compaction.item, status: "completed", afterTokenCount: 19_000 },
          },
        ],
        false,
      );
      const liveRows = completed.slice(
        completed.findIndex((row) => row.id.includes("history-assistant")) + 1,
      );
      expect(liveRows).toMatchObject([
        {
          kind: "context-compaction",
          active: false,
          tokenCounts: { before: "899K", after: "19K" },
        },
      ]);
      expect(liveRows[0]?.kind === "context-compaction" ? liveRows[0].title : null).toBe(title);
      const terminalCompaction = {
        ...compaction,
        item: { ...compaction.item, status: "completed" as const, afterTokenCount: 19_000 },
      };
      const finishingRows = rowsFor([prompt, terminalCompaction]);
      const finishingLiveRows = finishingRows.slice(
        finishingRows.findIndex((row) => row.id.includes("history-assistant")) + 1,
      );
      expect(finishingLiveRows).toEqual(liveRows);
      const continuingRows = rowsFor([
        prompt,
        terminalCompaction,
        { ...liveAssistant, item: { ...liveAssistant.item, id: TurnItemId.make("continued") } },
      ]);
      expect(continuingRows.filter((row) => row.kind === "context-compaction")).toHaveLength(1);
      expect(continuingRows.filter((row) => row.kind === "working")).toMatchObject([
        { kind: "working" },
      ]);
      expect(continuingRows.some((row) => row.kind === "working" && row.compacting)).toBe(false);
      const retries = rowsFor(
        [
          prompt,
          {
            ...compaction,
            item: { ...compaction.item, status: "failed", summary: "retry needed" },
          },
          {
            ...compaction,
            item: {
              ...compaction.item,
              id: TurnItemId.make("retry-compaction"),
              status: "completed",
            },
          },
        ],
        false,
      ).filter((row) => row.kind === "context-compaction");
      expect(retries).toHaveLength(2);
      expect(retries[0]).toMatchObject({ failed: true, failure: "retry needed" });
      expect(new Set(retries.map((row) => row.id)).size).toBe(2);
      const stable = computeStableMessagesTimelineRows(retries, { result: [], byId: new Map() });
      expect(computeStableMessagesTimelineRows(retries, stable).result).toEqual(retries);
    }
  });

  it("uses latest-turn timings without a stopped label when no user interrupt was recorded", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:47Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: "turn-fold",
        runId: "turn-1",
        label: "Worked for 47s",
        expanded: false,
      }),
    ]);
  });

  it("keeps one status line at the foot of the response across repeated steers", () => {
    const runId = RunId.make("steered-run");
    const startedAt = "2026-01-01T00:00:00Z";
    const prompt = (id: string, inputIntent: "steer" | "send") => ({
      id,
      kind: "message" as const,
      createdAt: startedAt,
      message: {
        id: MessageId.make(id),
        role: "user" as const,
        text: id,
        runId,
        ...(inputIntent === "steer" ? { inputIntent } : {}),
        createdAt: startedAt,
        updatedAt: startedAt,
        streaming: false,
      },
    });
    const timelineEntries = [prompt("initial-prompt", "send")];
    for (let index = 0; index < 3; index += 1) {
      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: { runId, status: "running", startedAt, completedAt: null },
        isWorking: true,
        activeTurnStartedAt: startedAt,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows[0]?.id).toBe("initial-prompt");
      expect(rows.at(-1)).toMatchObject({ id: "working-indicator-row" });
      expect(rows.filter((row) => row.kind === "working")).toEqual([
        expect.objectContaining({ createdAt: startedAt }),
      ]);
      expect(rows.filter((row) => row.kind === "message").map((row) => row.id)).toEqual(
        timelineEntries.map((entry) => entry.id),
      );
      timelineEntries.push(prompt(`steer-${index}`, "steer"));
    }
  });
});

describe("computeStableMessagesTimelineRows", () => {
  it.each(["", " \n"])(
    "preserves the Writing status line as streaming assistant content grows from %j",
    (text) => {
      const startedAt = "2026-01-01T00:00:00Z";
      const runId = RunId.make("turn-1");
      const input = {
        runningRunId: runId,
        isWorking: true,
        activeTurnStartedAt: startedAt,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      };
      const assistantEntry = {
        id: "assistant-entry",
        kind: "message" as const,
        createdAt: startedAt,
        message: {
          id: MessageId.make("assistant-1"),
          role: "assistant" as const,
          text,
          runId,
          createdAt: startedAt,
          updatedAt: startedAt,
          streaming: true,
        },
      };
      const initial = computeStableMessagesTimelineRows(
        deriveMessagesTimelineRows({ ...input, timelineEntries: [assistantEntry] }),
        { byId: new Map(), result: [] },
      );
      const updated = computeStableMessagesTimelineRows(
        deriveMessagesTimelineRows({
          ...input,
          timelineEntries: [
            {
              ...assistantEntry,
              message: { ...assistantEntry.message, text: "I will inspect the repository." },
            },
          ],
        }),
        initial,
      );

      const initialStatus = initial.byId.get("working-indicator-row");
      const updatedStatus = updated.byId.get("working-indicator-row");
      expect(initialStatus).toMatchObject({ kind: "working" });
      expect(updatedStatus).toMatchObject({ kind: "working" });
      expect(updatedStatus).toBe(initialStatus);
      expect(updated.result.at(-1)).toBe(updatedStatus);
      expect(updated.result.some((row) => row.kind === "thinking")).toBe(false);
    },
  );
});

describe("findSubagentCardRow", () => {
  const fixture = makeStreamingTimelineFixture("Writing the answer.");
  const source = fixture.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
  const child = (id: string, subagentId = id) =>
    ({
      item: { id: TurnItemId.make(id), type: "subagent", subagentId: NodeId.make(subagentId) },
    }) as OrchestrationV2ProjectedTurnItem;
  const eventRow = (
    id: string,
    projectedItem: OrchestrationV2ProjectedTurnItem,
    subagents?: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  ): MessagesTimelineRow => ({
    kind: "event",
    id,
    createdAt: fixture.time(5),
    projectedItem,
    ...(subagents ? { subagents } : {}),
  });

  it("finds a single card by its subagent node id rather than its item id", () => {
    const rows = [eventRow("tool", source), eventRow("card", child("item", "node"))];
    expect(findSubagentCardRow(rows, "node")).toEqual({ index: 1, rowId: "card", groupId: null });
    expect(findSubagentCardRow(rows, "item")).toBeNull();
  });

  it("finds either group member and returns the group disclosure id", () => {
    const first = child("first");
    const second = child("second");
    const rows = [eventRow("group", first, [first, second])];
    for (const id of ["first", "second"]) {
      expect(findSubagentCardRow(rows, id)).toEqual({
        index: 0,
        rowId: "group",
        groupId: "subagent-group:group",
      });
    }
  });

  it("treats a one-member subagents array as a single card", () => {
    const first = child("first");
    expect(findSubagentCardRow([eventRow("card", first, [first])], "first")).toEqual({
      index: 0,
      rowId: "card",
      groupId: null,
    });
  });

  it("returns the last matching row for a resumed subagent", () => {
    const earlier = child("earlier", "node");
    const later = child("later", "node");
    const peer = child("peer");
    const rows = [eventRow("earlier-card", earlier), eventRow("later-group", peer, [peer, later])];
    expect(findSubagentCardRow(rows, "node")).toEqual({
      index: 1,
      rowId: "later-group",
      groupId: "subagent-group:later-group",
    });
    expect(findSubagentCardRow([...rows, eventRow("latest-card", later)], "node")).toEqual({
      index: 2,
      rowId: "latest-card",
      groupId: null,
    });
  });

  it("returns null when the subagent is absent", () => {
    expect(findSubagentCardRow([], "missing")).toBeNull();
    expect(
      findSubagentCardRow([eventRow("tool", source), eventRow("card", child("other"))], "missing"),
    ).toBeNull();
  });
});

describe("one request reads as one response", () => {
  const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  const message = (id: string, run: string, second: number, role: "user" | "assistant") => ({
    kind: "message" as const,
    id,
    createdAt: time(second),
    message: {
      id: MessageId.make(id),
      role,
      text: id,
      runId: RunId.make(run),
      createdAt: time(second),
      updatedAt: time(second),
      streaming: false,
    },
  });
  const work = (id: string, run: string, second: number, extra: Partial<WorkLogEntry> = {}) => ({
    kind: "work" as const,
    id,
    createdAt: time(second),
    entry: {
      id,
      runId: RunId.make(run),
      createdAt: time(second),
      label: id,
      tone: "info" as const,
      ...extra,
    },
  });
  const notification = (id: string, run: string, second: number, source: object) =>
    work(id, run, second, {
      itemType: "notification",
      structuredPayload: { type: "notification", source } as never,
    });
  const card = (id: string, run: string, second: number, subagentId: string) => ({
    kind: "event" as const,
    id,
    createdAt: time(second),
    projectedItem: {
      item: {
        id: TurnItemId.make(id),
        type: "subagent",
        status: "completed",
        runId: RunId.make(run),
        subagentId: NodeId.make(subagentId),
      },
    } as OrchestrationV2ProjectedTurnItem,
  });
  const compaction = (id: string, run: string, second: number, label: string) =>
    work(id, run, second, { sourceActivityKind: "context-compaction", label });
  const timelineEntries = [
    message("prompt", "initial", 0, "user"),
    work("tools", "initial", 1),
    card("card-1", "initial", 2, "node-1"),
    message("launched", "initial", 5, "assistant"),
    notification("return-a", "wake-a", 20, { kind: "subagent", childThreadId: "child-a" }),
    work("read-a", "wake-a", 21),
    message("ack-a", "wake-a", 25, "assistant"),
    notification("return-b", "wake-b", 40, { kind: "delegated_task", taskIds: ["t1", "t2"] }),
    notification("monitor", "wake-b", 41, { kind: "monitor" }),
    card("card-2", "wake-b", 42, "node-2"),
    compaction("compaction-done", "wake-b", 43, "Context compacted"),
    compaction("compaction-failed", "wake-b", 44, "Context compaction failed"),
    message("final", "wake-b", 45, "assistant"),
  ];
  const input = {
    timelineEntries,
    latestRun: {
      runId: RunId.make("wake-b"),
      status: "completed" as const,
      startedAt: time(40),
      completedAt: time(45),
    },
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  };
  const expandedInput = { ...input, expandedRunIds: new Set([RunId.make("initial")]) };

  it("folds earlier replies and keeps only the last as the answer", () => {
    const ids = deriveMessagesTimelineRows(input).map((row) => row.id);
    expect(ids).not.toContain("launched");
    expect(ids).not.toContain("ack-a");
    expect(ids).toContain("final");
  });

  describe("a short last reply after a report", () => {
    const reply = (id: string, run: string, second: number, length: number) => {
      const entry = message(id, run, second, "assistant");
      return { ...entry, message: { ...entry.message, text: "x".repeat(length) } };
    };
    const visibleReplies = (replies: ReadonlyArray<ReturnType<typeof reply>>, expanded = false) =>
      deriveMessagesTimelineRows({
        ...input,
        timelineEntries: [message("prompt", "initial", 0, "user"), ...replies],
        ...(expanded ? { expandedRunIds: new Set([RunId.make("initial")]) } : {}),
      }).flatMap((row) => (row.kind === "message" ? [row.id] : []));

    it("keeps the report visible above the short reply", () => {
      expect(
        visibleReplies([
          reply("started", "initial", 1, 80),
          reply("report", "wake-a", 2, 800),
          reply("nothing-new", "wake-b", 3, 399),
        ]),
      ).toEqual(["prompt", "report", "nothing-new"]);
    });

    it("keeps only the most recent report", () => {
      expect(
        visibleReplies([
          reply("older-report", "initial", 1, 2000),
          reply("report", "wake-a", 2, 800),
          reply("nothing-new", "wake-b", 3, 100),
        ]),
      ).toEqual(["prompt", "report", "nothing-new"]);
    });

    it("folds an earlier report when the last reply is itself substantial", () => {
      expect(
        visibleReplies([reply("report", "initial", 1, 2000), reply("answer", "wake-a", 2, 400)]),
      ).toEqual(["prompt", "answer"]);
    });

    it("folds earlier replies when none is substantial", () => {
      expect(
        visibleReplies([reply("waiting", "initial", 1, 799), reply("done", "wake-a", 2, 300)]),
      ).toEqual(["prompt", "done"]);
    });

    it("shows every reply once when the fold is open", () => {
      expect(
        visibleReplies(
          [
            reply("started", "initial", 1, 80),
            reply("report", "wake-a", 2, 800),
            reply("nothing-new", "wake-b", 3, 100),
          ],
          true,
        ),
      ).toEqual(["prompt", "started", "report", "nothing-new"]);
    });
  });

  it("keeps settled subagent cards visible, including one started by a later run", () => {
    const rows = deriveMessagesTimelineRows(input);
    expect(findSubagentCardRow(rows, "node-1")).toMatchObject({ rowId: "card-1" });
    expect(findSubagentCardRow(rows, "node-2")).toMatchObject({ rowId: "card-2" });
  });

  it("merges subagent returns across folded replies and folds other wake notices", () => {
    const rows = deriveMessagesTimelineRows(input);
    const returns = rows.filter((row) => row.kind === "subagent-returns");
    expect(returns).toHaveLength(1);
    expect(returns[0]).toMatchObject({ id: "return-a", wake: false });
    // A batched delegated_task notification stays a single entry.
    expect(returns[0]?.entries.map((entry) => entry.id)).toEqual(["return-a", "return-b"]);
    expect(rows.map((row) => row.id)).not.toContain("monitor");
  });

  it("keeps a landing's chip visible outside its folded run", () => {
    const rows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: [
        ...timelineEntries.slice(0, 3),
        notification("landing", "initial", 3, { kind: "landing", operationId: "op_1" }),
        ...timelineEntries.slice(3),
      ],
    });
    expect(rows.find((row) => row.id === "landing")).toMatchObject({ kind: "subagent-returns" });
  });

  it("keeps completed and failed compaction as top-level rows", () => {
    const rows = deriveMessagesTimelineRows(input);
    expect(rows.filter((row) => row.kind === "context-compaction").map((row) => row.id)).toEqual([
      "compaction-done",
      "compaction-failed",
    ]);
  });

  it("splits work at a steer in a later wake run without hiding return chips", () => {
    const steer = {
      ...message("steer-after-wake", "wake-a", 22, "user"),
      message: {
        ...message("steer-after-wake", "wake-a", 22, "user").message,
        inputIntent: "steer" as const,
      },
    };
    const steeredInput = {
      ...input,
      timelineEntries: [...timelineEntries.slice(0, 6), steer, ...timelineEntries.slice(6)],
    };
    const rows = deriveMessagesTimelineRows(steeredInput);
    const folds = rows.filter((row) => row.kind === "turn-fold");
    expect(folds.map((row) => row.runId)).toEqual([
      RunId.make("initial"),
      RunId.make("initial:steer:steer-after-wake"),
    ]);
    expect(folds[0]?.label).toBe("Worked for 45s · 3 runs");
    expect(rows.map((row) => row.id)).not.toContain("ack-a");
    expect(
      rows.flatMap((row) =>
        row.kind === "subagent-returns" ? row.entries.map((entry) => entry.id) : [],
      ),
    ).toEqual(["return-a", "return-b"]);
    const expanded = deriveMessagesTimelineRows({
      ...steeredInput,
      expandedRunIds: new Set([RunId.make("initial:steer:steer-after-wake")]),
    });
    expect(expanded.map((row) => row.id)).toContain("ack-a");
    expect(expanded.find((row) => row.id === "return-b")).toMatchObject({
      kind: "subagent-returns",
      wake: true,
    });
    expect(findSubagentCardRow(expanded, "node-2")).toMatchObject({ rowId: "card-2" });
  });

  it("counts the runs the fold spans", () => {
    const fold = deriveMessagesTimelineRows(input).find((row) => row.kind === "turn-fold");
    expect(fold?.label).toBe("Worked for 45s · 3 runs");
  });

  it("keeps the plain label for a single run", () => {
    const rows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: [
        message("prompt", "initial", 0, "user"),
        work("tools", "initial", 1),
        message("final", "initial", 9, "assistant"),
      ],
      latestRun: {
        runId: RunId.make("initial"),
        status: "completed",
        startedAt: time(0),
        completedAt: time(9),
      },
    });
    expect(rows.find((row) => row.kind === "turn-fold")?.label).toBe("Worked for 9s");
  });

  it("marks wakes only inside an opened fold", () => {
    const wakes = (rows: ReturnType<typeof deriveMessagesTimelineRows>) =>
      rows.flatMap((row) => {
        if (row.kind === "subagent-returns") return row.wake ? [row.id] : [];
        if (row.kind === "work" && row.wake) return row.groupedEntries.map((entry) => entry.id);
        return [];
      });
    expect(wakes(deriveMessagesTimelineRows(input))).toEqual([]);
    expect(wakes(deriveMessagesTimelineRows(expandedInput))).toEqual([
      "return-a",
      "return-b",
      "monitor",
    ]);
  });

  it("gives each wake its own divider instead of merging it into adjacent returns", () => {
    const rows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: [
        message("prompt", "initial", 0, "user"),
        work("tools", "initial", 1),
        notification("plain", "initial", 3, { kind: "subagent", childThreadId: "child-a" }),
        notification("wake-1", "wake-a", 20, { kind: "subagent", childThreadId: "child-b" }),
        notification("wake-2", "wake-b", 40, { kind: "subagent", childThreadId: "child-c" }),
        message("final", "wake-b", 45, "assistant"),
      ],
      expandedRunIds: new Set([RunId.make("initial")]),
    });
    expect(
      rows.flatMap((row) =>
        row.kind === "subagent-returns"
          ? [{ ids: row.entries.map((entry) => entry.id), wake: row.wake }]
          : [],
      ),
    ).toEqual([
      { ids: ["plain"], wake: false },
      { ids: ["wake-1"], wake: true },
      { ids: ["wake-2"], wake: true },
    ]);
  });

  it("keeps a response folded and counted once when a later prompt resumes its subagent", () => {
    const entries = [
      message("prompt-a", "a", 0, "user"),
      work("tools-a", "a", 1),
      card("card-a", "b", 2, "node-a"),
      message("reply-a", "a", 9, "assistant"),
      message("prompt-b", "b", 20, "user"),
      work("tools-b", "b", 21),
    ];
    const rows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: entries,
      latestRun: {
        runId: RunId.make("b"),
        status: "running",
        startedAt: time(20),
        completedAt: null,
      },
      isWorking: true,
    });
    const fold = rows.find((row) => row.kind === "turn-fold");
    expect(fold?.label).toBe("Worked for 9s");
    expect(rows.map((row) => row.id)).not.toContain("tools-a");
    expect(findSubagentCardRow(rows, "node-a")).toMatchObject({ rowId: "card-a" });
  });

  it("folds nothing while the response is still running", () => {
    const rows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: timelineEntries.slice(0, -1),
      latestRun: { ...input.latestRun, status: "running", completedAt: null },
      isWorking: true,
      activeTurnStartedAt: time(40),
    });
    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    expect(rows.map((row) => row.id)).toContain("launched");
  });
});

it.each([true, false])(
  "folds a wake notification with settled work and reveals it on expansion, working=%s",
  (isWorking) => {
    const fixture = makeStreamingTimelineFixture();
    const source = fixture.visibleTurnItems.find((row) => row.item.type === "user_message")!;
    if (source.item.type !== "user_message") throw new Error("Expected user message fixture");
    const notification = {
      ...source,
      item: {
        ...source.item,
        type: "notification" as const,
        source: { kind: "background_task" as const },
        outcome: "completed" as const,
        summary: "Delegated task finished",
      },
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: fixture.visibleTurnItems.map((row) =>
        row === source ? notification : row,
      ),
      optimisticMessages: [],
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking,
      runningRunId: fixture.runId,
      activeTurnStartedAt: fixture.time(0),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(
      rows.some(
        (row) =>
          row.kind === "work" &&
          row.groupedEntries.some((entry) => entry.label === "Delegated task finished"),
      ),
    ).toBe(false);
    const fold = rows.find((row) => row.kind === "turn-fold");
    expect(fold).toBeDefined();
    const expanded = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking,
      runningRunId: fixture.runId,
      activeTurnStartedAt: fixture.time(0),
      expandedRunIds: new Set([fold!.runId]),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(
      expanded.some(
        (row) =>
          row.kind === "work" &&
          row.groupedEntries.some((entry) => entry.label === "Delegated task finished"),
      ),
    ).toBe(true);
  },
);

describe("live subagents after their parent turn settles", () => {
  const runId = RunId.make("parent-run");
  const threadId = ThreadId.make("parent-thread");
  const providerTurnId = ProviderTurnId.make("parent-provider-turn");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-06T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const projected = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  });
  const child = (
    id: string,
    second: number,
    status: OrchestrationV2TurnItem["status"],
    origin: "app_owned" | "provider_native" = "app_owned",
  ): OrchestrationV2TurnItem => ({
    ...base(id, second),
    status,
    completedAt: status === "running" ? null : at(second),
    type: "subagent",
    subagentId: NodeId.make(id),
    origin,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: origin === "app_owned" ? ThreadId.make(`${id}-thread`) : null,
    prompt: `Inspect ${id}`,
    result: null,
  });
  const rowsFor = (children: ReadonlyArray<OrchestrationV2TurnItem>) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: (
          [
            {
              ...base("user", 0),
              status: "completed",
              type: "user_message",
              messageId: MessageId.make("user"),
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              text: "Delegate the review",
              attachments: [],
            },
            {
              ...base("reasoning", 1),
              status: "completed",
              type: "reasoning",
              text: "Two children can split this.",
              streaming: false,
            },
            {
              ...base("command", 2),
              status: "completed",
              type: "command_execution",
              input: "pwd",
              output: "/repo",
              exitCode: 0,
            },
            ...children,
            {
              ...base("assistant", 8),
              status: "completed",
              type: "assistant_message",
              messageId: MessageId.make("assistant"),
              text: "Both children are running.",
              streaming: false,
            },
          ] satisfies OrchestrationV2TurnItem[]
        ).map(projected),
        optimisticMessages: [],
      }),
      latestRun: {
        runId,
        status: "completed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(8)),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

  it.each(["completed", "failed"] as const)(
    "keeps a %s child visible in its settled turn",
    (status) => {
      const rows = rowsFor([child("child", 3, status)]);
      expect(rows.some((row) => row.id === "child")).toBe(true);
      expect(rows.some((row) => row.kind === "turn-fold")).toBe(true);
    },
  );

  it("keeps a running child visible when a steer supersedes its attempt", () => {
    const attempt = {
      id: RunAttemptId.make("superseded-attempt"),
      runId,
      attemptOrdinal: 1,
      rootNodeId: NodeId.make("superseded-root"),
      status: "superseded" as const,
      completedAt: null,
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: (
        [
          {
            ...base("command", 2),
            status: "completed",
            type: "command_execution",
            input: "pwd",
            output: "/repo",
            exitCode: 0,
          },
          child("child", 3, "running"),
        ] satisfies OrchestrationV2TurnItem[]
      ).map(projected),
      optimisticMessages: [],
    }).map((entry) => ({ ...entry, attempt }));
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      latestRun: {
        runId,
        status: "running",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: null,
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.id)).toEqual([`attempt-fold:${attempt.id}`, "child"]);
  });
});

describe("parent run waiting on foreground subagents", () => {
  const runId = RunId.make("parent-run");
  const threadId = ThreadId.make("parent-thread");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-06T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: ProviderTurnId.make("parent-provider-turn"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const child = (id: string, second: number): OrchestrationV2TurnItem => ({
    ...base(id, second),
    status: "running",
    completedAt: null,
    type: "subagent",
    subagentId: NodeId.make(id),
    origin: "provider_native",
    driver: ProviderDriverKind.make("opencode"),
    providerInstanceId: ProviderInstanceId.make("opencode"),
    childThreadId: null,
    prompt: `Read ${id}`,
    result: null,
  });

  const liveRow = (
    later: ReadonlyArray<OrchestrationV2TurnItem>,
    toolCallVisibility?: "hideAll",
    children = [
      child("a", 2),
      { ...child("b", 3), status: "completed" as const, completedAt: at(3) },
      child("c", 4),
    ],
  ) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: (
          [
            {
              ...base("user", 0),
              status: "completed",
              type: "user_message",
              messageId: MessageId.make("user"),
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              text: "Research these in parallel",
              attachments: [],
            },
            {
              ...base("assistant", 1),
              status: "completed",
              type: "assistant_message",
              messageId: MessageId.make("assistant"),
              text: "Dispatching three subagents.",
              streaming: false,
            },
            ...children,
            ...later,
          ] satisfies OrchestrationV2TurnItem[]
        ).map((item) => ({
          position: item.ordinal,
          visibility: "local" as const,
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
        optimisticMessages: [],
      }),
      latestRun: {
        runId,
        status: "running",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: DateTime.formatIso(at(0)),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      ...(toolCallVisibility ? { toolCallVisibility } : {}),
    }).filter((row) => row.kind === "working" || row.kind === "thinking");
  const thinking = {
    kind: "working",
    id: "working-indicator-row",
    createdAt: DateTime.formatIso(at(0)),
  };

  it("names the running children while the open run has done nothing since launching them", () => {
    const waiting = { ...thinking, label: "Waiting on 2 subagents" };
    expect(liveRow([])).toEqual([waiting]);
    expect(liveRow([], "hideAll")).toEqual([waiting]);
    expect(liveRow([], undefined, [child("a", 2)])).toEqual([
      { ...waiting, label: "Waiting on a subagent" },
    ]);
  });

  // regression: #40551 a finished status after the children is the parent parking, not new work
  it("names the running children when the parent's finished status message follows them", () => {
    const status: OrchestrationV2TurnItem = {
      ...base("status", 5),
      status: "completed",
      type: "assistant_message",
      messageId: MessageId.make("status"),
      text: "Subagents launched; waiting for them to report back.",
      streaming: false,
    };
    expect(liveRow([status]).at(-1)).toEqual({ ...thinking, label: "Waiting on 2 subagents" });
    expect(liveRow([{ ...status, runId: RunId.make("other-run") }]).at(-1)).toEqual(thinking);
  });

  it("keeps Thinking when a hidden newer parent command follows the children", () => {
    const command: OrchestrationV2TurnItem = {
      ...base("command", 5),
      status: "running",
      completedAt: null,
      type: "command_execution",
      input: "sleep 5",
    };
    expect(liveRow([command], "hideAll")).toEqual([thinking]);
  });
});

describe("subagent continued by a later turn", () => {
  const threadId = ThreadId.make("parent-thread");
  const run1 = RunId.make("run-1");
  const run2 = RunId.make("run-2");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-09T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, runId: RunId, ordinal: number, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const user = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "user_message" as const,
    messageId: MessageId.make(id),
    createdBy: "user" as const,
    creationSource: "web" as const,
    inputIntent: "turn_start" as const,
    text: `Prompt ${id}`,
    attachments: [],
  });
  const assistant = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "assistant_message" as const,
    messageId: MessageId.make(id),
    text: `Answer ${id}`,
    streaming: false,
  });
  const reasoning = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "reasoning" as const,
    text: "Thinking",
    streaming: false,
  });
  const items: OrchestrationV2TurnItem[] = [
    user("prompt-1", run1, 1_000_001, 0),
    reasoning("reasoning-1", run1, 1_000_002, 1),
    {
      ...base("subagent", run2, 1_000_003, 2),
      completedAt: at(40),
      updatedAt: at(40),
      type: "subagent",
      subagentId: NodeId.make("subagent"),
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: null,
      prompt: "Research the bug",
      result: "Found it",
    },
    assistant("answer-1", run1, 1_000_004, 3),
    user("prompt-2", run2, 2_000_001, 30),
    reasoning("reasoning-2", run2, 2_000_002, 31),
    assistant("answer-2", run2, 2_000_003, 32),
    {
      ...base("send-message", run2, 2_000_004, 33),
      type: "dynamic_tool",
      toolName: "SendMessage",
      input: { to: "subagent" },
      output: "Sent",
    },
    assistant("closing-2", run2, 2_000_005, 41),
  ];

  it("keeps each turn's fold between its own prompt and answer", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item) => ({
          position: item.ordinal,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
        optimisticMessages: [],
      }),
      latestRun: {
        runId: run2,
        status: "completed",
        startedAt: DateTime.formatIso(at(30)),
        completedAt: DateTime.formatIso(at(41)),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.id)).toEqual([
      "prompt-1",
      `turn-fold:${run1}`,
      "subagent",
      "answer-1",
      "prompt-2",
      `turn-fold:${run2}`,
      "closing-2",
    ]);
  });
});

describe("live response status", () => {
  const fixture = makeStreamingTimelineFixture("Writing the answer.");
  const prompt = fixture.visibleTurnItems.find(
    (row) => row.item.id === TurnItemId.make("live-user-item"),
  )!;
  const command = fixture.visibleTurnItems.find(
    (row) => row.item.id === TurnItemId.make("live-work"),
  )!;
  const assistant = fixture.visibleTurnItems.find(
    (row) => row.item.id === TurnItemId.make("live-assistant-item"),
  )!;
  const commandItem = command.item;
  if (commandItem.type !== "dynamic_tool") throw new Error("Expected the fixture's tool item");
  const thought: OrchestrationV2ProjectedTurnItem = {
    ...command,
    sourceItemId: TurnItemId.make("live-thought"),
    item: {
      ...commandItem,
      id: TurnItemId.make("live-thought"),
      type: "reasoning",
      text: "Check the ordering first.",
      streaming: false,
    },
  };
  const liveCommand: OrchestrationV2ProjectedTurnItem = {
    ...command,
    item: { ...command.item, status: "running", completedAt: null },
  };
  const child: OrchestrationV2ProjectedTurnItem = {
    ...command,
    sourceItemId: TurnItemId.make("live-child"),
    item: {
      ...commandItem,
      id: TurnItemId.make("live-child"),
      type: "subagent",
      status: "running",
      completedAt: null,
      subagentId: NodeId.make("live-child"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: ThreadId.make("child-thread"),
      prompt: "Check the result",
      result: null,
    },
  };
  const rowsFor = (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [prompt, ...items],
        optimisticMessages: [],
      }),
      latestRun: {
        runId: fixture.runId,
        status: "running",
        startedAt: fixture.time(5),
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: fixture.time(5),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

  it.each([
    { name: "thinking", items: [] },
    { name: "running tools", items: [thought, liveCommand] },
    { name: "writing", items: [thought, liveCommand, assistant] },
    { name: "waiting for a subagent", items: [child] },
  ])("ends the live response with one status line while $name", ({ name, items }) => {
    const rows = rowsFor(items);
    expect(rows.filter((row) => row.kind === "working")).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ kind: "working", id: "working-indicator-row" });
    expect(rows.some((row) => row.kind === "thinking")).toBe(false);
    if (name === "writing") {
      expect(rows.at(-2)).toMatchObject({
        kind: "message",
        message: { role: "assistant", streaming: true },
      });
      expect(rows.find((row) => row.kind === "work-live")).toMatchObject({
        entry: { id: "live-work" },
        running: true,
      });
    }
  });
});

describe("findRunFirstRowIndex", () => {
  const runA = RunId.make("run-a");
  const runB = RunId.make("run-b");
  const message = (id: string, runId: RunId): MessagesTimelineRow => ({
    kind: "message",
    id,
    createdAt: "2026-10-23T09:00:00.000Z",
    message: {
      id: MessageId.make(id),
      role: "user",
      text: "",
      runId,
      createdAt: "2026-10-23T09:00:00.000Z",
      updatedAt: "2026-10-23T09:00:00.000Z",
      streaming: false,
    },
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
  });
  const fold = (id: string, runId: RunId): MessagesTimelineRow => ({
    kind: "turn-fold",
    id,
    createdAt: "2026-10-23T09:00:00.000Z",
    runId,
    label: "Worked for 12s",
    expanded: false,
  });

  it("lands on the first row of a round, even after other rounds follow it", () => {
    const rows = [message("a-1", runA), fold("b-fold", runB), message("b-1", runB)];
    expect(findRunFirstRowIndex(rows, runA)).toBe(0);
    expect(findRunFirstRowIndex(rows, runB)).toBe(1);
  });

  it("lands on the fold that stands in for a settled round", () => {
    expect(findRunFirstRowIndex([fold("a-fold", runA), message("b-1", runB)], runA)).toBe(0);
  });

  it("reports an unknown round as absent", () => {
    expect(findRunFirstRowIndex([message("a-1", runA)], runB)).toBe(-1);
  });
});
