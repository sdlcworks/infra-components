import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Template, defaultBuildLogger } from "e2b";
import { devMachineTemplate, recipeDigest, templateName } from "./recipe.mjs";

const [definitionRoot, cpu, memory, freeDisk] = process.argv.slice(2);
if (!definitionRoot || !cpu || !memory || !freeDisk) throw new Error("usage: build.mjs <definition-dir> <cpu> <memory-mib> <min-free-disk-mib>");
if (!process.env.E2B_API_KEY) throw new Error("E2B_API_KEY is required");
const read = (name) => readFileSync(join(definitionRoot, name), "utf8");
const definition = {
  flakeNix: read("flake.nix"),
  flakeLock: read("flake.lock"),
  entryFiles: ["bootstrap.sh", "leased-credential.sh"].map((path) => ({ path, content: read(path) })),
};
const name = templateName(definition);
const built = await Template.build(devMachineTemplate(Template, definition), name, {
  cpuCount: Number(cpu),
  memoryMB: Number(memory),
  minFreeDiskMb: Number(freeDisk),
  onBuildLogs: defaultBuildLogger(),
});
process.stdout.write(JSON.stringify({ name, recipeDigest: recipeDigest(definition), templateId: built.templateId, buildId: built.buildId }) + "\n");
