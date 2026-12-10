import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  type VcsRef,
  type VcsStatusResult,
  type VcsStatusSlipJayLanding,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { resolveSlipJayCheckoutStatus } from "@t3tools/client-runtime/slipjay-checkout";
import { dedupeRemoteBranchesWithLocalMatches } from "@t3tools/shared/git";
import {
  isWorktreeChangeBlocked,
  resolveBranchSelectionTarget,
  resolveDraftEnvModeAfterBranchChange,
  resolveEnvironmentSelectionAfterBranchChange,
  resolveBranchToolbarValue,
  resolveConfirmedSelectedRef,
  resolveLocalCheckoutBranchMismatch,
  isSlipJayLandRefusal,
  resolveSlipJayLandAvailability,
  resolveSlipJayLandToast,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
  isBranchHoldCurrent,
} from "./BranchToolbar.logic";

const checkoutStatus = (overrides: Partial<VcsStatusResult>): VcsStatusResult => ({
  isRepo: false,
  otherVcsKind: "jj",
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "develop",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
  slipJay: { integration: "develop" },
  ...overrides,
});

const CWD = "/repo/.slipjay/workspaces/t3-29";

describe("SlipJay land", () => {
  it("offers Land only in a started thread's own workspace, and not mid-landing", () => {
    const workspaceStatus = (landing?: VcsStatusSlipJayLanding) =>
      resolveSlipJayCheckoutStatus(
        checkoutStatus({
          slipJay: {
            integration: "develop",
            workspace: { name: "t3-24", isIntegration: false },
            ...(landing === undefined ? {} : { landing }),
          },
        }),
        CWD,
      )!;
    const root = resolveSlipJayCheckoutStatus(
      checkoutStatus({
        slipJay: { integration: "develop", workspace: { name: "default", isIntegration: true } },
      }),
      CWD,
    )!;
    expect(resolveSlipJayLandAvailability(workspaceStatus(), false)).toBe("available");
    expect(resolveSlipJayLandAvailability(workspaceStatus(), true)).toBeNull();
    expect(resolveSlipJayLandAvailability(root, false)).toBeNull();
    expect(
      resolveSlipJayLandAvailability(
        workspaceStatus({ operationId: "op_a", status: "active", stage: "verifying", live: true }),
        false,
      ),
    ).toBe("landing");
    expect(
      resolveSlipJayLandAvailability(
        workspaceStatus({ operationId: "op_a", status: "failed", stage: "gate", live: true }),
        false,
      ),
    ).toBe("available");
  });

  it("tells a refused land from a lost connection to a running one", () => {
    expect(isSlipJayLandRefusal({ _tag: "SlipJayCommandError", detail: "not a workspace" })).toBe(
      true,
    );
    expect(isSlipJayLandRefusal({ _tag: "EnvironmentAuthorizationError" })).toBe(true);
    expect(isSlipJayLandRefusal({ _tag: "EnvironmentRpcUnavailableError" })).toBe(false);
    expect(isSlipJayLandRefusal(new Error("socket closed"))).toBe(false);
  });

  it("reports a land in SlipJay's own words", () => {
    expect(
      resolveSlipJayLandToast({
        landed: false,
        verdict: "failed",
        operationId: "op_a",
        commitId: null,
        messages: ["[runner r] failed at verifying: tests failed"],
      }),
    ).toEqual({
      type: "error",
      title: "Land failed",
      description: "[runner r] failed at verifying: tests failed",
    });
    // Following an older commit reports that commit as landed, not this workspace's change.
    expect(
      resolveSlipJayLandToast({
        landed: false,
        verdict: "landed",
        operationId: "op_a",
        commitId: "abc1234def",
        messages: [
          "[runner r] followed an older commit (abc); land again to publish your current commit",
        ],
      }),
    ).toMatchObject({ type: "error", title: "Not landed" });
    expect(
      resolveSlipJayLandToast({
        landed: true,
        verdict: "landed",
        operationId: "op_a",
        commitId: "abc1234def",
        messages: ["Kept landed workspace t3-24: in use by a live process: pid 1 (node)"],
      }),
    ).toEqual({
      type: "success",
      title: "Landed abc1234",
      description: "Kept landed workspace t3-24: in use by a live process: pid 1 (node)",
    });
  });

  it("carries the workspace's landing from its status", () => {
    const landing: VcsStatusSlipJayLanding = {
      operationId: "op_a",
      status: "active",
      stage: "queued",
      live: true,
    };
    const status = resolveSlipJayCheckoutStatus(
      checkoutStatus({
        slipJay: {
          integration: "develop",
          workspace: { name: "t3-29", isIntegration: false },
          landing,
        },
      }),
      CWD,
    )!;
    expect(status.landing).toEqual(landing);
    expect(status.cwd).toBe(CWD);
  });
});

