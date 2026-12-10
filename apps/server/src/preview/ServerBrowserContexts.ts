// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Owns Playwright resources and their idle timer outside the Effect runtime.
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { constVoid } from "effect/Function";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, CDPSession } from "playwright-core";

import { ManagedBrowserProxy } from "./ManagedBrowserProxy.ts";
import { sandboxDisabled } from "./PreviewBrowserHost.ts";

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const BADGE_STUB = `if (typeof WorkerNavigator === "function") for (const name of ["setAppBadge", "clearAppBadge"]) WorkerNavigator.prototype[name] = () => Promise.resolve();`;

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  createChildSession(...args: ReadonlyArray<unknown>): CdpSession;
}

// The headless shell binds no BadgeService for service workers and kills the renderer of a
// worker that calls navigator.setAppBadge. Playwright resumes each worker itself, so the stub
// can only go in ahead of that resume through its in-process session; without it nothing is stubbed.
const stubWorkerBadges = (client: Browser | BrowserContext) => {
  const { _connection: connection } = client as unknown as {
    readonly _connection?: {
      readonly toImpl?: (
        client: unknown,
      ) =>
        | { readonly _session?: CdpSession; readonly _browser?: { readonly _session?: CdpSession } }
        | undefined;
    };
  };
  const impl = connection?.toImpl?.(client);
  const root = impl?._browser?._session ?? impl?._session;
  if (!root) return;
  const createChildSession = root.createChildSession.bind(root);
  root.createChildSession = (...args) => {
    const session = createChildSession(...args);
    const send = session.send.bind(session);
    session.send = (method, params) => {
      if (method === "Runtime.runIfWaitingForDebugger") {
        void send("Runtime.evaluate", { expression: BADGE_STUB }).catch(constVoid);
      }
      return send(method, params);
    };
    return session;
  };
};

/** A start the open's own limit ended; its name marks it as a timeout for the operation error. */
const startTimeout = () =>
  Object.assign(new Error("The browser never started before the open's limit passed."), {
    name: "TimeoutError",
  });

/**
 * Bounds a start by the open's remaining limit, never by a shorter one of its own. A launch that
 * finishes after the limit is abandoned and closed here, so it outlives no open.
 */
const startedWithin = async <A>(
  operation: Promise<A>,
  timeoutMs: number | undefined,
  abandon: (started: A) => void,
) => {
  if (timeoutMs === undefined) return operation;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(startTimeout());
        }, timeoutMs);
      }),
    ]);
  } catch (cause) {
    if (expired) void operation.then(abandon, constVoid);
    throw cause;
  } finally {
    clearTimeout(timer);
  }
};

interface Options {
  readonly profilesDir: string;
  readonly executable: () => Promise<string>;
  /**
   * A path that starts `executable`, such as one that moves Chrome out of the server's cgroup.
   * Released after the whole launch call, since Playwright retries the same path after a glibc race.
   */
  readonly launcher?: (
    executable: string,
    options?: { readonly lowestPriority?: boolean },
  ) => Promise<{ readonly path: string; readonly release: () => Promise<void> } | undefined>;
  readonly diagnose?: (executable: string, cause: unknown) => Promise<unknown>;
  readonly env?: NodeJS.ProcessEnv;
  /** Names Chrome in the browser's own user agent, which is all a service worker ever sends. */
  readonly chrome: { readonly version: string; readonly platform: NodeJS.Platform };
  /** Closes the shared browser once it has held no context for this long. */
  readonly idleBrowserMs?: number;
  readonly onContextClose?: (context: BrowserContext) => void;
}

const UA_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

// Chrome froze its user agent apart from the major version.
const UA_SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  linux: "X11; Linux x86_64",
  win32: "Windows NT 10.0; Win64; x64",
};

const chromeToken = (major: string) => `Chrome/${major}.0.0.0`;

const chromeUserAgent = (chrome: Options["chrome"]) => {
  const major = /^\d+/.exec(chrome.version)?.[0];
  const system = UA_SYSTEMS[chrome.platform];
  return major && system
    ? `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${chromeToken(major)} Safari/537.36`
    : null;
};

