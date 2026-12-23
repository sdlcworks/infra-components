// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { test } from "node:test";
import { grounding } from "../resident-fixture.test.ts";
import { previewEnvironment, previewNote, previewUrlTemplate } from "./preview.ts";
import { t3Environment } from "./service.ts";

const TEMPLATE = "https://{port}-b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works";
const note = previewNote(TEMPLATE, 6768);

test("the preview template is the run's own edge name behind a port label, in the environment T3 serves with", () => {
  assert.equal(previewUrlTemplate(grounding), TEMPLATE);
  assert.equal(previewUrlTemplate({ ...grounding, serving: { scheme: "http", host: "10.0.0.9", port: 6768 } }), TEMPLATE);
  assert.equal(t3Environment("/holder", 6768, previewEnvironment(TEMPLATE), []).SDLC_PREVIEW_URL_TEMPLATE, TEMPLATE);
});

test("a machine registered over https has no preview address, because the edge serves none for it", () => {
  assert.equal(previewUrlTemplate({ ...grounding, serving: { scheme: "https", host: "6768-sbx1.e2b.app", port: 443 } }), null);
  assert.deepEqual(previewEnvironment(null), {});
});

test("the note gives the machine's address, the ports the edge admits and the host to allow", () => {
  assert.ok(note.includes("`https://P-b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works`"));
  assert.ok(note.includes("https://3000-b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works)"));
  assert.ok(note.includes("from 1024 to 65535 other than 6768"));
  assert.ok(note.includes("allow `.edge.dev0.sdlc.works`"));
});
