import * as DocumentText from "../provider/DocumentText.ts";
/**
 * Forge Home and person-note delivery use the person's delegated Weave connection. The delegation
 * stays on the server. An outbox survives restarts; deterministic command, message and thread
 * ids let retries recover a send or launch whose delivery report did not reach Weave.
 */
import {
  ForgeHomeArcReview,
  ForgeHomeError,
  ForgeHomeInboxGroup,
  ForgeHomeLandingStage,
  ForgeHomeNoteKind,
  type ForgeHome as ForgeHomeView,
  type ForgeHomeDecideInput,
  type ForgeHomeDecideResult,
  type ForgeHomeItem,
  type ForgeHomeNeed,
  type ForgeHomeState,
  CommandId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { forgeItemUrl } from "@t3tools/shared/forgeLinks";
import { weaveRepositoryKeyOf } from "@t3tools/shared/projectIdentity";
import { currentWeaveOrigin, sameWeaveAddress } from "@t3tools/shared/weaveOrigins";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as Project from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import {
  BUILD_MAX_REREAD_INTERVAL_MS,
  BUILD_REREAD_INTERVAL_MS,
  fingerprintOf,
  nextInterval,
  type Cadence,
} from "./ForgeWorkItems.ts";
import * as WeaveAgentConnections from "./WeaveAgentConnections.ts";

/** Where older T3 versions kept a separate decision token; removed at startup now the Weave connection decides. */
const RETIRED_STORE_NAME = "hq-build-decisions";
/** A delivery that fails is tried again after this, doubling to the Forge re-read cap. */
const DELIVERY_RETRY_MS = 5_000;
/** Page size for Home UI/summary polling; older Weave servers ignore `limit` and return all items. */
export const HOME_PAGE_LIMIT = 10;
/** Cap on Home re-read backoff after consecutive 401 refusals. */
const REFUSED_MAX_REREAD_INTERVAL_MS = 60 * 60_000;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** Weave's own `Item` fields Forge Home names a Spec by. The rest of its view is left out. */
const WeaveItem = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  ref: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.String,
  status: Schema.String,
});
const WeaveCard = Schema.Struct({
  bodyRevision: Schema.Int,
  published: Schema.Array(Schema.Struct({ repository: Schema.String, revision: Schema.String })),
  reviewRunId: Schema.String,
});
const WeaveInbox = Schema.Struct({
  group: ForgeHomeInboxGroup,
  label: Schema.String,
  detail: Schema.String,
  since: Schema.NullOr(Schema.String),
});
const inboxField = { inbox: Schema.optional(WeaveInbox) };
const WeaveAcceptance = Schema.Struct({
  ...inboxField,
  kind: Schema.Literal("acceptance"),
  spec: Schema.Struct({
    ...WeaveItem.fields,
    readiness: Schema.Struct({
      rows: Schema.Array(
        Schema.Struct({
          rowId: Schema.String,
          text: Schema.String,
          verdict: Schema.Literals(["met", "not_met", "missing", "stale"]),
          evidence: Schema.NullOr(Schema.String),
        }),
      ),
      // An older Weave server sends no checks; its card shows none.
      checks: Schema.optional(
        Schema.Array(Schema.Struct({ label: Schema.String, met: Schema.NullOr(Schema.Boolean) })),
      ),
    }),
    reviewSummary: Schema.optional(Schema.NullOr(Schema.String)),
    tryIt: Schema.optional(Schema.NullOr(Schema.String)),
    card: Schema.optional(Schema.NullOr(WeaveCard)),
    resolvedFindings: Schema.optional(
      Schema.Array(
        Schema.Struct({
          // Weave's review finding says what it was in `summary`.
          finding: Schema.Struct({ summary: Schema.String }),
        }),
      ),
    ),
  }),
  // The Proposed Decisions this Spec proposed (YardSmith YS-277), which Weave nests in its card rather
  // than listing on their own; a Weave server from before sends none.
  decisions: Schema.optional(Schema.Array(WeaveItem)),
});
const WeaveDecisionNeed = Schema.Struct({
  ...inboxField,
  kind: Schema.Literals(["decision", "decision_challenge"]),
  decision: WeaveItem,
  challengedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
const WeaveArcNeed = Schema.Struct({
  ...inboxField,
  kind: Schema.Literal("arc_review"),
  arc: WeaveItem,
  since: Schema.optional(Schema.NullOr(Schema.String)),
  readyToClose: Schema.optional(Schema.Boolean),
  review: Schema.optional(Schema.NullOr(ForgeHomeArcReview)),
});
const WeaveHome = Schema.Struct({
  needsYou: Schema.Array(Schema.Unknown),
  recentlyLanded: Schema.optional(
    Schema.Array(
      Schema.Struct({
        spec: Schema.Struct({
          id: Schema.String,
          number: Schema.Int,
          ref: Schema.optionalKey(Schema.NullOr(Schema.String)),
          title: Schema.String,
          project: Schema.NullOr(Schema.String),
        }),
        stage: ForgeHomeLandingStage,
        label: Schema.String,
        at: Schema.String,
      }),
    ),
  ),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
  total: Schema.optional(Schema.Int),
});
const decodeHome = Schema.decodeUnknownOption(WeaveHome);
const decodeAcceptance = Schema.decodeUnknownOption(WeaveAcceptance);
const decodeArcNeed = Schema.decodeUnknownOption(WeaveArcNeed);
const decodeDecisionNeed = Schema.decodeUnknownOption(WeaveDecisionNeed);

const WeaveDecided = Schema.Struct({
  finding: Schema.NullOr(Schema.Struct({ id: Schema.String, note: Schema.String })),
  leadThread: Schema.NullOr(Schema.Struct({ harness: Schema.String, sessionRef: Schema.String })),
  spec: WeaveItem,
});
const decodeDecided = Schema.decodeUnknownOption(WeaveDecided);
const WeaveOutcome = Schema.Struct({
  status: Schema.String,
  code: Schema.optional(Schema.String),
  value: Schema.optional(Schema.Unknown),
});
const decodeOutcome = Schema.decodeUnknownOption(WeaveOutcome);

const itemOf = (item: typeof WeaveItem.Type): ForgeHomeItem => ({
  id: item.id,
  number: item.number,
  ref: item.ref ? item.ref : null,
  title: item.title,
  status: item.status,
});

const inboxOf = (
  inbox: typeof WeaveInbox.Type | undefined,
  group: ForgeHomeNeed["group"],
  detail: string | null = null,
  since: string | null = null,
  fallbackLabel?: string,
) => ({
  group: inbox?.group ?? group,
  reasonLabel:
    inbox?.label ??
    fallbackLabel ??
    { accept: "Accept", answer: "Answer", review: "Review" }[group],
  reasonDetail: inbox?.detail ?? detail ?? "",
  since: inbox === undefined ? since : inbox.since,
});

const refusalMessages: Record<string, string> = {
  send_back_note_required: "Add a note to send this back.",
  acceptance_card_stale: "This Spec changed after the card was shown.",
  weave_access_denied: "Weave no longer lets this account use Forge.",
};

const weaveErrorMessage = (code: string | undefined) =>
  (code === undefined ? undefined : refusalMessages[code]) ??
  (code === undefined ? "Weave refused that." : `Weave refused that (${code}).`);

export class ForgeHome extends Context.Service<
  ForgeHome,
  {
    /** Forge Home as the button shows it; Weave is asked at most as often as Forge items are. */
    readonly read: Effect.Effect<ForgeHomeState>;
    /** Resolves once any refresh of Home from Weave begun by a read has finished. */
    readonly refreshed: Effect.Effect<void>;
    /** Accept or Send back as the person; a Send back's note is then delivered to the lead. */
    readonly decide: (
      input: ForgeHomeDecideInput,
    ) => Effect.Effect<ForgeHomeDecideResult, ForgeHomeError>;
    /** Claims, delivers and reports pending person notes; the retry loop runs this. */
    readonly settleDeliveries: Effect.Effect<{ readonly failed: number }>;
  }
>()("t3/weave/ForgeHome") {}

/**
 * Home is one projection of every Spec, so no single agent's write expires it: only its own
 * cadence does, and a person's own decision forgets it.
 */
interface CachedHome extends Cadence {
  readonly key: string;
  readonly state: ForgeHomeState;
  readonly attemptedAt: number;
}

interface DeliveryRow {
  readonly findingId: string;
  readonly specLabel: string;
  readonly itemId: string | null;
  readonly itemTitle: string | null;
  readonly note: string;
  readonly leadHarness: string | null;
  readonly leadSessionRef: string | null;
  readonly state: "pending" | "delivered" | "undeliverable";
  readonly detail: string | null;
  readonly reportedAt: string | null;
  /** The Weave that recorded the finding; only it is told how delivery went. */
  readonly weaveOrigin: string;
  readonly noteKind: ForgeHomeNoteKind;
  /** The Proposed Decision a `decision` note was sent back on (YS-277), as `#N “title”`. */
  readonly decisionLabel: string | null;
  readonly specProject: string | null;
  readonly specNumber: number | null;
  readonly claimed: number;
  readonly deliveredThreadId: string | null;
  /** Which version of the row a pass read; every write it makes is conditional on it. */
  readonly revision: number;
  /** Queued before notes were keyed by Weave: it keeps the thread and message ids it used then. */
  readonly legacyIds: number;
}

/** A note is one Weave's: another Weave, say a clone, can list the same id with its own lead and text. */
interface NoteKey {
  readonly weaveOrigin: string;
  readonly findingId: string;
}

/** The notes one Weave confirmed this environment holds, by that Weave's address. */
interface ConfirmedClaims {
  readonly origin: string;
  readonly ids: ReadonlySet<string>;
}

const isArcNoteKind = (kind: ForgeHomeNoteKind) =>
  kind === "arc_review_revise" || kind === "arc_review_decline";

const WeaveNoteItem = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  ref: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
});