describe("resolveDraftEnvModeAfterBranchChange", () => {
  it("switches to local mode when returning from an existing worktree to the main worktree", () => {
    expect(
      resolveDraftEnvModeAfterBranchChange({
        nextWorktreePath: null,
        currentWorktreePath: "/repo/.t3/worktrees/feature-a",
        effectiveEnvMode: "worktree",
      }),
    ).toBe("local");
  });

  it("uses worktree mode when selecting a ref already attached to a worktree", () => {
    expect(
      resolveDraftEnvModeAfterBranchChange({
        nextWorktreePath: "/repo/.t3/worktrees/feature-a",
        currentWorktreePath: null,
        effectiveEnvMode: "local",
      }),
    ).toBe("worktree");
  });
});

describe("resolveEnvironmentSelectionAfterBranchChange", () => {
  it.each([
    ["a remote base keeps Auto balance", false, true, undefined, "auto"],
    ["a remote base keeps a hand-picked machine", false, true, "manual", "manual"],
    ["the default base fill keeps Auto balance", true, false, "auto", "auto"],
    ["a local branch pins its machine", false, false, "auto", "manual"],
  ] as const)("%s", (_label, automatic, remoteBase, current, expected) => {
    expect(resolveEnvironmentSelectionAfterBranchChange({ automatic, remoteBase, current })).toBe(
      expected,
    );
  });
});

describe("resolveBranchToolbarValue", () => {
  it.each([
    ["the checkout's branch", "local", null, "feature", "feature"],
    ["the thread's branch until status loads", "local", null, undefined, "main"],
    ["the new worktree's base, not the checkout's", "worktree", null, null, "main"],
  ] as const)("shows %s", (_label, envMode, activeWorktreePath, currentGitBranch, expected) => {
    expect(
      resolveBranchToolbarValue({
        envMode,
        activeWorktreePath,
        activeThreadBranch: "main",
        currentGitBranch,
      }),
    ).toBe(expected);
  });
});

describe("resolveLocalCheckoutBranchMismatch", () => {
  it("detects when a local thread is associated with a different branch than the checkout", () => {
    expect(
      resolveLocalCheckoutBranchMismatch({
        effectiveEnvMode: "local",
        activeWorktreePath: null,
        activeThreadBranch: "feature/thread",
        currentGitBranch: "feature/current",
      }),
    ).toEqual({
      threadBranch: "feature/thread",
      currentBranch: "feature/current",
    });
  });
});

describe("dedupeRemoteBranchesWithLocalMatches", () => {
  it.each([
    ["feature/demo", "origin/feature/demo", true],
    ["feature/demo", "feature/demo", false],
  ])("filters origin ref %s / %s (hidden: %s)", (localName, remoteName, hidden) => {
    const input: VcsRef[] = [
      {
        name: localName,
        current: false,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: remoteName,
        isRemote: true,
        remoteName: "origin",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: "origin/feature/remote-only",
        isRemote: true,
        remoteName: "origin",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
    ];

    const result = dedupeRemoteBranchesWithLocalMatches(input);
    const expected = hidden ? [input[0], input[2]] : input;
    expect(result).toEqual(expected);
    for (const [index, ref] of result.entries()) {
      expect(ref).toBe(expected[index]);
    }
  });
});

describe("resolveBranchSelectionTarget", () => {
  it("reuses an existing secondary worktree for the selected ref", () => {
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo/nested-checkout/packages/app",
        activeProjectCheckoutRoot: "/repo/nested-checkout",
        activeWorktreePath: null,
        refName: { isDefault: true, worktreePath: "/repo" },
      }),
    ).toEqual({
      checkoutCwd: "/repo",
      nextWorktreePath: "/repo",
      reuseExistingWorktree: true,
      staysInActiveCheckout: false,
    });
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo",
        activeWorktreePath: "/repo/.t3/worktrees/feature-a",
        refName: {
          isDefault: false,
          worktreePath: "/repo/.t3/worktrees/feature-b",
        },
      }),
    ).toEqual({
      checkoutCwd: "/repo/.t3/worktrees/feature-b",
      nextWorktreePath: "/repo/.t3/worktrees/feature-b",
      reuseExistingWorktree: true,
      staysInActiveCheckout: false,
    });
  });

  it("switches back to the main repo when the ref already lives there", () => {
    // A subdirectory project's own checkout is reported at the repository root.
    // The checkout root is undefined until the project's status loads.
    for (const [activeProjectCwd, activeWorktreePath, activeProjectCheckoutRoot] of [
      ["/repo", "/repo/.t3/worktrees/feature-a", "/repo"],
      ["/repo/packages/app", "/repo/.t3/worktrees/feature-a", "/repo"],
      ["/repo/packages/app", null, "/repo"],
      ["/repo/packages/app", "/repo/.t3/worktrees/feature-a", undefined],
      ["/repo/packages/app", null, undefined],
    ] as const) {
      expect(
        resolveBranchSelectionTarget({
          activeProjectCwd,
          activeProjectCheckoutRoot,
          activeWorktreePath,
          refName: {
            isDefault: true,
            worktreePath: "/repo",
          },
        }),
      ).toEqual({
        checkoutCwd: "/repo",
        nextWorktreePath: null,
        reuseExistingWorktree: true,
        // A ref listed in the thread's own checkout may be stale, so it is checked out, not assumed.
        staysInActiveCheckout: activeWorktreePath === null,
      });
    }
  });

  it("keeps checkout in the current worktree for non-default refs", () => {
    expect(
      resolveBranchSelectionTarget({
        activeProjectCwd: "/repo",
        activeWorktreePath: "/repo/.t3/worktrees/feature-a",
        refName: {
          isDefault: false,
          worktreePath: null,
        },
      }),
    ).toEqual({
      checkoutCwd: "/repo/.t3/worktrees/feature-a",
      nextWorktreePath: "/repo/.t3/worktrees/feature-a",
      reuseExistingWorktree: false,
      staysInActiveCheckout: true,
    });
  });
});

