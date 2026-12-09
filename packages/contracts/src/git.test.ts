import { describe, expect, it } from "vite-plus/test";

import { isLocalSlipJayRunner } from "./git.ts";

describe("isLocalSlipJayRunner", () => {
  it("treats any loopback port as this machine and SSH as another", () => {
    expect(isLocalSlipJayRunner("http://127.0.0.1:7787")).toBe(true);
    expect(isLocalSlipJayRunner("http://127.0.0.1:7788")).toBe(true);
    expect(isLocalSlipJayRunner("ssh://peach-box")).toBe(false);
    expect(isLocalSlipJayRunner(null)).toBe(false);
  });
});