const WeaveNoteArc = Schema.Struct({
  ...WeaveNoteItem.fields,
  cycle: Schema.Int,
  reviewRevision: Schema.NullOr(Schema.Int),
});

const WeaveNote = Schema.Struct({
  id: Schema.String,
  note: Schema.String,
  kind: ForgeHomeNoteKind,
  decision: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        number: Schema.Int,
        ref: Schema.optional(Schema.NullOr(Schema.String)),
        title: Schema.String,
      }),
    ),
  ),
  spec: Schema.NullOr(WeaveNoteItem),
  arc: Schema.optional(Schema.NullOr(WeaveNoteArc)),
  leadThread: Schema.NullOr(Schema.Struct({ harness: Schema.String, sessionRef: Schema.String })),
  claim: Schema.NullOr(Schema.Struct({ environmentId: Schema.String })),
});
const decodeNoteList = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Array(Schema.Unknown),
    Schema.Struct({ notes: Schema.Array(Schema.Unknown) }),
  ]),
);
const decodeNote = Schema.decodeUnknownOption(WeaveNote);
const decodeNoteId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));
/**
 * Each note decodes on its own, so one of a kind this build does not know is skipped, never the rest.
 * `listed` holds every listed id, read or not: a note missing from it is no longer pending in Weave.
 */
const decodeNotes = (value: unknown) =>
  decodeNoteList(value).pipe(
    Option.map((list) => {
      const raws = "notes" in list ? list.notes : list;
      const notes = raws.flatMap((raw) => {
        const note = decodeNote(raw);
        if (Option.isNone(note)) return [];
        const hasSubject = isArcNoteKind(note.value.kind)
          ? note.value.arc != null && note.value.spec === null
          : note.value.spec !== null && note.value.arc == null;
        return hasSubject ? [note.value] : [];
      });
      const listed = new Set(
        raws.flatMap((raw) => Option.toArray(Option.map(decodeNoteId(raw), (found) => found.id))),
      );
      return { notes, listed };
    }),
  );

/**
 * Tags a note's thread-side ids with its Weave's whole origin, so http and https on one host stay
 * apart and an address that Weave moved from tags the same. Bytes other than letters, digits, `.`
 * and `-` become `_` and two hex digits: the tag never holds the `:` or `/` that ids are split on.
 */
export const weaveNoteTag = (origin: string) =>
  Array.from(new TextEncoder().encode(currentWeaveOrigin(origin)), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9.-]/.test(char) ? char : `_${byte.toString(16).padStart(2, "0")}`;
  }).join("");

/**
 * The note's own fallback thread, and one send id per target thread: a send to a new target never
 * replays, or moves, another's, and two Weaves' notes with the same id never replay each other's.
 */
const noteIdsOf = (row: Pick<DeliveryRow, "findingId" | "weaveOrigin" | "legacyIds">) => {
  const key =
    row.legacyIds !== 0 ? row.findingId : `${weaveNoteTag(row.weaveOrigin)}:${row.findingId}`;
  return {
    fallbackThread: `build-note:${key}`,
    send: (threadId: string) => `build-send-back:${key}:${threadId}`,
  };
};

