export type HostStanding = { lastPendingOkAt: number | undefined; harnessHealthy: boolean };

export const PENDING_FRESH_MS = 60_000;
const ANY_INTERFACE = "0.0.0.0";
const LIVE_PATH = "/live";
const READY_PATH = "/ready";

function blindness({ lastPendingOkAt, harnessHealthy }: HostStanding): string[] {
  return [
    ...(lastPendingOkAt === undefined || Date.now() - lastPendingOkAt > PENDING_FRESH_MS ? ["pending"] : []),
    ...(harnessHealthy ? [] : ["harness"]),
  ];
}

export function serve(opts: { port: number; standing(): HostStanding | Promise<HostStanding> }): { port: number; stop(): void } {
  const server = Bun.serve({
    hostname: ANY_INTERFACE,
    port: opts.port,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === LIVE_PATH) return new Response("live");
      if (pathname !== READY_PATH) return new Response(null, { status: 404 });
      const blind = blindness(await opts.standing());
      return blind.length === 0
        ? new Response("ready")
        : new Response(`not ready: ${blind.join(", ")}`, { status: 503 });
    },
  });
  return { port: server.port!, stop: () => void server.stop(true) };
}
