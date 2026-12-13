// @effect-diagnostics globalDate:off - Playwright callbacks run outside the Effect runtime.

import type { PreviewAutomationTypeInput } from "@t3tools/contracts";
import { constVoid } from "effect/Function";
import type { CDPSession, ElementHandle, Locator, Page } from "playwright-core";

import {
  DEFAULT_TIMEOUT_MS,
  ServerBrowserOperationError,
  pngSize,
  secretShown,
  SECRET_VISIBLE_TAG,
  shrinkPng,
  targetLocator,
  targetPoint,
  withoutDataPayload,
} from "./ServerBrowserPage.ts";

const secretVisible = () =>
  new ServerBrowserOperationError({
    tag: SECRET_VISIBLE_TAG,
    message:
      "A saved login's value may show on the page, so the screenshot was refused (secret-visible).",
  });

const SECRET_AUTOCOMPLETE = ["current-password", "new-password", "one-time-code"];

/** A bounded task enters only supplied ordinary text, never an authentication secret. */
export const refuseSecretField = async (page: Page, input: PreviewAutomationTypeInput) => {
  const locator = targetLocator(page, input);
  if (locator === null) return;
  const secret = await locator.evaluate(
    (element, autocomplete) => {
      const field = element as unknown as {
        readonly type?: string;
        readonly autocomplete?: string;
      };
      return field.type === "password" || autocomplete.includes(field.autocomplete ?? "");
    },
    SECRET_AUTOCOMPLETE,
    { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
  if (secret)
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "The target is a password or secret field, and agents never type into one.",
      detail: { secretField: true },
    });
};

export interface TaskTargetCapture {
  /** Base64 PNG of exactly the element, taken with no capture scale. */
  readonly data: string;
  readonly width: number;
  readonly height: number;
  /** CSS pixels, relative to the viewport, after scrolling the element into view. */
  readonly box: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly viewport: { readonly width: number; readonly height: number };
  readonly url: string;
  /** False when something else paints over the element's centre; null when the centre is off-screen. */
  readonly centreVisible: boolean | null;
}

/** False when something else paints over the element's centre; null when the centre is off-screen. */
const centreVisibility = (target: Locator) =>
  target.evaluate((element) => {
    // Runs in the page, whose DOM types this package does not compile against.
    const page = globalThis as unknown as {
      readonly innerWidth: number;
      readonly innerHeight: number;
    };
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= page.innerWidth || y >= page.innerHeight) return null;
    const root = element.getRootNode() as unknown as {
      elementFromPoint(x: number, y: number): typeof element | null;
    };
    const hit = root.elementFromPoint(x, y);
    return hit !== null && (element === hit || element.contains(hit) || hit.contains(element));
  });

const taskCaptureError = (message: string) =>
  new ServerBrowserOperationError({ tag: "PreviewAutomationExecutionError", message: message });

/** A real crop of one uniquely resolved element, refused rather than framed by luck. */
export const captureTaskTarget = async (input: {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly locator: string;
  readonly timeoutMs: number;
  readonly secrets: ReadonlyArray<string>;
}): Promise<TaskTargetCapture> => {
  const timeout = input.timeoutMs;
  if (await secretShown(input.page, input.cdp, input.secrets)) throw secretVisible();
  const target = targetLocator(input.page, { locator: input.locator })!;
  const count = await target.count();
  if (count !== 1)
    throw taskCaptureError(
      count === 0 ? "The capture target is gone." : "The capture target is ambiguous.",
    );
  if (!(await target.isVisible())) throw taskCaptureError("The capture target is hidden.");
  await target.scrollIntoViewIfNeeded({ timeout });
  const box = await target.boundingBox({ timeout });
  if (box === null || box.width <= 0 || box.height <= 0)
    throw taskCaptureError("The capture target has no rendered size.");
  const centreVisible = await centreVisibility(target);
  if (centreVisible === false) throw taskCaptureError("Another element covers the capture target.");
  const png = await target.screenshot({ type: "png", timeout });
  if (await secretShown(input.page, input.cdp, input.secrets)) throw secretVisible();
  const data = png.toString("base64");
  const { width, height } = pngSize(data);
  const scale = width / box.width;
  if (scale <= 0 || Math.abs(height - box.height * scale) > Math.max(2, 2 * scale))
    throw taskCaptureError("The captured image does not match the target's framing.");
  return {
    data,
    width,
    height,
    box,
    viewport: input.page.viewportSize() ?? { width: 0, height: 0 },
    url: withoutDataPayload(input.page.url()),
    centreVisible,
  };
};