describe("isWorktreeChangeBlocked", () => {
  const runtime = (status: "preparing" | "running" | "completed") => ({
    status,
    activeRunId: status === "completed" ? null : RunId.make("run"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
  });

  it.each([
    ["preparing", "/repo/wt-a", null, true],
    ["running", "/repo/wt-a", "/repo/wt-b", true],
    ["running", "/repo/wt-a", "/repo/wt-a", false],
    ["completed", "/repo/wt-a", null, false],
  ] as const)(
    "a %s turn moving %s -> %s is blocked: %s",
    (status, currentWorktreePath, nextWorktreePath, blocked) => {
      expect(
        isWorktreeChangeBlocked({
          runtime: runtime(status),
          currentWorktreePath,
          nextWorktreePath,
        }),
      ).toBe(blocked);
    },
  );
});

describe("shouldIncludeBranchPickerItem", () => {
  it("matches a Greek branch when the lowercased query ends in final sigma", () => {
    for (const normalizedQuery of ["feature/ΟΣ".toLowerCase(), "feature/οσ"]) {
      expect(
        shouldIncludeBranchPickerItem({
          itemValue: "feature/ΟΣΑ",
          normalizedQuery,
          createBranchItemValue: null,
          checkoutPullRequestItemValue: null,
        }),
      ).toBe(true);
    }
  });
});

describe("isBranchHoldCurrent", () => {
  const environmentId = EnvironmentId.make("env-a");
  const hold = {
    branch: "feature",
    environmentId,
    checkouts: [{ cwd: "/repo", replaces: "main" }],
  };
  const current = { canonicalBranch: "main", environmentId, cwd: "/repo" };

  it("keeps showing the checked-out branch while status still reports the old one", () => {
    expect(isBranchHoldCurrent(hold, current)).toBe(true);
  });

  it("lets go once status moves, even to a different branch than the checkout", () => {
    for (const canonicalBranch of ["feature", "other", null]) {
      expect(isBranchHoldCurrent(hold, { ...current, canonicalBranch })).toBe(false);
    }
  });
});

describe("sanitizeNewRefName", () => {
  it("collapses a run of whitespace into a single dash", () => {
    expect(sanitizeNewRefName("new   branch")).toBe("new-branch");
  });
});

describe("resolveConfirmedSelectedRef", () => {
  const listed: VcsRef = {
    name: "previous",
    isRemote: false,
    current: false,
    isDefault: false,
    worktreePath: "/worktree-b",
  };

  it.each([
    [
      "the claimed worktree still has it checked out",
      [{ ...listed, current: true }],
      "/worktree-b",
    ],
    ["the claimed worktree lists it but not as current", [listed], null],
  ] as const)("%s", (_label, refs, expected) => {
    expect(resolveConfirmedSelectedRef(listed, refs === null ? null : { refs }).worktreePath).toBe(
      expected,
    );
  });
});
