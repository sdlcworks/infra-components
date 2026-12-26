import assert from "node:assert/strict";
import { test } from "bun:test";
import { definitionProgram, templateName } from "../../_task-providers/e2b-template/recipe.mjs";

const document = { name: "dev-machine", program: { flake_nix: "{ }\n", flake_lock: "{}\n", entry_files: [
  { path: "bootstrap.sh", content: "echo\n" }, { path: "leased-credential.sh", content: "echo\n" }, { path: "edge-origin", content: "https://edge.dev0.sdlc.works\n" },
] } };

test("the template stages every entry file the definition declares", () => {
  const program = definitionProgram(document);
  assert.deepEqual(program.entryFiles.map((file) => file.path), ["bootstrap.sh", "leased-credential.sh", "edge-origin"]);
  assert.equal(program.flakeNix, "{ }\n");
  assert.match(templateName(program), /^sdlc-dev-machine-[0-9a-f]{12}$/);
});

test("a definition without a well-formed program is refused", () => {
  for (const bad of [{}, { program: { flake_nix: "", flake_lock: "{}", entry_files: [] } }, { program: { flake_nix: "x", flake_lock: "y", entry_files: [{ path: 1, content: "" }] } }])
    assert.throws(() => definitionProgram(bad), /dev-machine-definition-program-invalid/);
});