/**
 * The T3 thread a Forge lead session names: harness `t3code` or `t3`, with a bare thread
 * id (how T3 leads report themselves) or `<environment>/<thread>` (how T3 reports a delivered note).
 * Null for any other harness or form; `environmentId` is null for a bare thread id, meaning this
 * environment.
 */
export const leadThreadOf = (lead: { readonly harness: string; readonly sessionRef: string }) => {
  if (lead.harness !== "t3code" && lead.harness !== "t3") return null;
  const parts = lead.sessionRef.split("/");
  if (parts.some((part) => part === "") || parts.length > 2) return null;
  return parts.length === 2
    ? { environmentId: parts[0]!, threadId: parts[1]! }
    : { environmentId: null, threadId: parts[0]! };
};

const sendBackMessageText = (input: { readonly specLabel: string; readonly note: string }) =>
  [
    `Your owner sent ${input.specLabel} back from Forge.`,
    "",
    `Their note: ${input.note}`,
    "",
    `This is a blocking finding on ${input.specLabel}: fix what it says and land the change, then it can be judged again.`,
  ].join("\n");

/** This environment's Forge session reference for one of its threads, as Forge records a lead or a delivery. */
const t3SessionRefOf = (environmentId: string, threadId: string) => ({
  harness: "t3code",
  sessionRef: `${environmentId}/${threadId}`,
});

/**
 * A Revise note names the receiving thread for resubmission, including when delivery fell back
 * to a new thread. Forge routes the owner's next Revise or Decline to the submitted thread.
 */
const arcReviewThreadText = (thread: { readonly harness: string; readonly sessionRef: string }) =>
  `This thread, for \`submit_arc_review\`: pass \`thread: ${JSON.stringify(thread)}\` so your owner's Revise or Decline comes back here.`;

const claimedNoteBody = (row: DeliveryRow) => {
  const arcTarget = row.itemTitle ? `${row.specLabel} ${row.itemTitle}` : row.specLabel;
  switch (row.noteKind) {
    case "batch_failure":
      return `A promotion batch check failed on ${row.specLabel}'s landing: ${row.note}`;
    case "answer":
      return `Your owner answered your hold on ${row.specLabel}: ${row.note}`;
    case "gate_removal":
      return `${row.specLabel} was accepted. ${row.note}`;
    case "decision":
      return `Your owner sent back ${row.decisionLabel ? `Decision ${row.decisionLabel}, which` : "a Decision that"} ${row.specLabel} proposed, to revise or drop: ${row.note}`;
    case "arc_review_revise":
      return `Your owner asked for changes to the Arc review on ${arcTarget}: ${row.note}`;
    case "arc_review_decline":
      return `Your owner declined the Arc review on ${arcTarget} and kept the Arc open: ${row.note}`;
    case "send_back":
      return `Your owner sent ${row.specLabel} back: ${row.note}`;
  }
};

const claimedNoteMessageText = (
  row: DeliveryRow,
  thread: { readonly harness: string; readonly sessionRef: string },
) => {
  const text = claimedNoteBody(row);
  return row.noteKind === "arc_review_revise" ? `${text}\n\n${arcReviewThreadText(thread)}` : text;
};

