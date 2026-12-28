// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { test } from "node:test";
import { previewNote } from "./preview.ts";

const note = previewNote("https://edge.dev0.sdlc.works", 6768);

test("the note sends the agent to the platform for the address and states none itself", () => {
  assert.ok(note.includes("sdlc devenvironment resident-preview-address-read --in '{}'"));
  assert.ok(note.includes("`https://P-NAME.EDGE_DOMAIN/`"));
  assert.ok(note.includes("If the answer is `{}`"));
  assert.doesNotMatch(note, /[0-9a-f]{32}/);
  assert.ok(!note.includes("SDLC_PREVIEW_URL_TEMPLATE"));
});

test("the note says a preview is public, and gives the ports and the host to allow", () => {
  assert.ok(note.includes("Anyone who has the address can open it, without signing in."));
  assert.ok(!note.includes("signed in"));
  assert.ok(note.includes("from 1024 to 65535 other than 6768"));
  assert.ok(note.includes("allow `.edge.dev0.sdlc.works`"));
});

test("the note says how to give a server its app's address, and when to use the port", () => {
  assert.ok(note.includes("`SDLC_PREVIEW_APP=APP`"));
  assert.ok(note.includes("`https://APP-NAME.EDGE_DOMAIN/`"));
  assert.ok(note.includes("`https://P-NAME.EDGE_DOMAIN/`"));
  assert.ok(note.includes("other than 6768 and 6770"));
});