/** Change user agent and Sec-CH-UA together; sites block mismatches. */
const chromeIdentity = (
  browser: { readonly product: string; readonly userAgent: string },
  host: { readonly platform: NodeJS.Platform; readonly arch: string; readonly release: string },
) => {
  // A launch that already named Chrome in the user agent still reports the headless product.
  const version = /^(?:Headless)?Chrome\/((\d+)[\d.]*)/.exec(browser.product);
  const fullVersion = version?.[1];
  const major = version?.[2];
  if (!version || !fullVersion || !major) return null;
  const brands = (names: (version: string) => string) => [
    { brand: "Chromium", version: names(major) },
    { brand: "Google Chrome", version: names(major) },
    { brand: "Not A(Brand", version: names("99") },
  ];
  return {
    userAgent: browser.userAgent.replace(/HeadlessChrome\/[\d.]+/, chromeToken(major)),
    userAgentMetadata: {
      brands: brands((value) => value),
      fullVersionList: brands((value) => (value === major ? fullVersion : `${value}.0.0.0`)),
      platform: UA_PLATFORMS[host.platform] ?? "Unknown",
      platformVersion: host.platform === "linux" ? host.release : "",
      architecture: host.arch.startsWith("arm") ? "arm" : "x86",
      bitness: host.arch.endsWith("64") ? "64" : "32",
      model: "",
      mobile: false,
      wow64: false,
    },
  };
};

export const presentAsChrome = async (
  cdp: CDPSession,
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
) => {
  const browser = await cdp.send("Browser.getVersion");
  const identity = chromeIdentity(browser, { ...host, release: NodeOS.release() });
  if (identity) await cdp.send("Emulation.setUserAgentOverride", identity);
};

export class ServerBrowserContexts {
  private readonly options: Options;
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly clearing = new Map<
    string,
    { readonly clear: boolean; readonly promise: Promise<void> }
  >();
  private browser: Promise<Browser> | undefined;
  private readonly held = new Map<
    BrowserContext,
    {
      readonly shared: boolean;
      readonly key: string | null;
      holds: number;
      cache?: Promise<BrowserContext>;
    }
  >();
  private sharedStarts = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly managedContexts = new Set<BrowserContext>();
  private readonly proxies = new Map<BrowserContext, ManagedBrowserProxy>();
  private readonly managedPolicies = new Map<
    BrowserContext,
    { readonly policy: () => Promise<ReadonlyArray<string> | null>; readonly initial: string }
  >();
  private closing: Promise<void> | undefined;

  constructor(options: Options) {
    this.options = options;
  }

  private async launchOptions() {
    const executable = await this.options.executable();
    const env = this.options.env ?? process.env;
    // A page's override never reaches its workers, so the browser itself must name Chrome.
    const userAgent = chromeUserAgent(this.options.chrome);
    return {
      executable,
      env,
      args: [
        "--disable-gpu",
        "--force-device-scale-factor=2",
        "--disable-blink-features=AutomationControlled",
        // Lets a page register its own tools (WebMCP) for the agent's page-tools calls.
        "--enable-features=WebMCP",
        ...(userAgent ? [`--user-agent=${userAgent}`] : []),
      ],
      // Playwright's flooding-protection opt-out lets a page navigate unthrottled, as no real Chrome does.
      ignoreDefaultArgs: ["--enable-automation", "--disable-ipc-flooding-protection"],
      headless: true,
      // Only an explicit operator opt-out disables sandboxing. Launch errors never do.
      chromiumSandbox: !sandboxDisabled(env),
    };
  }

  private async launch<A>(
    executable: string,
    start: (executablePath: string) => Promise<A>,
    options?: { readonly lowestPriority?: boolean },
  ) {
    let release: (() => Promise<void>) | undefined;
    try {
      const launcher = await this.options.launcher?.(executable, options);
      release = launcher?.release;
      return await start(launcher?.path ?? executable);
    } catch (cause) {
      throw (await this.options.diagnose?.(executable, cause)) ?? cause;
    } finally {
      await release?.().catch(constVoid);
    }
  }

