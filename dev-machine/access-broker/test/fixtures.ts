import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server } from "node:http";
import type { Socket } from "node:net";
import type { TestContext } from "node:test";

export function brokerEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    BROKER_APEX_ORIGIN: "https://broker.example.test",
    BROKER_MACHINE_DOMAIN: "machine.example.test",
    PLATFORM_ORIGIN: "http://127.0.0.1:3000",
    BROKER_OAUTH_SCOPE: "platform",
    BROKER_CLIENT_ID: "sdlc-machine-access-broker",
    BROKER_STATE_DIR: "/tmp/machine-access-broker",
    BROKER_LISTEN_PORT: "8080",
    BROKER_EDGE_CREDENTIAL_FILE: "/run/secrets/edge-credential.json",
    BROKER_TRUSTED_FRONT_CIDRS: "10.0.0.0/8,2001:db8::/32",
    BROKER_CONSOLE_MACHINE_URL: "https://console.example.test/machines/{machineName}",
    ...overrides,
  };
}

export async function listen(t: TestContext, server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (address && typeof address !== "string") resolve(address.port);
      else reject(new Error("test-listener-address-missing"));
    });
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return port;
}

export type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

export function send(
  port: number,
  path: string,
  options: { method?: string; headers?: OutgoingHttpHeaders; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, ...options }, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk: string) => { body += chunk; });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.setTimeout(3000, () => req.destroy(new Error("test-request-timeout")));
    req.once("error", reject);
    req.end(options.body);
  });
}
