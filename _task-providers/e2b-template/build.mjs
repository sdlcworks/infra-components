import { readFileSync } from "node:fs";
import { Template, defaultBuildLogger } from "e2b";
import { definitionProgram, devMachineTemplate, recipeDigest, templateName } from "./recipe.mjs";

const [definitionPath, cpu, memory, freeDisk, maxCpu, maxMemory] = process.argv.slice(2);
if (!definitionPath || !cpu || !memory || !freeDisk)
  throw new Error("usage: build.mjs <definition.json> <cpu> <memory-mib> <min-free-disk-mib> [max-cpu] [max-memory-mib]");
if (!process.env.E2B_API_KEY) throw new Error("E2B_API_KEY is required");
const definition = definitionProgram(JSON.parse(readFileSync(definitionPath, "utf8")));
const name = templateName(definition);
const built = await Template.build(devMachineTemplate(Template, definition), name, {
  cpuCount: Number(cpu),
  memoryMB: Number(memory),
  minFreeDiskMb: Number(freeDisk),
  ...(maxCpu === undefined ? {} : { maxCpuCount: Number(maxCpu) }),
  ...(maxMemory === undefined ? {} : { maxMemoryMB: Number(maxMemory) }),
  onBuildLogs: defaultBuildLogger(),
});
process.stdout.write(JSON.stringify({ name, recipeDigest: recipeDigest(definition), templateId: built.templateId, buildId: built.buildId }) + "\n");
