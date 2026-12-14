// @effect-diagnostics nodeBuiltinImport:off - Compare raw source bytes to Git's blob IDs without a checkout.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { assert, it } from "@effect/vitest";
import { migrationManifest, skippedV2Migrations } from "./Migrations.ts";

it("matches shipped migration bodies, ledger slots and accepted names to the Peach lock", () => {
  const lock = NodeFS.readFileSync(
    new URL("../../../../fork/migrations.lock", import.meta.url),
    "utf8",
  );
  const lines = lock.trimEnd().split("\n");
  assert.equal(lines.length, migrationManifest.length);
  const history = migrationManifest.map(([id, name]) => ({ id, name }));
  for (const [index, line] of lines.entries()) {
    const [blob, file, name, ...aliases] = line.split(" ");
    assert.ok(blob && file && name, `Invalid migration lock entry: ${line}`);
    const id = index + 1;
    assert.deepEqual(migrationManifest[index], [id, name]);
    assert.ok([name, ...aliases].some((n) => file === `${String(id).padStart(3, "0")}_${n}.ts`));
    const bytes = NodeFS.readFileSync(new URL(`./Migrations/${file}`, import.meta.url));
    const hash = NodeCrypto.createHash("sha1")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    assert.equal(hash, blob, `Changed migration ${file}`);
    for (const alias of aliases) {
      assert.deepEqual(skippedV2Migrations(history.with(index, { id, name: alias })), []);
    }
  }
});
