// @effect-diagnostics globalDate:off - Playwright callbacks run outside the Effect runtime.
import type { PreviewAutomationSnapshot } from "@t3tools/contracts";
import type { Page, CDPSession } from "playwright-core";
/** Never give a frame without an isolated world an expression carrying credentials. */
export const pageWorldReader = (
  expression: string,
  publicExpression: string,
  read: () => Promise<Array<string>>,
) =>
  expression === publicExpression
    ? read
    : () => Promise.reject(new Error("This frame has no isolated reader."));

export const captureIfSafe = <A>(shown: boolean, capture: () => Promise<A>) =>
  shown ? Promise.resolve(undefined) : capture();

/** A bounded task reads this in process to prove targets unique; none of it reaches a model. */
export const TASK_SNAPSHOT_TEXT_LENGTH = 1_000_000;
interface SnapshotValueObservation {
  readonly unavailableEditableRefs: ReadonlySet<string>;
  readonly allTextboxValuesUnavailable: boolean;
}

const valueObservations = new WeakMap<PreviewAutomationSnapshot, SnapshotValueObservation>();

type SnapshotWithAccessibilityTree = PreviewAutomationSnapshot & {
  readonly accessibilityTree: string;
};

const snapshotOf = (value: unknown): SnapshotWithAccessibilityTree | undefined =>
  typeof value === "object" &&
  value !== null &&
  "accessibilityTree" in value &&
  typeof value.accessibilityTree === "string"
    ? (value as SnapshotWithAccessibilityTree)
    : undefined;

export const registerSnapshotValueObservation = (
  snapshot: PreviewAutomationSnapshot,
  unavailableEditableRefs: ReadonlySet<string>,
) => {
  valueObservations.set(snapshot, {
    unavailableEditableRefs: new Set(unavailableEditableRefs),
    allTextboxValuesUnavailable: false,
  });
};
export const recordEditableRefs = (
  snapshot: PreviewAutomationSnapshot,
  unavailableRefs: ReadonlySet<string>,
  generation: string,
) => {
  registerSnapshotValueObservation(
    snapshot,
    new Set([...unavailableRefs].map((ref) => `t3-${generation}-${ref}`)),
  );
};

export const valueObservationForSnapshot = (snapshot: PreviewAutomationSnapshot) =>
  valueObservations.get(snapshot);

export const transferSnapshotValueObservation = <A>(source: unknown, destination: A): A => {
  const sourceSnapshot = snapshotOf(source);
  const destinationSnapshot = snapshotOf(destination);
  if (sourceSnapshot === undefined || destinationSnapshot === undefined) return destination;
  const observation = valueObservations.get(sourceSnapshot);
  const unchangedTree = sourceSnapshot.accessibilityTree === destinationSnapshot.accessibilityTree;
  if (observation === undefined && unchangedTree) return destination;
  valueObservations.set(
    destinationSnapshot,
    unchangedTree && observation !== undefined
      ? observation
      : { unavailableEditableRefs: new Set(), allTextboxValuesUnavailable: true },
  );
  return destination;
};
/** A screenshot refused because a saved login's value may show on the page. */
export const SECRET_VISIBLE_TAG = "TaskSecretVisible";

const visibleForms = (values: ReadonlyArray<string>) =>
  [...new Set(values.flatMap((value) => [value, value.replace(/\s+/g, " ").trim()]))].filter(
    Boolean,
  );
/** Every frame's answer, true or false: does a value show in its text, attributes or a non-password field? */
const secretShownScript = (values: ReadonlyArray<string>) => `((values) => {
  const seen = (text) => typeof text === "string" && values.some((value) => text.includes(value));
  const visit = (root) => {
    // A document's own textContent is null; its root element's holds the page's text.
    if (seen((root.documentElement ?? root).textContent)) return true;
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot && visit(element.shadowRoot)) return true;
      const password = element.localName === "input" && element.type === "password";
      for (const attribute of element.attributes)
        if (!(password && attribute.name === "value") && seen(attribute.value)) return true;
      const field = ["input", "textarea", "select"].includes(element.localName);
      if (field && !password && seen(element.value)) return true;
    }
    return false;
  };
  return [visit(document)];
})(${JSON.stringify(visibleForms(values))})`;
/**
 * Asked of every frame in an isolated world, so page script never sees the values. A frame that
 * cannot answer counts as showing them.
 */