/** Load, then network quiet, each within what is left of the bound; an unsettled page is not an error. */
export const settleTaskPage = async (input: {
  readonly page: Page;
  readonly timeoutMs: number;
}) => {
  const deadline = performance.now() + input.timeoutMs;
  for (const state of ["load", "networkidle"] as const) {
    const timeout = deadline - performance.now();
    if (timeout <= 0) return;
    await input.page.waitForLoadState(state, { timeout }).catch(() => undefined);
  }
};

/** The same occlusion test as a target capture, after scrolling the element into view. */
export const taskTargetCovered = async (input: {
  readonly page: Page;
  readonly locator: string;
  readonly timeoutMs: number;
}) => {
  const target = targetLocator(input.page, { locator: input.locator })!;
  if ((await target.count()) !== 1) throw taskCaptureError("The target is gone or ambiguous.");
  await target.scrollIntoViewIfNeeded({ timeout: input.timeoutMs });
  return (await centreVisibility(target)) === false;
};

/** Probes are reads, so one that fails or outlives this leaves its element out, never in. */
const FACT_MS = 2_000;

/**
 * Which of the refs sit inside a `position: fixed` element, and each iframe ref's document URL,
 * for page reach. Stale refs are left out.
 */
export const taskPageFacts = async (input: {
  readonly page: Page;
  readonly fixed: readonly string[];
  readonly frames: readonly string[];
  readonly timeoutMs: number;
}) => {
  const timeout = Math.min(input.timeoutMs, FACT_MS);
  const locate = (ref: string) => {
    try {
      return targetLocator(input.page, { locator: `aria-ref=${ref}` })!;
    } catch {
      return undefined;
    }
  };
  const fixed = await Promise.all(
    input.fixed.map(async (ref) => {
      // Page-side code: the server compiles without DOM types.
      const inLayer = await locate(ref)
        ?.evaluate(
          (element) => {
            interface Node {
              readonly parentElement: Node | null;
              readonly getRootNode: () => { readonly host?: Node };
              readonly ownerDocument: {
                readonly defaultView: {
                  readonly getComputedStyle: (node: Node) => { readonly position: string };
                } | null;
              };
            }
            const start = element as unknown as Node;
            const view = start.ownerDocument.defaultView;
            for (let node: Node | null = start; node !== null;) {
              if (view?.getComputedStyle(node).position === "fixed") return true;
              node = node.parentElement ?? node.getRootNode().host ?? null;
            }
            return false;
          },
          undefined,
          { timeout },
        )
        .catch(() => false);
      return inLayer === true ? [ref] : [];
    }),
  );
  const frames = await Promise.all(
    input.frames.map(async (ref) => {
      const handle = await locate(ref)
        ?.elementHandle({ timeout })
        .catch(() => null);
      if (!handle) return [];
      const frame = await handle.contentFrame().catch(() => null);
      void handle.dispose().catch(constVoid);
      return frame ? [[ref, frame.url()] as const] : [];
    }),
  );
  return { fixed: fixed.flat(), frames: Object.fromEntries(frames.flat()) };
};

/**
 * Focuses the target and presses the key only if the target itself then holds focus, through
 * shadow roots and, inside a frame, only while that frame's document has focus. With no
 * locator the key goes to whatever holds focus, as a person's Tab-spelled key would.
 */