  private sharedBrowser() {
    if (!this.browser) {
      const launched = this.launchOptions().then(async ({ executable, ...options }) => {
        const { chromium } = loadPlaywright();
        const browser = await this.launch(executable, (executablePath) =>
          chromium.launch({ ...options, executablePath }),
        );
        stubWorkerBadges(browser);
        browser.on("disconnected", () => {
          if (this.browser === launched) this.browser = undefined;
        });
        return browser;
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The preview browser is closed."));
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    const cached = this.contexts.get(key);
    if (cached) return cached;
    const cleared = this.clearing.get(key)?.promise.catch(constVoid) ?? Promise.resolve();
    const pending = cleared
      .then(() => {
        if (this.closing) throw new Error("The preview browser is closed.");
        return this.createContext(profileId, isolationKey);
      })
      .then(async (context) => {
        const held = this.held.get(context);
        if (held) held.cache = pending;
        context.on("close", () => {
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
          this.options.onContextClose?.(context);
        });
        for (const page of context.pages()) await page.close().catch(constVoid);
        if (this.closing) {
          await context.close().catch(constVoid);
          throw new Error("The preview browser is closed.");
        }
        return context;
      });
    this.contexts.set(key, pending);
    void pending.catch(() => {
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
    });
    return pending;
  }

  private async createContext(profileId: string, isolationKey?: string) {
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    const contextOptions = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    if (isolationKey !== undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID) {
      return this.sharedContext(contextOptions, key);
    }
    const directory = this.profileDirectory(profileId);
    await NodeFSP.mkdir(directory, { recursive: true });
    const { executable, ...options } = await this.launchOptions();
    const { chromium } = loadPlaywright();
    const context = await this.launch(executable, (executablePath) =>
      chromium.launchPersistentContext(directory, {
        ...options,
        ...contextOptions,
        executablePath,
      }),
    );
    stubWorkerBadges(context);
    this.track(context, false, key);
    return context;
  }

  private async sharedContext(
    options?: Parameters<Browser["newContext"]>[0],
    key: string | null = null,
  ) {
    clearTimeout(this.idleTimer);
    this.sharedStarts += 1;
    const launched = this.sharedBrowser();
    try {
      const context = await (await launched).newContext(options);
      this.track(context, true, key);
      return context;
    } finally {
      this.sharedStarts -= 1;
      this.retireWhenIdle(launched);
    }
  }

  /** Retires the shared browser once it has held no context for the configured idle period. */
  private retireWhenIdle(launched: Promise<Browser>) {
    const delay = this.options.idleBrowserMs;
    if (delay === undefined || this.closing || this.sharedStarts > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.retire(launched), delay);
    this.idleTimer.unref();
  }

  private async retire(launched: Promise<Browser>) {
    const browser = await launched.catch(() => undefined);
    if (!browser || this.browser !== launched || this.sharedStarts > 0) return;
    if (browser.contexts().length > 0) return;
    this.browser = undefined;
    await browser.close().catch(constVoid);
  }

  private track(context: BrowserContext, shared: boolean, key: string | null) {
    if (this.held.has(context)) return;
    this.held.set(context, { shared, key, holds: 0 });
    context.once("close", () => {
      this.held.delete(context);
      const launched = this.browser;
      if (shared && launched !== undefined) this.retireWhenIdle(launched);
    });
  }

  hold(context: BrowserContext) {
    const entry = this.held.get(context);
    if (entry) entry.holds += 1;
  }

  release(context: BrowserContext) {
    const entry = this.held.get(context);
    if (!entry || entry.holds === 0) return;
    entry.holds -= 1;
    if (entry.holds > 0) return;
    const closing = context.close().catch(constVoid);
    const key = entry.key;
    if (key === null) return;
    // A profile's storage cannot be reopened until its browser has gone, so
    // the next request for this key waits for the close. A cached reopen owns
    // its own entry; this release must not drop it.
    if (this.contexts.get(key) === entry.cache) this.contexts.delete(key);
    // A clear covers both the close and the storage deletion, so chain the
    // close behind it rather than replacing it.
    const current = this.clearing.get(key);
    const pending = {
      clear: current?.clear ?? false,
      promise:
        current === undefined ? closing : current.promise.catch(constVoid).then(() => closing),
    };
    this.clearing.set(key, pending);
    void pending.promise.finally(() => {
      if (this.clearing.get(key) === pending) this.clearing.delete(key);
    });
  }

  async managedContext(options: {
    readonly serverPort: number;
    readonly policy: () => Promise<ReadonlyArray<string> | null>;
    readonly allowlistOnly?: boolean;
    readonly onDecision?: (decision: {
      readonly host: string;
      readonly port: number;
      readonly allowed: boolean;
    }) => void;
    /** Runs Chrome at the machine's lowest priority, carrying this argument so its processes can be found. */
    readonly journey?: { readonly marker: string };
    /** What is left of the open's limit; absent when the caller set none, as a popup or a reuse does. */
    readonly startTimeoutMs?: number;
  }) {
    if (this.closing) throw new Error("The preview browser is closed.");
    const initial = await options.policy();
    if (initial === null) throw new Error("Managed browser access was revoked for this project.");
    const proxy = await ManagedBrowserProxy.start(options);
    let browser: Browser | undefined;
    try {
      const launch = await startedWithin(
        this.launchOptions(),
        options.startTimeoutMs,
        // Nothing has launched yet, so there is nothing to close.
        constVoid,
      );
      const { chromium } = loadPlaywright();
      const { executable, ...launchOptions } = launch;
      browser = await startedWithin(
        this.launch(
          executable,
          (executablePath) =>
            chromium.launch({
              ...launchOptions,
              executablePath,
              // The open's own limit races the launch; Playwright's cap stays only for a start with none.
              timeout: options.startTimeoutMs === undefined ? 10_000 : 0,
              proxy: { server: "per-context" },
              args: [
                ...launch.args,
                "--proxy-bypass-list=<-loopback>",
                "--disable-quic",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                ...(options.journey === undefined ? [] : [options.journey.marker]),
              ],
            }),
          { lowestPriority: options.journey !== undefined },
        ),
        options.startTimeoutMs,
        (late) => void late.close().catch(constVoid),
      );
      const context = await startedWithin(
        browser.newContext({
          viewport: { width: 1280, height: 800 },
          deviceScaleFactor: 2,
          proxy: { ...proxy.configuration, bypass: "<-loopback>" },
          serviceWorkers: "block",
        }),
        options.startTimeoutMs,
        // The catch below closes this browser, which closes a context that arrives late.
        constVoid,
      );
      this.managedContexts.add(context);
      this.track(context, false, null);
      this.proxies.set(context, proxy);
      this.managedPolicies.set(context, {
        policy: options.policy,
        initial: JSON.stringify(initial),
      });
      const managedBrowser = browser;
      context.once("close", () => {
        this.managedContexts.delete(context);
        this.proxies.delete(context);
        this.managedPolicies.delete(context);
        void proxy.close();
        void managedBrowser.close();
        this.options.onContextClose?.(context);
      });
      browser.once("disconnected", () => {
        void context.close();
        void proxy.close();
      });
      const current = await options.policy();
      if (this.closing || current === null || JSON.stringify(current) !== JSON.stringify(initial)) {
        await context.close();
        throw new Error(
          this.closing
            ? "The preview browser is closed."
            : "Managed browser access was revoked while the browser started.",
        );
      }
      return context;
    } catch (error) {
      await browser?.close();
      await proxy.close();
      throw error;
    }
  }

  async refreshManagedPolicies() {
    await Promise.all(
      [...this.managedPolicies].map(async ([context, entry]) => {
        const current = await entry.policy();
        if (current === null || JSON.stringify(current) !== entry.initial) await context.close();
      }),
    );
  }

  networkRefusalCount(context: BrowserContext) {
    return this.proxies.get(context)?.refusalCount ?? 0;
  }

  networkRefusals(context: BrowserContext) {
    return this.proxies.get(context)?.refusals ?? [];
  }

  private profileDirectory(profileId: string) {
    const encoded = encodeURIComponent(profileId);
    return NodePath.join(
      this.options.profilesDir,
      profileId === "." || profileId === ".." ? encoded.replaceAll(".", "%2E") : encoded,
    );
  }

  async scratchPage() {
    if (this.closing) throw new Error("The preview browser is closed.");
    const context = await this.sharedContext();
    try {
      const page = await context.newPage();
      page.once("close", () => void context.close().catch(constVoid));
      return page;
    } catch (cause) {
      await context.close().catch(constVoid);
      throw cause;
    }
  }

  async connectDesktopPage(endpoint: string) {
    const { chromium } = loadPlaywright();
    // Only a same-machine desktop backend gets the browser channel, so uploads can pass file paths.
    const browser = await chromium.connectOverCDP(endpoint, { isLocal: true, timeout: 15_000 });
    const page = browser.contexts().flatMap((context) => context.pages())[0];
    if (!page) {
      await browser.close().catch(constVoid);
      throw new Error("The desktop tab has no page.");
    }
    return { browser, page };
  }

  async clearProfile(profileId: string) {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
    const key = JSON.stringify([profileId, null]);
    const existing = this.clearing.get(key);
    if (existing?.clear) return existing.promise;
    const previous = this.contexts.get(key);
    if (previous !== undefined) this.contexts.delete(key);
    // A release may still be closing this profile's browser, and its storage
    // cannot be removed underneath it, so both clear and reopen wait for it.
    const cleared = existing?.promise.catch(constVoid) ?? Promise.resolve();
    const promise = cleared.then(async () => {
      if (previous !== undefined) {
        const context = await previous.catch(() => undefined);
        await context?.close();
      }
      await NodeFSP.rm(this.profileDirectory(profileId), { recursive: true, force: true });
    });
    const entry = { clear: true, promise };
    this.clearing.set(key, entry);
    try {
      await promise;
    } finally {
      if (this.clearing.get(key) === entry) this.clearing.delete(key);
    }
  }

  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose() {
    clearTimeout(this.idleTimer);
    await Promise.allSettled([
      ...[...this.clearing.values()].map((entry) => entry.promise),
      ...this.contexts.values().map(async (pending) => (await pending).close()),
      ...[...this.managedContexts].map((context) => context.close()),
    ]);
    const browser = await this.browser?.catch(() => undefined);
    await browser?.close().catch(constVoid);
    this.contexts.clear();
    this.held.clear();
  }
}
