import { readFileSync } from "node:fs";
import path from "node:path";
import type { ServerSeat } from "../../organization-integrations/starter-agent-runtime/harness/embodiment";
import type { HarnessSettings } from "../../organization-integrations/starter-agent-runtime/harness/settings";
import { emptyDirectory } from "../../organization-integrations/starter-agent-runtime/harness/server";

type Command = Record<string, any>;
type Run = { id: string; userMessageId: string; status: string };
type Item = { type: string; runId: string; text?: string; failure?: { code: string; message: string } };
type Thread = { runs: Run[]; turnItems: Item[] };
export type Ending = { status: string; said?: string[]; failure?: { code: string; message: string } };
export type Conduct = (command: Command, count: number) => Ending | Promise<Ending>;

const BEARER = "control-bearer";

export const answering = (text: string): Ending => ({ status: "completed", said: [text] });

// The harness's control surface as observed: idempotent by commandId, strict about names and live instances.
export function startFakeControl(home: string, conduct: Conduct) {
  const commands: Command[] = [];
  const accepted = new Set<string>();
  const projects = new Set<string>();
  const threads = new Map<string, Thread>();
  const state = { notLiveFor: 0, established: 0, alive: true, minted: 0 };
  let exited = () => {};

  const settings = () => JSON.parse(readFileSync(path.join(home, "userdata", "settings.json"), "utf8"));

  function dispatched(command: Command): void {
    if (accepted.has(command.commandId)) return;
    const thread = threads.get(command.threadId);
    switch (command.type) {
      case "project.create":
        if (projects.has(command.projectId)) throw new Error(`Project '${command.projectId}' already exists and cannot be created twice.`);
        projects.add(command.projectId);
        break;
      case "project.delete":
        projects.delete(command.projectId);
        threads.delete(command.projectId);
        break;
      case "thread.create":
        if (thread !== undefined) throw new Error(`Thread '${command.threadId}' already exists.`);
        threads.set(command.threadId, { runs: [], turnItems: [] });
        break;
      case "run.interrupt":
        thread!.runs.find(({ id }) => id === command.runId)!.status = "interrupted";
        break;
      case "message.dispatch": {
        const { instanceId } = command.modelSelection;
        if (settings().providerInstances[instanceId] === undefined || state.notLiveFor > 0) {
          state.notLiveFor -= 1;
          throw new Error(`Provider instance "${instanceId}" is disabled for project`);
        }
        const run: Run = { id: `run-${thread!.runs.length + 1}`, userMessageId: command.messageId, status: "running" };
        thread!.runs.push(run);
        void Promise.resolve(conduct(command, thread!.runs.length)).then((ending) => {
          if (run.status !== "running") return;
          for (const text of ending.said ?? []) thread!.turnItems.push({ type: "assistant_message", runId: run.id, text });
          if (ending.failure) thread!.turnItems.push({ type: "error", runId: run.id, failure: ending.failure });
          run.status = ending.status;
        });
      }
    }
    accepted.add(command.commandId);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, serving) {
      const { pathname } = new URL(request.url);
      if (request.headers.get("authorization") !== `Bearer ${BEARER}`) return new Response(null, { status: 401 });
      if (pathname === "/ws") return serving.upgrade(request, { data: undefined }) ? undefined : new Response(null, { status: 400 });
      if (request.headers.get("x-t3-orchestration-protocol") !== "2") return new Response(null, { status: 400 });
      const thread = threads.get(decodeURIComponent(pathname.split("/").pop()!));
      return thread === undefined ? new Response(null, { status: 404 }) : Response.json({ projection: thread });
    },
    websocket: {
      message(socket, data) {
        const { id, payload } = JSON.parse(String(data));
        if (id === undefined) return;
        commands.push(payload);
        let exit: unknown;
        try {
          dispatched(payload);
          exit = { _tag: "Success", value: {} };
        } catch (error) {
          exit = { _tag: "Failure", cause: [{ error: { message: (error as Error).message } }] };
        }
        socket.send(JSON.stringify({ _tag: "Ping" }));
        socket.send(JSON.stringify({ _tag: "Exit", requestId: id, exit }));
      },
    },
  });

  const seat = (written: HarnessSettings): ServerSeat => ({
    origin: `http://127.0.0.1:${server.port}`,
    establish: async () => {
      await emptyDirectory(home);
      projects.clear();
      threads.clear();
      accepted.clear();
      await written.write();
      state.established += 1;
      state.alive = true;
    },
    answers: async () => state.alive,
    bearer: async () => {
      state.minted += 1;
      return BEARER;
    },
    onExit: (callback) => {
      exited = callback;
    },
    stop: async () => {
      state.alive = false;
    },
  });

  return {
    seat,
    state,
    commands,
    threads,
    projects,
    settings,
    of: (type: string) => commands.filter((command) => command.type === type),
    lose: () => {
      state.alive = false;
      exited();
    },
    stop: () => server.stop(true),
  };
}