export const pressTaskTarget = async (input: {
  readonly page: Page;
  readonly locator?: string | undefined;
  readonly key: string;
  readonly timeoutMs: number;
}): Promise<"pressed" | "not-focusable" | "stale"> => {
  if (input.locator === undefined) {
    await input.page.keyboard.press(input.key);
    return "pressed";
  }
  const target = targetLocator(input.page, { locator: input.locator })!;
  if ((await target.count()) !== 1) return "stale";
  // Page-side code: the server compiles without DOM types.
  const focused = await target.evaluate(
    (element) => {
      (element as unknown as { readonly focus?: () => void }).focus?.();
      const doc = element.ownerDocument as unknown as {
        readonly activeElement: unknown;
        readonly hasFocus: () => boolean;
        readonly defaultView: { readonly top: unknown } | null;
      };
      if (doc.defaultView !== null && doc.defaultView.top !== doc.defaultView && !doc.hasFocus())
        return false;
      let active = doc.activeElement as {
        readonly shadowRoot?: { readonly activeElement: unknown } | null;
      } | null;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement as never;
      return active === (element as unknown);
    },
    undefined,
    { timeout: input.timeoutMs },
  );
  if (!focused) return "not-focusable";
  await input.page.keyboard.press(input.key);
  return "pressed";
};

/**
 * A bounded task's drag: real mouse input, centre to centre, with intermediate moves so
 * pointer-event handlers with a movement threshold see them. Rejects rather than faking it
 * where the page cannot produce a mouse.
 */
export const dragTask = async (input: {
  readonly page: Page;
  readonly fromLocator: string;
  readonly toLocator: string;
  readonly timeoutMs: number;
}): Promise<"dragged" | "stale"> => {
  if (typeof input.page.mouse?.move !== "function")
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: "This backend cannot drag: it has no mouse to move.",
    });
  const from = targetLocator(input.page, { locator: input.fromLocator })!;
  const to = targetLocator(input.page, { locator: input.toLocator })!;
  if ((await from.count()) !== 1 || (await to.count()) !== 1) return "stale";
  const deadline = Date.now() + input.timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const start = await targetPoint(input.page, from, {}, remaining);
  const end = await targetPoint(input.page, to, {}, remaining);
  const mouse = input.page.mouse;
  await mouse.move(start.x, start.y);
  await mouse.down();
  const steps = 24;
  for (let step = 1; step <= steps; step += 1) {
    const fraction = step / steps;
    await mouse.move(
      start.x + (end.x - start.x) * fraction,
      start.y + (end.y - start.y) * fraction,
    );
  }
  await mouse.up();
  return "dragged";
};

/** A full page is cut at this many viewport heights. */
const FULL_PAGE_VIEWPORTS = 4;
const JPEG_QUALITIES = [70, 40] as const;

export interface TaskScreenshot {
  readonly data: Buffer;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
  readonly cut: boolean;
  readonly url: string;
  readonly title: string;
  /** A PNG no wider than the tab in CSS pixels, when the capture is wider: what an agent is shown. */
  readonly inline?: Buffer;
}

