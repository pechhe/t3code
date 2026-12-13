import { describe, expect, it } from "vite-plus/test";
import { rowShowsMachine } from "./sidebarRowMachine.logic";

describe("rowShowsMachine", () => {
  it("leaves the machine off rows on the primary environment of a single-environment sidebar", () => {
    expect(
      rowShowsMachine("local", { currentEnvironmentId: "local", showsEnvironmentMachines: false }),
    ).toBe(false);
  });

  it("names the machine of a row from another environment", () => {
    expect(
      rowShowsMachine("remote", { currentEnvironmentId: "local", showsEnvironmentMachines: false }),
    ).toBe(true);
    expect(
      rowShowsMachine("remote", { currentEnvironmentId: null, showsEnvironmentMachines: false }),
    ).toBe(true);
  });

  it("names every row's machine once projects span environments", () => {
    expect(
      rowShowsMachine("local", { currentEnvironmentId: "local", showsEnvironmentMachines: true }),
    ).toBe(true);
  });
});
