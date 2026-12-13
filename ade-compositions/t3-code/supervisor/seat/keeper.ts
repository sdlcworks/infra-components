import { SEAT_STAGE_TIMEOUT_MS, type SeatCommand, type SeatStage, type SeatWitness } from "../protocol.ts";
import { chooseWorkingBranch } from "./branch.ts";
import { markWorkspace, materialize, seatProjectRoot, type Materialized, type SeatMachine } from "./materialize.ts";
import { register, type SeatEditor } from "./register.ts";
import { readSeatState, writeSeatState, type SeatState } from "./state.ts";

export type SeatKeeperDependencies = {
  stateDir: string;
  environmentPublicKey: string;
  now(): number;
  witness(witness: SeatWitness): void;
  machine: Omit<SeatMachine, "remaining">;
  editor: Omit<SeatEditor, "remaining" | "report">;
  report(reason: string): void;
};

const SETTLED = new Set<SeatStage>(["seated", "refused"]);
const MAX_TITLE_LENGTH = 80;

function threadBranch(branches: Array<string | null>): string | null {
  const [first] = branches;
  return first !== undefined && first !== null && branches.every(branch => branch === first) ? first : null;
}

function seatTitle(command: SeatCommand): string {
  const title = [...new Set(command.roots.map(root => root.repository))].join(", ");
  return title.length > MAX_TITLE_LENGTH ? title.slice(0, MAX_TITLE_LENGTH - 1).trimEnd() + "…" : title;
}

export class SeatKeeper {
  readonly #deps: SeatKeeperDependencies;
  readonly #running = new Map<string, Promise<void>>();

  constructor(deps: SeatKeeperDependencies) {
    this.#deps = deps;
  }

  accept(command: SeatCommand): string | null {
    if (command.environmentPublicKey !== this.#deps.environmentPublicKey) return "seat-conduction-mismatch";
    if (!this.#running.has(command.seatId)) {
      const job = this.#run(command)
        .catch(() => this.#deps.report("seat-unavailable"))
        .finally(() => this.#running.delete(command.seatId));
      this.#running.set(command.seatId, job);
    }
    return null;
  }

  async settled(): Promise<void> {
    while (this.#running.size) await Promise.all(this.#running.values());
  }

  async #run(command: SeatCommand): Promise<void> {
    const { stateDir, environmentPublicKey, now, witness, machine, editor, report } = this.#deps;
    const prior = await readSeatState(stateDir, command.seatId);
    if (prior && prior.epoch > command.epoch) return;
    if (prior?.epoch === command.epoch && prior.conduction === environmentPublicKey && prior.witness && SETTLED.has(prior.witness.stage)) {
      witness(prior.witness);
      return;
    }
    const state: SeatState = {
      epoch: command.epoch, conduction: environmentPublicKey, witness: null, materialized: { ...prior?.materialized },
    };
    const started = now();
    const remaining = () => started + SEAT_STAGE_TIMEOUT_MS - now();
    const record = async (stage: SeatStage, outcome: Partial<Pick<SeatWitness, "coordinate" | "roots" | "refusal">> = {}) => {
      const next: SeatWitness = {
        seatId: command.seatId, epoch: command.epoch, stage, at: new Date(now()).toISOString(),
        coordinate: null, roots: [], refusal: null, ...outcome,
      };
      state.witness = next;
      await writeSeatState(stateDir, command.seatId, state);
      witness(next);
    };

    await record("conveying");
    await record("materializing");
    let placed: Materialized;
    try {
      const seatMachine = { ...machine, remaining };
      const branch = await chooseWorkingBranch(args => {
        if (remaining() <= 0) throw new Error("seat-deadline");
        return seatMachine.git(args, Math.min(30_000, remaining()));
      }, command);
      placed = await materialize(seatMachine, command, branch, state.materialized, async (path, revision) => {
        state.materialized = { ...state.materialized, [path]: revision };
        await writeSeatState(stateDir, command.seatId, state);
      });
    } catch {
      placed = { refusal: "source-unavailable" };
    }
    if ("refusal" in placed) {
      await record("refused", { refusal: placed.refusal });
      return;
    }
    await markWorkspace(machine, command, placed.branches).catch(() => report("seat-marker-unwritable"));

    let coordinate: string | null;
    try {
      const registered = await register(
        { ...editor, remaining, report }, command.seatId, seatProjectRoot(machine.home, command), seatTitle(command), threadBranch(placed.branches),
      );
      coordinate = "coordinate" in registered ? registered.coordinate : null;
    } catch {
      coordinate = null;
    }
    if (coordinate === null) {
      await record("refused", { refusal: "editor-unready" });
      return;
    }
    await record("seated", { coordinate, roots: placed.roots });
  }
}