/** A PNG, or a JPEG when the PNG is over budget; refused when neither fits. */
export const captureTaskScreenshot = async (input: {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly framing: "viewport" | "full-page" | "target";
  readonly locator?: string | undefined;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly secrets: ReadonlyArray<string>;
}): Promise<TaskScreenshot> => {
  const { page, timeoutMs: timeout } = input;
  if (await secretShown(page, input.cdp, input.secrets)) throw secretVisible();
  let shoot: (options: { type: "png" } | { type: "jpeg"; quality: number }) => Promise<Buffer>;
  let cut = false;
  if (input.framing === "target") {
    const crop = await captureTaskTarget({
      page,
      cdp: input.cdp,
      locator: input.locator!,
      timeoutMs: timeout,
      secrets: input.secrets,
    });
    const target = targetLocator(page, { locator: input.locator! })!;
    const png = Buffer.from(crop.data, "base64");
    shoot = (options) =>
      options.type === "png" ? Promise.resolve(png) : target.screenshot({ ...options, timeout });
  } else if (input.framing === "full-page") {
    const viewport = page.viewportSize() ?? { width: 0, height: 0 };
    const limit = viewport.height * FULL_PAGE_VIEWPORTS;
    const height = await page.evaluate(
      () =>
        (globalThis as unknown as { document: { documentElement: { scrollHeight: number } } })
          .document.documentElement.scrollHeight,
    );
    cut = height > limit;
    const clip = cut ? { x: 0, y: 0, width: viewport.width, height: limit } : undefined;
    shoot = (options) =>
      page.screenshot({ ...options, fullPage: true, timeout, ...(clip ? { clip } : {}) });
  } else {
    shoot = (options) => page.screenshot({ ...options, timeout });
  }
  const png = await shoot({ type: "png" });
  const { width, height } = pngSize(png.subarray(0, 24).toString("base64"));
  let data = png;
  let mimeType: TaskScreenshot["mimeType"] = "image/png";
  for (const quality of JPEG_QUALITIES) {
    if (data.length <= input.maxBytes) break;
    data = await shoot({ type: "jpeg", quality });
    mimeType = "image/jpeg";
  }
  if (data.length > input.maxBytes)
    throw taskCaptureError(`The screenshot is larger than its ${input.maxBytes}-byte budget.`);
  if (await secretShown(page, input.cdp, input.secrets)) throw secretVisible();
  const cssWidth = page.viewportSize()?.width ?? width;
  const inline =
    width > cssWidth && cssWidth > 0
      ? Buffer.from(
          await shrinkPng(
            input.cdp,
            png.toString("base64"),
            cssWidth,
            Math.max(1, Math.round((height * cssWidth) / width)),
          ),
          "base64",
        )
      : undefined;
  return {
    data,
    mimeType,
    width,
    height,
    cut,
    ...(inline === undefined ? {} : { inline }),
    url: withoutDataPayload(page.url()),
    title: (await page.title()).slice(0, 512),
  };
};

export type LoginFill = "filled" | "stale" | "origin" | "not-password" | "not-focused";