export const checkSecretVisibility =
  (
    openReaders: (
      page: Page,
      cdp: CDPSession,
      expression: string,
    ) => Promise<{ read: () => Promise<ReadonlyArray<unknown>> }>,
  ) =>
  async (page: Page, cdp: CDPSession, values: ReadonlyArray<string>): Promise<boolean> => {
    if (values.length === 0) return false;
    try {
      const { read } = await openReaders(page, cdp, secretShownScript(values));
      const answers = (await read()) as ReadonlyArray<ReadonlyArray<unknown> | undefined>;
      return answers.some(
        (answer) =>
          answer === undefined || answer.length === 0 || answer.some((shown) => shown !== false),
      );
    } catch {
      return true;
    }
  };

export const editableSnapshotValues = (
  TREE_LINE: RegExp,
  MASKED_VALUE: string,
  pageChanged: () => Error,
) => {
  const refOf = (node: RegExpExecArray | null) =>
    /\[ref=((?:f\d+)?e\d+)\]/.exec(node?.[3] ?? "")?.[1];

  const textboxRefs = (tree: string) =>
    tree.split("\n").flatMap((line) => {
      const node = TREE_LINE.exec(line);
      const role = node?.[1]?.replace(/^\s*-\s*'?/, "");
      const ref = refOf(node);
      return role === "textbox" && ref !== undefined ? [ref] : [];
    });

  const readEditableValues = async (page: Page, tree: string, deadline: number) => {
    const refs = [...new Set(textboxRefs(tree))];
    const values = await Promise.all(
      refs.map(async (ref) => {
        try {
          return await page.locator(`aria-ref=${ref}`).evaluate(
            (element) => {
              const control = element as unknown as {
                readonly isContentEditable: boolean;
                hasAttribute: (name: string) => boolean;
                readonly innerText: string;
              };
              return control.isContentEditable && control.hasAttribute("contenteditable")
                ? control.innerText
                : undefined;
            },
            undefined,
            { timeout: Math.max(1, deadline - Date.now()) },
          );
        } catch {
          throw pageChanged();
        }
      }),
    );
    return new Map(
      refs.flatMap((ref, index) => (values[index] === undefined ? [] : [[ref, values[index]!]])),
    );
  };

  const sameEditableValues = (
    before: ReadonlyMap<string, string>,
    after: ReadonlyMap<string, string>,
  ) => before.size === after.size && [...before].every(([ref, value]) => after.get(ref) === value);

  const treeWithEditableValues = (
    tree: string,
    values: ReadonlyMap<string, string>,
    textLength: number,
  ) => {
    const unavailableRefs = new Set<string>();
    if (values.size === 0) return { tree, unavailableRefs };
    let length = tree.length;
    const lines = tree.split("\n").map((line) => {
      const node = TREE_LINE.exec(line);
      const role = node?.[1]?.replace(/^\s*-\s*'?/, "");
      const ref = refOf(node);
      const value = ref === undefined ? undefined : values.get(ref);
      if (role !== "textbox" || value === undefined || node === null) return line;
      const suffix = node[4] ?? "";
      const prefix = line.slice(0, line.length - suffix.length);
      const replacement = `${prefix}: ${JSON.stringify(value)}`;
      const nextLength = length + replacement.length - line.length;
      if (nextLength > textLength) {
        if (ref !== undefined) unavailableRefs.add(ref);
        length += prefix.length - line.length;
        return prefix;
      }
      length = nextLength;
      return replacement;
    });
    return { tree: lines.join("\n"), unavailableRefs };
  };
  const render = (
    tree: string,
    editableAfter: ReadonlyMap<string, string>,
    secrets: ReadonlyArray<string>,
    textLength: number,
  ) => {
    const secretForms = visibleForms(secrets);
    const safeEditableValues = new Map(
      [...editableAfter].map(([ref, value]) => [
        ref,
        secretForms.reduce((text, secret) => text.replaceAll(secret, MASKED_VALUE), value),
      ]),
    );
    return treeWithEditableValues(tree, safeEditableValues, textLength);
  };
  return { readEditableValues, sameEditableValues, render };
};

export const snapshotImages = (
  shown: boolean,
  data: string | undefined,
  full: string | undefined,
  pngSize: (base64: string) => { width: number; height: number },
) => ({
  ...(shown || data === undefined
    ? { screenshotRefused: "secret-visible" as const }
    : { screenshot: { mimeType: "image/png" as const, data, ...pngSize(data) } }),
  ...(shown || full === undefined ? {} : { fullScreenshot: { data: full, ...pngSize(full) } }),
});
