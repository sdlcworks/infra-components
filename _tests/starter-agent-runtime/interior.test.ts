import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readCharge } from "../../organization-integrations/starter-agent-runtime/conductor/charge";
import { InteriorStore } from "../../organization-integrations/starter-agent-runtime/conductor/interior";

const tempFile = async () => path.join(await mkdtemp(path.join(tmpdir(), "starter-interior-")), "interior.json");
const seed = { refresh_token: "seed-1", client_id: "c" };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("charge and carried interior", () => {
  test("readCharge names every missing variable", () => {
    expect(readCharge({})).toEqual({
      ok: false,
      missing: ["SDLC_PLATFORM_ADDRESS", "STARTER_RUNTIME", "STARTER_STANDING_CREDENTIAL_FILE", "STARTER_INTERIOR_FILE"],
    });
  });

  test("reads the optional openrouter wire model", () => {
    const base = { SDLC_PLATFORM_ADDRESS: "http://p", STARTER_RUNTIME: "starter-agent-runtime", STARTER_STANDING_CREDENTIAL_FILE: "/s", STARTER_INTERIOR_FILE: "/i" };
    const set = readCharge({ ...base, STARTER_OPENROUTER_WIRE_MODEL: " z-ai/glm-5.3:free " });
    expect(set.ok && set.charge.openrouterWireModel).toBe("z-ai/glm-5.3:free");
    const unset = readCharge(base);
    expect(unset.ok && "openrouterWireModel" in unset.charge).toBe(false);
    const blank = readCharge({ ...base, STARTER_OPENROUTER_WIRE_MODEL: "  " });
    expect(blank.ok && "openrouterWireModel" in blank.charge).toBe(false);
  });

  test("defaults poll to 2", () => {
    const charge = readCharge({
      SDLC_PLATFORM_ADDRESS: "http://p",
      STARTER_RUNTIME: "starter-agent-runtime",
      STARTER_STANDING_CREDENTIAL_FILE: "/s",
      STARTER_INTERIOR_FILE: "/i",
    });
    expect(charge.ok && charge.charge.pollSeconds).toBe(2);
  });

  test("open seeds once and prefers stored state", async () => {
    const file = await tempFile();
    const first = await InteriorStore.open(file, seed);
    await first.update((draft) => {
      draft.standing.refresh_token = "rotated";
    });
    await first.flush();
    const second = await InteriorStore.open(file, { refresh_token: "other", client_id: "c" });
    expect(second.read().standing.refresh_token).toBe("rotated");
  });

  test("persists the rotated refresh token once flushed", async () => {
    const file = await tempFile();
    const store = await InteriorStore.open(file, seed);
    await store.update((draft) => {
      draft.standing.refresh_token = "rotated-2";
    });
    await store.flush();
    expect(JSON.parse(await readFile(file, "utf8")).standing.refresh_token).toBe("rotated-2");
  });

  test("concurrent updates serialize", async () => {
    const store = await InteriorStore.open(await tempFile(), seed);
    await store.update((draft) => {
      draft.agents.a = {
        agent_id: "a", admitted_at: "", claimed_at: "", envelope: {} as never,
        embodiment: { refresh_token: "", client_id: "", held_identity_id: "" }, attention_attached: false, frontier: {},
      };
    });
    await Promise.all(Array.from({ length: 50 }, () => store.update((draft) => {
      const frontier = draft.agents.a!.frontier;
      frontier.t = (frontier.t ?? 0) + 1;
    })));
    expect(store.read().agents.a!.frontier.t).toBe(50);
  });

  test("an update is visible at once and does not wait for the durable write", async () => {
    const gate = deferred();
    const written: string[] = [];
    const store = await InteriorStore.open(await tempFile(), seed, {
      write: async (_file, interior) => {
        written.push(interior.standing.refresh_token);
        if (written.length === 2) await gate.promise;
      },
    });
    await store.update((draft) => { draft.standing.refresh_token = "r1"; });
    expect(store.read().standing.refresh_token).toBe("r1");
    for (let i = 2; i <= 51; i++) await store.update((draft) => { draft.standing.refresh_token = `r${i}`; });
    gate.resolve();
    await store.flush();
    expect(written).toEqual(["seed-1", "r1", "r51"]);
  });

  test("a failed write is reported, not thrown at the updater, and retried", async () => {
    let fail = false;
    const durable: string[] = [];
    const logs: string[] = [];
    const store = await InteriorStore.open(await tempFile(), seed, {
      log: (line) => logs.push(line),
      write: async (_file, interior) => {
        if (fail) throw new Error("disk full");
        durable.push(interior.standing.refresh_token);
      },
    });
    fail = true;
    await store.update((draft) => { draft.standing.refresh_token = "r1"; });
    await expect(store.flush()).rejects.toThrow("disk full");
    expect(logs.some((line) => line.includes("disk full"))).toBe(true);
    fail = false;
    await store.flush();
    expect(durable[durable.length - 1]).toBe("r1");
  });

  test("interior file is private", async () => {
    const file = await tempFile();
    await InteriorStore.open(file, seed);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
