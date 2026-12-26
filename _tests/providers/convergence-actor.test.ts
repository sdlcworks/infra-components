import { expect, test } from "bun:test";
test("Provider declarations construct their convergence actor", () => {
  const result = Bun.spawnSync([process.execPath, "test", `${import.meta.dir}/fixtures/convergence-actor.fixture.ts`], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
});