const notConnected = new ForgeHomeError({
  reason: "not_connected",
  message: "T3 is not connected to Weave. Connect it in Settings → Weave → Connect to Weave.",
});

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const weave = yield* WeaveAgentConnections.WeaveAgentConnections;
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* Project.ProjectService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const launchContext = yield* Effect.context<
    FileSystem.FileSystem | ServerConfig.ServerConfig | DocumentText.DocumentText
  >();
  const lock = yield* KeyedLock.make<string>();
  const scope = yield* Effect.scope;
  let refreshing: Fiber.Fiber<unknown> | undefined;
  let cached: CachedHome | undefined;

  /** One call to Weave's decisions endpoint as the person. A transport failure carries nothing. */
  const post = (body: Record<string, unknown>, origin?: string) =>
    weave.decide({ body, ...(origin === undefined ? {} : { origin }) }).pipe(
      Effect.map((response) => ({
        ...response,
        outcome: decodeJson(response.text).pipe(Option.flatMap(decodeOutcome)),
      })),
    );

  const stateOf = (
    origin: string | null,
    status: ForgeHomeState["status"],
    home: ForgeHomeView | null,
    readAt: string | null,
  ): ForgeHomeState => ({
    status,
    origin,
    buildUrl: origin === null ? null : `${origin}/build`,
    home,
    readAt,
  });

  // An older Weave is asked again after a while, so updating Weave needs no T3 restart.
  let capabilities: { key: string; notes: boolean; at: number } | undefined;
  const probe = Effect.fn("ForgeHome.probe")(
    function* () {
      const connection = yield* weave.read;
      if (connection === null) return { notes: false };
      const now = yield* Clock.currentTimeMillis;
      if (
        capabilities?.key === connection.connection &&
        (capabilities.notes || now - capabilities.at < Duration.toMillis(Duration.minutes(5)))
      )
        return capabilities;
      const response = yield* post({ action: "notes", undelivered: true }, connection.origin);
      const raw = decodeJson(response.text);
      const invalid =
        response.status === 400 &&
        Option.exists(
          raw,
          (value) =>
            typeof value === "object" &&
            value !== null &&
            "error" in value &&
            value.error === "action_invalid",
        );
      if (
        invalid ||
        (response.status === 200 &&
          Option.exists(response.outcome, (o) => o.status === "succeeded"))
      ) {
        capabilities = { key: response.connection, notes: !invalid, at: now };
      }
      return capabilities?.key === connection.connection ? capabilities : { notes: false };
    },
    (effect) => lock.withLock("capabilities", effect),
  );

  const viewOf = (
    home: typeof WeaveHome.Type,
    origin: string,
    supported: { notes: boolean },
  ): { view: ForgeHomeView; unreadKinds: ReadonlyArray<string> } => {
    const unreadKinds: string[] = [];
    const challenges = new Map(
      home.needsYou.flatMap((raw) => {
        const need = decodeDecisionNeed(raw);
        return Option.isSome(need) && need.value.kind === "decision_challenge"
          ? [[need.value.decision.id, need.value] as const]
          : [];
      }),
    );
    // A Proposed Decision Weave nests in its Specs' cards is listed once, after the first of them.
    const listed = new Set<string>();
    const decisionNeed = (
      item: typeof WeaveItem.Type,
      need?: typeof WeaveDecisionNeed.Type,
    ): ReadonlyArray<ForgeHomeNeed> => {
      if (listed.has(item.id)) return [];
      listed.add(item.id);
      const decision = challenges.get(item.id) ?? need;
      const target = decision?.decision ?? item;
      const kind = decision?.kind ?? "decision";
      const detail = kind === "decision_challenge" ? (decision?.inbox?.detail ?? null) : null;
      return [
        {
          ...inboxOf(
            decision?.inbox,
            kind === "decision_challenge" ? "answer" : "review",
            detail,
            decision?.challengedAt ?? null,
          ),
          kind,
          spec: itemOf(target),
          url: forgeItemUrl(origin, target.number),
          detail,
        },
      ];
    };
    const needsYou = home.needsYou.flatMap((raw): ReadonlyArray<ForgeHomeNeed> => {
      const acceptance = decodeAcceptance(raw);
      if (Option.isSome(acceptance)) {
        const spec = acceptance.value.spec;
        const card = spec.card ?? null;
        return [
          {
            ...inboxOf(acceptance.value.inbox, "accept", spec.reviewSummary ?? null),
            kind: "acceptance",
            spec: itemOf(spec),
            url: forgeItemUrl(origin, spec.number),
            repositories: [...new Set((card?.published ?? []).map((source) => source.repository))],
            checks: spec.readiness.checks ?? [],
            reviewSummary: spec.reviewSummary ?? null,
            tryIt: spec.tryIt ?? null,
            rows: spec.readiness.rows,
            card,
            resolvedFindings: (spec.resolvedFindings ?? []).map(({ finding }) => ({
              title: finding.summary,
            })),
          },
          ...(acceptance.value.decisions ?? []).flatMap((item) => decisionNeed(item)),
        ];
      }
      const decision = decodeDecisionNeed(raw);
      if (Option.isSome(decision)) return decisionNeed(decision.value.decision, decision.value);
      const arc = decodeArcNeed(raw);
      if (Option.isSome(arc)) {
        const review = arc.value.review ?? null;
        const readyToClose = (arc.value.readyToClose ?? false) || review !== null;
        const detail =
          review?.state === "review_ready"
            ? (arc.value.inbox?.detail ??
              review.verdict ??
              "No Specs left to build or accept: close it or add a follow-on Spec")
            : review?.state === "no_reviewer"
              ? (arc.value.inbox?.detail ?? "No reviewer reached: open in Weave to close manually")
              : readyToClose
                ? (arc.value.inbox?.detail ??
                  "No Specs left to build or accept: close it or add a follow-on Spec")
                : "Review date reached: continue or close";
        const fallbackLabel =
          review?.state === "review_ready"
            ? "Review ready"
            : review?.state === "no_reviewer"
              ? "No reviewer reached"
              : undefined;
        return [
          {
            ...inboxOf(arc.value.inbox, "review", detail, arc.value.since ?? null, fallbackLabel),
            kind: arc.value.kind,
            spec: itemOf(arc.value.arc),
            // Each action adds its own `?act=`.
            url: forgeItemUrl(origin, arc.value.arc.number),
            detail,
            ...(readyToClose ? { readyToClose: true } : {}),
            ...(review === null ? {} : { review }),
          },
        ];
      }
      unreadKinds.push(
        typeof raw === "object" && raw !== null && "kind" in raw
          ? String(raw.kind).slice(0, 80)
          : "?",
      );
      return [];
    });
    const count =
      home.nextCursor != null &&
      home.nextCursor !== "" &&
      home.total !== undefined &&
      home.total > needsYou.length
        ? home.total
        : needsYou.length;
    return {
      unreadKinds,
      view: {
        needsYou,
        recentlyLanded: (home.recentlyLanded ?? []).map((landing) => ({
          spec: itemOf({ ...landing.spec, status: "landed" }),
          url: forgeItemUrl(origin, landing.spec.number),
          stage: landing.stage,
          stageLabel: landing.label,
          at: landing.at,
        })),
        count,
        capabilities: { notes: supported.notes },
      },
    };
  };

  const isoNow = Clock.currentTimeMillis.pipe(
    Effect.map((now) => DateTime.formatIso(DateTime.makeUnsafe(now))),
  );

  const isFresh = (previous: CachedHome, now: number) =>
    now - previous.attemptedAt < previous.intervalMs;

  /** Asks Weave for Home unless the last answer is still within its cadence. */
  const refreshHome = lock.withLock(
    "home",
    Effect.gen(function* () {
      const connected = yield* weave.read.pipe(Effect.orElseSucceed(() => null));
      if (connected === null) {
        cached = undefined;
        return stateOf(null, "not_connected", null, null);
      }
      const now = yield* Clock.currentTimeMillis;
      const previous = cached?.key === connected.connection ? cached : undefined;
      const reconnected = previous?.state.status === "invalid_token" && !connected.refused;
      if (previous !== undefined && !reconnected && isFresh(previous, now)) return previous.state;
      const answered = yield* post({ action: "home", limit: HOME_PAGE_LIMIT }).pipe(Effect.result);
      if (answered._tag === "Failure" && answered.failure.reason === "not_connected") {
        cached = undefined;
        return stateOf(null, "not_connected", null, null);
      }
      const response = answered._tag === "Success" ? Option.some(answered.success) : Option.none();
      // The connection that answered, which a reconnect since `read` may have changed.
      const key = Option.isSome(response) ? response.value.connection : connected.connection;
      const origin = Option.isSome(response) ? response.value.origin : connected.origin;
      const fresh = key === connected.connection ? previous : undefined;
      const value =
        Option.isSome(response) && response.value.status === 200
          ? response.value.outcome.pipe(
              Option.filter((outcome) => outcome.status === "succeeded"),
              Option.flatMap((outcome) => decodeHome(outcome.value)),
            )
          : Option.none();
      if (Option.isSome(value)) {
        const supported = yield* probe().pipe(Effect.orElseSucceed(() => ({ notes: false })));
        const { view, unreadKinds } = viewOf(value.value, origin, supported);
        if (unreadKinds.length > 0)
          yield* Effect.logWarning("Forge Home has needs T3 could not read", {
            dropped: unreadKinds.length,
            kinds: unreadKinds,
          });
        const fingerprint = fingerprintOf(view);
        cached = {
          key,
          attemptedAt: now,
          fingerprint,
          intervalMs: nextInterval(fresh, fingerprint),
          state: stateOf(origin, "ready", view, DateTime.formatIso(DateTime.makeUnsafe(now))),
        };
        return cached.state;
      }
      const refused = Option.isSome(response) && response.value.status === 401;
      if (!refused)
        yield* Effect.logWarning("Could not read Forge Home from Weave", {
          status: Option.isSome(response) ? response.value.status : "unreachable",
        });
      const state = refused
        ? stateOf(origin, "invalid_token", null, null)
        : stateOf(origin, "unavailable", fresh?.state.home ?? null, fresh?.state.readAt ?? null);
      cached = {
        key,
        attemptedAt: now,
        fingerprint: undefined,
        // A struggling or refusing Weave is not asked every minute: consecutive failures double the wait.
        intervalMs:
          refused && fresh?.state.status === "invalid_token"
            ? Math.min(fresh.intervalMs * 2, REFUSED_MAX_REREAD_INTERVAL_MS)
            : !refused && fresh?.state.status === "unavailable"
              ? Math.min(fresh.intervalMs * 2, BUILD_MAX_REREAD_INTERVAL_MS)
              : BUILD_REREAD_INTERVAL_MS,
        state,
      };
      return state;
    }),
  );

  /**
   * Home as last known, refreshed from Weave in the background once its cadence lapses, so a slow
   * Weave never holds a client up. The refresh outlives the client's request: a client that gives
   * up still leaves its answer behind. Only a read with nothing known waits for Weave.
   */
  const readHome = Effect.gen(function* () {
    const connected = yield* weave.read.pipe(Effect.orElseSucceed(() => null));
    const previous =
      connected !== null && cached?.key === connected.connection ? cached : undefined;
    const reconnected =
      connected !== null && previous?.state.status === "invalid_token" && !connected.refused;
    const refresh = Effect.forkIn(refreshHome, scope);
    if (previous === undefined || reconnected) return yield* Fiber.join(yield* refresh);
    const now = yield* Clock.currentTimeMillis;
    if (!isFresh(previous, now)) refreshing = yield* refresh;
    return previous.state;
  });
  const refreshed = Effect.suspend(() =>
    refreshing === undefined ? Effect.void : Fiber.await(refreshing).pipe(Effect.asVoid),
  );

  /** A decision changes what Home says, so the next read asks Weave. */
  const forget = Effect.sync(() => {
    cached = undefined;
  });

  // Keep listing order for notes that share a timestamp. Never retry retired Arc requests.
  const unreportedDeliveries = sql<NoteKey>`
      SELECT weave_origin AS "weaveOrigin", finding_id AS "findingId" FROM build_send_back_deliveries
      WHERE reported_at IS NULL AND note_kind <> 'arc_review_request'
      ORDER BY created_at, rowid
    `;

  /** The row this Weave holds for the note, recorded at any of its addresses. */
  const deliveryRow = (key: NoteKey) =>
    sql<DeliveryRow>`
      SELECT finding_id AS "findingId", spec_label AS "specLabel",
        item_id AS "itemId", item_title AS "itemTitle", note,
        lead_harness AS "leadHarness", lead_session_ref AS "leadSessionRef", state, detail,
        reported_at AS "reportedAt", weave_origin AS "weaveOrigin", note_kind AS "noteKind",
        decision_label AS "decisionLabel",
        spec_project AS "specProject", spec_number AS "specNumber", claimed,
        delivered_thread_id AS "deliveredThreadId", revision, legacy_ids AS "legacyIds"
      FROM build_send_back_deliveries
      WHERE finding_id = ${key.findingId}
    `.pipe(
      Effect.map((rows) => rows.find((row) => sameWeaveAddress(row.weaveOrigin, key.weaveOrigin))),
    );

  /**
   * Every read-then-write of a note's outbox row (enqueue or retarget, send, report, cancel) runs
   * under its lock, so a retarget never lands between a pass reading a row and stamping it.
   */
  const withNote = <A, E, R>(key: NoteKey, effect: Effect.Effect<A, E, R>) =>
    lock.withLock(`delivery:${currentWeaveOrigin(key.weaveOrigin)}:${key.findingId}`, effect);

  /** Points the row at the thread it is sent to; false when it is no longer the version read. */
  const aim = (row: DeliveryRow, threadId: string) =>
    sql<{
      findingId: string;
    }>`UPDATE build_send_back_deliveries SET delivered_thread_id = ${threadId}
      WHERE weave_origin = ${row.weaveOrigin} AND finding_id = ${row.findingId}
        AND revision = ${row.revision}
      RETURNING finding_id AS "findingId"`.pipe(Effect.map((rows) => rows.length > 0));

  /**
   * The thread a lead's session names, or why there is none this environment can write to; null,
   * sending nothing, when the row is no longer the revision read.
   */
  const deliver = Effect.fn("ForgeHome.deliver")(function* (row: DeliveryRow) {
    const undeliverable = (detail: string) =>
      Effect.succeed({ state: "undeliverable" as const, detail });
    if (row.claimed === 0 && (row.leadHarness === null || row.leadSessionRef === null))
      return yield* undeliverable("Forge had no lead session for this Spec.");
    const lead =
      row.leadHarness === null || row.leadSessionRef === null
        ? null
        : leadThreadOf({ harness: row.leadHarness, sessionRef: row.leadSessionRef });
    if (row.claimed === 0 && lead === null)
      return yield* undeliverable("The lead is not a T3 thread.");
    if (lead !== null && lead.environmentId !== null && lead.environmentId !== environmentId)
      return yield* undeliverable("The lead thread is in another T3 environment.");
    const ids = noteIdsOf(row);
    const fallbackId = ids.fallbackThread;
    const target = row.deliveredThreadId ?? lead?.threadId;
    const shell =
      target === undefined ? null : yield* threads.getThreadShell(ThreadId.make(target));
    if (row.claimed === 0 && (shell === null || shell.deletedAt !== null))
      return yield* undeliverable("The lead thread no longer exists.");
    if (row.claimed === 0 && shell?.archivedAt !== null)
      return yield* undeliverable("The lead thread is archived.");
    const textFor = (threadId: string) =>
      row.claimed === 0
        ? sendBackMessageText(row)
        : claimedNoteMessageText(row, t3SessionRefOf(environmentId, threadId));
    if (
      row.claimed !== 0 &&
      (target === fallbackId ||
        shell === null ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null)
    ) {
      const isArc = isArcNoteKind(row.noteKind);
      const snapshot = yield* projects.snapshot;
      const project = snapshot.projects.find(
        (p) =>
          p.deletedAt === null &&
          row.specProject !== null &&
          weaveRepositoryKeyOf(p)?.toLowerCase() === row.specProject.toLowerCase(),
      );
      if (project === undefined)
        return yield* undeliverable(
          `No registered T3 project matches ${row.specProject ?? (isArc ? "this Arc's repository" : "this Spec's repository")}.`,
        );
      // Retrying cannot change these, so each reports undeliverable: Forge shows the item stranded.
      if (row.specNumber === null)
        return yield* undeliverable("The note has no Forge item number.");
      const resolvedSettings = resolveProjectSettings(
        yield* settings.getSettings,
        project.id,
        project,
      ).settings;
      const modelSelection = isArc
        ? (resolvedSettings.defaultModelSelection ?? project.defaultModelSelection)
        : project.defaultModelSelection;
      if (modelSelection === null)
        return yield* undeliverable(
          `The matching T3 project ${project.title} has no default model to start a thread with.`,
        );
      if (isArc && row.itemId === null)
        return yield* undeliverable("The Arc note has no Forge item id.");
      if (!(yield* aim(row, fallbackId))) return null;
      yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make(fallbackId),
        threadId: ThreadId.make(fallbackId),
        projectId: project.id,
        title: isArc && row.itemTitle ? `${row.specLabel}: ${row.itemTitle}` : row.specLabel,
        modelSelection,
        // The project's own default, as any new thread there gets: Forge never asks to babysit it.
        runtimeMode: resolvedSettings.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: isArc
          ? { type: "root" }
          : { type: "worktree", baseRef: "HEAD", forgeItem: row.specNumber },
        ...(isArc ? { rootIsDefault: true } : {}),
        ...(isArc && row.itemId !== null
          ? {
              workItem: {
                itemId: row.itemId,
                number: row.specNumber,
                origin: row.weaveOrigin,
              },
            }
          : {}),
        initialMessage: {
          messageId: MessageId.make(ids.send(fallbackId)),
          text: textFor(fallbackId),
          attachments: [],
        },
        createdBy: "user",
        creationSource: "server",
      }).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, launches),
        Effect.provideContext(launchContext),
      );
      return { state: "delivered" as const, detail: null };
    }
    if (shell === null || target === undefined)
      return yield* undeliverable("The lead thread no longer exists.");
    const threadId = ThreadId.make(target);
    if (!(yield* aim(row, threadId))) return null;
    // Before per-target ids, a send used the note's id alone: its receipt on this thread means sent.
    if (row.legacyIds !== 0) {
      const legacy = yield* threads.getReceipt(CommandId.make(`build-send-back:${row.findingId}`));
      if (Option.exists(legacy, (r) => r.threadId === threadId && r.status === "accepted"))
        return { state: "delivered" as const, detail: null };
    }
    const id = ids.send(threadId);
    // Sending to the same thread again after a crash replays the first send.
    yield* threads
      .sendToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text: textFor(threadId),
        attachments: [],
        // Never interrupts a running tool; an idle thread starts a turn at once.
        mode: "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.provideContext(launchContext));
    return { state: "delivered" as const, detail: null };
  });

  /**
   * Takes a row as far as it goes; true when Weave has accepted its report or it is gone. Read under
   * its lock, as an overlapping pass may have delivered, retargeted or cancelled it since this pass
   * listed it. Each write is conditional on the revision read: a row that moved on waits for the next pass.
   */
  const settle = (key: NoteKey, confirmed: ConfirmedClaims | null) =>
    withNote(
      key,
      Effect.gen(function* () {
        const row = yield* deliveryRow(key);
        if (row === undefined || row.reportedAt !== null) return true;
        // A claimed note is sent only while the Weave that recorded it confirms this environment holds it.
        if (
          row.claimed !== 0 &&
          row.state === "pending" &&
          (confirmed === null ||
            !sameWeaveAddress(confirmed.origin, row.weaveOrigin) ||
            !confirmed.ids.has(row.findingId))
        )
          return false;
        const connected = yield* weave.read.pipe(Effect.orElseSucceed(() => null));
        // A finding recorded at an address Weave has moved on from is this Weave's to settle.
        if (connected === null || !sameWeaveAddress(row.weaveOrigin, connected.origin))
          return false;
        let state = row.state;
        let detail = row.detail;
        if (state === "pending") {
          const outcome = yield* deliver(row).pipe(
            Effect.catchTags({
              ThreadManagementThreadArchivedError: () =>
                row.claimed === 0
                  ? Effect.succeed({
                      state: "undeliverable" as const,
                      detail: "The lead thread is archived or gone.",
                    })
                  : deliver({ ...row, deliveredThreadId: noteIdsOf(row).fallbackThread }),
              ThreadManagementThreadNotFoundError: () =>
                row.claimed === 0
                  ? Effect.succeed({
                      state: "undeliverable" as const,
                      detail: "The lead thread is archived or gone.",
                    })
                  : deliver({ ...row, deliveredThreadId: noteIdsOf(row).fallbackThread }),
              // Retrying cannot give the project a slipjay.json.
              ThreadLaunchForgeItemError: (error) =>
                Effect.succeed({ state: "undeliverable" as const, detail: error.message }),
            }),
            Effect.option,
          );
          // A failure to write the thread stays pending: the next pass sends under the same id.
          if (Option.isNone(outcome) || outcome.value === null) return false;
          state = outcome.value.state;
          detail = outcome.value.detail;
          const stamped = yield* sql<{ findingId: string }>`UPDATE build_send_back_deliveries
            SET state = ${state}, detail = ${detail}
            WHERE weave_origin = ${row.weaveOrigin} AND finding_id = ${row.findingId}
            AND revision = ${row.revision}
            RETURNING finding_id AS "findingId"`;
          if (stamped.length === 0) return false;
        }
        // Reported only to the Weave that recorded it; after reconnecting elsewhere it waits for that one.
        const [destination] = yield* sql<{
          threadId: string | null;
        }>`SELECT delivered_thread_id AS "threadId" FROM build_send_back_deliveries
          WHERE weave_origin = ${row.weaveOrigin} AND finding_id = ${row.findingId}
            AND revision = ${row.revision}`;
        if (destination === undefined) return false;
        const response = yield* post(
          {
            action: "delivery",
            findingId: row.findingId,
            state,
            ...(row.claimed === 0
              ? {}
              : {
                  environmentId,
                  ...(destination?.threadId == null
                    ? {}
                    : {
                        thread: t3SessionRefOf(environmentId, destination.threadId),
                      }),
                }),
            ...(detail === null ? {} : { detail }),
          },
          row.weaveOrigin,
        ).pipe(Effect.option);
        // A duplicate means Weave already has this report. A note delivered or claimed elsewhere since,
        // say after "Start a new thread instead", is no longer this environment's to report.
        const accepted =
          Option.isSome(response) &&
          ((response.value.status === 200 &&
            Option.exists(response.value.outcome, (outcome) => outcome.status === "succeeded")) ||
            Option.exists(
              response.value.outcome,
              (outcome) =>
                outcome.status === "duplicate" ||
                outcome.code === "note_claimed_elsewhere" ||
                outcome.code === "note_delivered",
            ));
        if (!accepted) return false;
        const at = yield* isoNow;
        const reported = yield* sql<{ findingId: string }>`UPDATE build_send_back_deliveries
          SET reported_at = ${at}
          WHERE weave_origin = ${row.weaveOrigin} AND finding_id = ${row.findingId}
            AND revision = ${row.revision}
          RETURNING finding_id AS "findingId"`;
        return reported.length > 0;
      }),
    );

  /** A claimed note this environment no longer holds is never sent from here, even after a restart. */
  const cancelClaimed = (findingId: string, origin: string) =>
    withNote(
      { weaveOrigin: origin, findingId },
      Effect.gen(function* () {
        const rows = yield* sql<{ weaveOrigin: string }>`
          SELECT weave_origin AS "weaveOrigin" FROM build_send_back_deliveries
          WHERE finding_id = ${findingId} AND claimed = 1 AND state = 'pending' AND reported_at IS NULL`;
        // Only the Weave that recorded the note can withdraw it.
        const row = rows.find((found) => sameWeaveAddress(found.weaveOrigin, origin));
        if (row === undefined) return;
        yield* sql`DELETE FROM build_send_back_deliveries
          WHERE finding_id = ${findingId} AND weave_origin = ${row.weaveOrigin}
            AND claimed = 1 AND state = 'pending' AND reported_at IS NULL`;
      }),
    );

  /** Claims what is this environment's; the claims the connected Weave confirmed this pass, or null unread. */
  const collectNotes = Effect.fn("ForgeHome.collectNotes")(
    function* () {
      const connected = yield* weave.read.pipe(Effect.orElseSucceed(() => null));
      if (connected === null) return null;
      const supported = yield* probe();
      if (!supported.notes) return null;
      const response = yield* post({ action: "notes", undelivered: true }, connected.origin);
      const decoded = response.outcome.pipe(
        Option.filter((o) => response.status === 200 && o.status === "succeeded"),
        Option.flatMap((o) => decodeNotes(o.value)),
      );
      if (Option.isNone(decoded))
        return yield* new ForgeHomeError({
          reason: "launch_failed",
          message: "Weave could not read undelivered notes.",
        });
      const ids = new Set<string>();
      const { notes, listed } = decoded.value;
      // Delivered elsewhere or withdrawn since this environment claimed it.
      const unlisted = yield* sql<NoteKey>`
        SELECT weave_origin AS "weaveOrigin", finding_id AS "findingId" FROM build_send_back_deliveries
        WHERE claimed = 1 AND state = 'pending' AND reported_at IS NULL`;
      for (const row of unlisted)
        if (sameWeaveAddress(row.weaveOrigin, response.origin) && !listed.has(row.findingId))
          yield* cancelClaimed(row.findingId, response.origin);
      for (const note of notes) {
        if (note.claim !== null && note.claim.environmentId !== environmentId) {
          yield* cancelClaimed(note.id, response.origin);
          continue;
        }
        // A bare thread id is this environment's: a missing or deleted lead falls back like no lead.
        const lead = note.leadThread === null ? null : leadThreadOf(note.leadThread);
        if (lead !== null && lead.environmentId !== null && lead.environmentId !== environmentId) {
          yield* cancelClaimed(note.id, response.origin);
          continue;
        }
        const claim = yield* post(
          { action: "claim", noteId: note.id, environmentId },
          response.origin,
        );
        if (
          Option.exists(
            claim.outcome,
            (o) => o.code === "note_claimed_elsewhere" || o.code === "note_delivered",
          )
        )
          yield* cancelClaimed(note.id, response.origin);
        if (!Option.exists(claim.outcome, (o) => claim.status === 200 && o.status === "succeeded"))
          continue;
        ids.add(note.id);
        const subject = isArcNoteKind(note.kind) ? note.arc : note.spec;
        if (subject == null) continue;
        yield* enqueue({
          findingId: note.id,
          specLabel: subject.ref || `#${subject.number}`,
          itemId: subject.id,
          itemTitle: subject.title,
          note: note.note,
          lead: note.leadThread,
          weaveOrigin: response.origin,
          noteKind: note.kind,
          decisionLabel: note.decision
            ? `${note.decision.ref || `#${note.decision.number}`} “${note.decision.title}”`
            : null,
          specProject: subject.project,
          specNumber: subject.number,
          claimed: true,
        });
      }
      return { origin: response.origin, ids } satisfies ConfirmedClaims;
    },
    (effect) => lock.withLock("notes", effect),
  );

  const settleDeliveries: ForgeHome["Service"]["settleDeliveries"] = Effect.gen(function* () {
    let failed = 0;
    const confirmed = yield* collectNotes().pipe(
      Effect.catchCause((cause) => {
        failed += 1;
        return Effect.logWarning("Could not collect Forge notes", cause).pipe(Effect.as(null));
      }),
    );
    const rows = yield* unreportedDeliveries;
    for (const row of rows) {
      const done = yield* settle(row, confirmed).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not deliver a Send back", {
            findingId: row.findingId,
            weaveOrigin: row.weaveOrigin,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!done) failed += 1;
    }
    return { failed };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read the Send back outbox", cause).pipe(
        Effect.as({ failed: 1 }),
      ),
    ),
  );

  const enqueue = Effect.fn("ForgeHome.enqueue")(function* (input: {
    readonly findingId: string;
    readonly specLabel: string;
    readonly itemId?: string | null;
    readonly itemTitle?: string | null;
    readonly note: string;
    readonly lead: { readonly harness: string; readonly sessionRef: string } | null;
    readonly weaveOrigin: string;
    readonly noteKind?: ForgeHomeNoteKind;
    readonly decisionLabel?: string | null;
    readonly specProject?: string | null;
    readonly specNumber?: number;
    readonly claimed?: boolean;
  }) {
    const at = yield* isoNow;
    const key = { weaveOrigin: input.weaveOrigin, findingId: input.findingId };
    // Keyed by Weave and finding, so Weave answering the same Send back twice still means one delivery,
    // and another Weave's note with the same id is its own. A claimed note Weave still lists as pending
    // after this environment reported it undeliverable, or with another lead, was sent to a new thread
    // ("Start a new thread instead"): it starts over, as a new revision.
    yield* withNote(
      key,
      Effect.gen(function* () {
        // A row recorded at an address this Weave moved from is still its row.
        const stored = yield* deliveryRow(key);
        yield* sql`INSERT INTO build_send_back_deliveries
          (finding_id, spec_label, item_id, item_title, note, lead_harness, lead_session_ref, state, created_at, weave_origin,
            note_kind, decision_label, spec_project, spec_number, claimed)
          VALUES (${input.findingId}, ${input.specLabel}, ${input.itemId ?? null}, ${input.itemTitle ?? null}, ${input.note},
            ${input.lead?.harness ?? null}, ${input.lead?.sessionRef ?? null}, 'pending', ${at},
            ${stored?.weaveOrigin ?? input.weaveOrigin}, ${input.noteKind ?? "send_back"}, ${input.decisionLabel ?? null},
            ${input.specProject ?? null}, ${input.specNumber ?? null}, ${input.claimed ? 1 : 0})
          ON CONFLICT (weave_origin, finding_id) DO UPDATE SET
            spec_label = excluded.spec_label, item_id = excluded.item_id, item_title = excluded.item_title,
            note = excluded.note, note_kind = excluded.note_kind, decision_label = excluded.decision_label,
            spec_project = excluded.spec_project, spec_number = excluded.spec_number,
            lead_harness = excluded.lead_harness, lead_session_ref = excluded.lead_session_ref,
            state = 'pending', detail = NULL, reported_at = NULL, delivered_thread_id = NULL,
            weave_origin = ${input.weaveOrigin}, revision = build_send_back_deliveries.revision + 1
          WHERE excluded.claimed = 1 AND build_send_back_deliveries.claimed = 1 AND (
            (build_send_back_deliveries.state = 'undeliverable'
              AND build_send_back_deliveries.reported_at IS NOT NULL)
            OR build_send_back_deliveries.lead_session_ref IS NOT excluded.lead_session_ref)`;
      }),
    );
  });

  const decide: ForgeHome["Service"]["decide"] = Effect.fn("ForgeHome.decide")(function* (input) {
    const answered = yield* post({
      action: "decide",
      specId: input.specId,
      decision: input.decision,
      card: input.card,
      ...(input.note === undefined ? {} : { note: input.note }),
      via: { client: "t3", environmentId },
    }).pipe(Effect.result);
    if (answered._tag === "Failure" && answered.failure.reason === "not_connected")
      return yield* notConnected;
    const response = answered._tag === "Success" ? Option.some(answered.success) : Option.none();
    const origin = Option.isSome(response) ? response.value.origin : null;
    const refused = (
      message: string,
      state: ForgeHomeState = stateOf(origin, "ready", null, null),
    ) =>
      readHome.pipe(
        Effect.map((fresh) => ({
          outcome: "refused" as const,
          message,
          state: fresh.status === "ready" ? fresh : state,
        })),
      );
    if (Option.isNone(response))
      return yield* refused("Weave could not be reached. Try again shortly.");
    const { status, outcome } = response.value;
    if (status === 401) {
      yield* forget;
      return {
        outcome: "refused" as const,
        message:
          "Weave refused T3's delegation: it expired or was revoked. Reconnect it in Settings → Weave → Connect to Weave.",
        state: stateOf(origin, "invalid_token", null, null),
      };
    }
    if (status === 200 && Option.exists(outcome, (found) => found.status === "succeeded")) {
      const decided = outcome.pipe(Option.flatMap((found) => decodeDecided(found.value)));
      yield* forget;
      const supported = yield* probe().pipe(Effect.orElseSucceed(() => ({ notes: false })));
      if (!supported.notes && Option.isSome(decided) && decided.value.finding !== null) {
        // Delivery never fails the decision: Weave has it, and the outbox keeps trying.
        yield* enqueue({
          findingId: decided.value.finding.id,
          specLabel: decided.value.spec.ref || `#${decided.value.spec.number}`,
          note: decided.value.finding.note,
          lead: decided.value.leadThread,
          weaveOrigin: response.value.origin,
        }).pipe(
          Effect.andThen(settleDeliveries),
          Effect.catchCause((cause) => Effect.logWarning("Could not queue a Send back", cause)),
        );
      }
      if (supported.notes) yield* settleDeliveries;
      return { outcome: "decided" as const, message: null, state: yield* readHome };
    }
    const code = Option.getOrUndefined(Option.map(outcome, (found) => found.code ?? undefined));
    if (code === "acceptance_card_stale") {
      yield* forget;
      return {
        outcome: "stale" as const,
        message: "This Spec changed after the card was shown. The card now is the current one.",
        state: yield* readHome,
      };
    }
    return yield* refused(weaveErrorMessage(code));
  });

  // Retries what a restart or an outage left behind: first at once, then with backoff while any
  // report fails, otherwise at the Forge re-read cadence.
  yield* forkParked(
    Effect.gen(function* () {
      let backoff = DELIVERY_RETRY_MS;
      while (true) {
        const { failed } = yield* settleDeliveries;
        yield* Effect.sleep(Duration.millis(failed === 0 ? BUILD_REREAD_INTERVAL_MS : backoff));
        backoff =
          failed === 0 ? DELIVERY_RETRY_MS : Math.min(backoff * 2, BUILD_MAX_REREAD_INTERVAL_MS);
      }
    }),
  );

  // The separate decision token is retired: the Weave connection decides now.
  yield* store
    .remove(RETIRED_STORE_NAME)
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not remove T3's retired Forge decision token", cause),
      ),
    );

  return ForgeHome.of({ read: readHome, refreshed, decide, settleDeliveries });
});

export const layer = Layer.effect(ForgeHome, make);
