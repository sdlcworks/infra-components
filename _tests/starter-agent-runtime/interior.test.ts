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

const charged = {
  SDLC_PLATFORM_ADDRESS: "http://p",
  STARTER_RUNTIME: "starter-agent-runtime",
  STARTER_STANDING_CREDENTIAL: JSON.stringify(seed),
  STARTER_INTERIOR_FILE: "/i",
  STARTER_HARNESS_EXECUTABLE: "/h/t3",
  STARTER_HARNESS_PATH: "/h/bin:/bin",
  STARTER_HARNESS_HOME: "/h/home",
  STARTER_HARNESS_WORK: "/h/work",
};

describe("charge and carried interior", () => {
  test("readCharge names every missing variable", () => {
    expect(readCharge({})).toEqual({
      ok: false,
      missing: Object.keys(charged),
    });
  });

  test("reads the optional openrouter wire model", () => {
    const set = readCharge({ ...charged, STARTER_OPENROUTER_WIRE_MODEL: " z-ai/glm-5.3:free " });
    expect(set.ok && set.charge.openrouterWireModel).toBe("z-ai/glm-5.3:free");
    const unset = readCharge(charged);
    expect(unset.ok && "openrouterWireModel" in unset.charge).toBe(false);
    const blank = readCharge({ ...charged, STARTER_OPENROUTER_WIRE_MODEL: "  " });
    expect(blank.ok && "openrouterWireModel" in blank.charge).toBe(false);
  });

  test("defaults poll to 2", () => {
    const charge = readCharge(charged);
    expect(charge.ok && charge.charge.pollSeconds).toBe(2);
  });

  test("an unreadable standing credential is refused without printing it", () => {
    for (const unreadable of ["secret-standing", JSON.stringify({ refresh_token: "secret-standing" })]) {
      const refused = readCharge({ ...charged, STARTER_STANDING_CREDENTIAL: unreadable });
      expect(refused).toEqual({ ok: false, unreadable: "STARTER_STANDING_CREDENTIAL" });
    }
  });

  test("the harness is given a lesser uid only when one is named", () => {
    const harness = { executable: "/h/t3", searchPath: "/h/bin:/bin", home: "/h/home", work: "/h/work" };
    expect(readCharge(charged)).toMatchObject({ ok: true, charge: { standing: seed, harness } });
    const named = readCharge({ ...charged, STARTER_HARNESS_UID: "10001" });
    expect(named.ok && named.charge.harness).toEqual({ ...harness, uid: 10001 });
  });

  test("the stored, rotated standing is preferred while the seed is the same", async () => {
    const file = await tempFile();
    const first = await InteriorStore.open(file, seed);
    await first.update((draft) => {
      draft.standing.refresh_token = "rotated";
    });
    await first.flush();
    const second = await InteriorStore.open(file, seed);
    expect(second.read().standing.refresh_token).toBe("rotated");
  });

  test("a different seed replaces the standing and keeps the agents", async () => {
    const file = await tempFile();
    const first = await InteriorStore.open(file, seed);
    await first.update((draft) => {
      draft.standing.refresh_token = "rotated";
      draft.agents.a = {
        agent_id: "a", admitted_at: "", claimed_at: "", envelope: {} as never,
        embodiment: { refresh_token: "e", client_id: "", held_identity_id: "" }, attention_attached: true, frontier: { t: 4 },
      };
    });
    await first.flush();
    const renewed = { refresh_token: "seed-2", client_id: "c2" };
    await InteriorStore.open(file, renewed);
    const { standing, agents } = JSON.parse(await readFile(file, "utf8"));
    expect(standing).toEqual(renewed);
    expect(agents.a).toMatchObject({ embodiment: { refresh_token: "e" }, frontier: { t: 4 } });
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