const originOfUrl = (url: string) => {
  try {
    const { origin } = new URL(url);
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
};

/**
 * Types a saved login into one password field. The server first checks the field's frame and the
 * top page against the bound origins; the page then rechecks both, the field's type and focus,
 * and sets the value, all in one synchronous step, so a navigation cannot slip in between.
 */
export const fillLogin = async (input: {
  readonly page: Page;
  readonly locator: string;
  readonly value: string;
  readonly origins: ReadonlyArray<string>;
  readonly timeoutMs: number;
}): Promise<LoginFill> => {
  const target = targetLocator(input.page, { locator: input.locator })!;
  if ((await target.count()) !== 1) return "stale";
  const handle = await target.elementHandle({ timeout: input.timeoutMs });
  if (handle === null) return "stale";
  try {
    const frame = await handle.ownerFrame();
    const bound = (url: string | undefined) => {
      const origin = url === undefined ? undefined : originOfUrl(url);
      return origin !== undefined && input.origins.includes(origin);
    };
    if (!bound(frame?.url()) || !bound(input.page.url())) return "origin";
    return await typeLogin(handle, input.value, input.origins);
  } finally {
    void handle.dispose().catch(constVoid);
  }
};

/**
 * The page-side half of a login fill, in one synchronous step. A handle whose document has gone,
 * as after a navigation since the server's checks, cannot run it, so nothing is typed.
 */
export const typeLogin = async (
  handle: ElementHandle,
  value: string,
  origins: ReadonlyArray<string>,
): Promise<LoginFill> => {
  try {
    // Page-side code: the server compiles without DOM types.
    return (await handle.evaluate(
      (element, { value, origins }) => {
        type Field = {
          readonly localName: string;
          readonly type?: string;
          readonly focus?: () => void;
          readonly dispatchEvent: (event: unknown) => boolean;
          readonly ownerDocument: {
            readonly activeElement: unknown;
            readonly hasFocus: () => boolean;
            readonly defaultView: {
              readonly top: { readonly location: { readonly origin: string } };
              readonly location: { readonly origin: string };
              readonly HTMLInputElement: { readonly prototype: object };
              readonly Event: new (type: string, init: { bubbles: boolean }) => unknown;
            } | null;
          };
        };
        const field = element as unknown as Field;
        const view = field.ownerDocument.defaultView;
        if (view === null) return "origin";
        let top: string;
        try {
          top = view.top.location.origin;
        } catch {
          return "origin";
        }
        if (!origins.includes(view.location.origin) || !origins.includes(top)) return "origin";
        if (field.localName !== "input" || field.type !== "password") return "not-password";
        field.focus?.();
        const doc = field.ownerDocument;
        if ((view.top as unknown) !== view && !doc.hasFocus()) return "not-focused";
        let active = doc.activeElement as {
          readonly shadowRoot?: { readonly activeElement: unknown } | null;
        } | null;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement as never;
        if (active !== (element as unknown)) return "not-focused";
        const setter = Object.getOwnPropertyDescriptor(
          view.HTMLInputElement.prototype,
          "value",
        )?.set;
        if (setter === undefined) return "not-password";
        setter.call(element, value);
        field.dispatchEvent(new view.Event("input", { bubbles: true }));
        field.dispatchEvent(new view.Event("change", { bubbles: true }));
        return "filled";
      },
      { value, origins: [...origins] },
    )) as LoginFill;
  } catch {
    return "stale";
  }
};

/** Only true or false leaves the page: whether the bound field holds the value. */
export const loginApplied = async (input: {
  readonly page: Page;
  readonly locator: string;
  readonly value: string;
  readonly origins: ReadonlyArray<string>;
  readonly timeoutMs: number;
}): Promise<boolean> => {
  const target = targetLocator(input.page, { locator: input.locator })!;
  if ((await target.count()) !== 1) return false;
  const handle = await target.elementHandle({ timeout: input.timeoutMs });
  if (handle === null) return false;
  try {
    const frame = await handle.ownerFrame();
    const origin = frame === null ? undefined : originOfUrl(frame.url());
    if (origin === undefined || !input.origins.includes(origin)) return false;
    return await handle.evaluate(
      (element, value) => (element as unknown as { readonly value?: unknown }).value === value,
      input.value,
    );
  } finally {
    void handle.dispose().catch(constVoid);
  }
};

/** Empties every field still holding a value, in frames bound to that value only. */
export const clearLogins = async (input: {
  readonly page: Page;
  readonly logins: ReadonlyArray<{
    readonly value: string;
    readonly origins: ReadonlyArray<string>;
  }>;
}) => {
  await Promise.all(
    input.page.frames().map(async (frame) => {
      const origin = originOfUrl(frame.url());
      const values = input.logins
        .filter((login) => origin !== undefined && login.origins.includes(origin))
        .map((login) => login.value);
      if (values.length === 0) return;
      await frame
        .evaluate((held) => {
          type Root = { querySelectorAll: (selector: string) => Iterable<unknown> };
          type Field = {
            readonly localName: string;
            readonly value?: string;
            readonly shadowRoot?: Root | null;
            readonly dispatchEvent: (event: unknown) => boolean;
          };
          const view = globalThis as unknown as {
            readonly document: Root;
            readonly HTMLInputElement: { readonly prototype: object };
            readonly Event: new (type: string, init: { bubbles: boolean }) => unknown;
          };
          const setter = Object.getOwnPropertyDescriptor(
            view.HTMLInputElement.prototype,
            "value",
          )?.set;
          const visit = (root: Root) => {
            for (const node of root.querySelectorAll("*")) {
              const field = node as Field;
              if (field.shadowRoot) visit(field.shadowRoot);
              // A shown password is a text field, so any input holding the value is emptied.
              if (field.localName !== "input") continue;
              if (!held.includes(field.value ?? "") || setter === undefined) continue;
              setter.call(field, "");
              field.dispatchEvent(new view.Event("input", { bubbles: true }));
              field.dispatchEvent(new view.Event("change", { bubbles: true }));
            }
          };
          visit(view.document);
        }, values)
        .catch(constVoid);
    }),
  );
};
