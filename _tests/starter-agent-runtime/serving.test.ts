import { afterEach, describe, expect, test } from "bun:test";
import { serve, type HostStanding } from "../../organization-integrations/starter-agent-runtime/conductor/serving";

let stop: () => void = () => undefined;
afterEach(() => stop());

function asked(standing: HostStanding) {
  const serving = serve({ port: 0, standing: () => standing });
  stop = serving.stop;
  return async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${serving.port}${path}`);
    return { status: response.status, text: await response.text() };
  };
}

describe("the host's own account", () => {
  test("ready while pending is heard and the harness is healthy", async () => {
    const ask = asked({ lastPendingOkAt: Date.now() - 50_000, harnessHealthy: true });
    expect((await ask("/ready")).status).toBe(200);
  });

  test("ready turns 503 when pending is refused for 60 s, and names pending", async () => {
    for (const lastPendingOkAt of [undefined, Date.now() - 61_000]) {
      const ask = asked({ lastPendingOkAt, harnessHealthy: true });
      expect(await ask("/ready")).toEqual({ status: 503, text: "not ready: pending" });
      expect((await ask("/live")).status).toBe(200);
      stop();
    }
  });

  test("ready turns 503 when the harness is down, and names the harness", async () => {
    const ask = asked({ lastPendingOkAt: Date.now(), harnessHealthy: false });
    expect(await ask("/ready")).toEqual({ status: 503, text: "not ready: harness" });
    expect((await ask("/live")).status).toBe(200);
  });
});
