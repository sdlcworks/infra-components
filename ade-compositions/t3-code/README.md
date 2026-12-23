# T3 Code ADE composition

The flake's default app runs the resident supervisor. On dev0 the dev-machine
task program launches it as its one long-lived process; the supervisor runs
T3 Code (`t3 serve`) as its own child on the private port and speaks to the
platform only through the machine's pinned `sdlc` CLI under the run's machine
session.

## Launch grounding

The task program sets these variables before it starts `ade-supervisor`:

| Variable | Meaning |
|---|---|
| `SDLC_TASK_RUN_ID` | the run's identity; names the edge host |
| `ADE_EDGE_ORIGIN` | the edge's public origin, `https://host` with no path |
| `ADE_CLI_PATH` | the pinned `sdlc` CLI |
| `ADE_CLI_HOME` | the home holding the machine-session credential; also T3's home |
| `ADE_CLI_LOCK` | the lock file the machine's own CLI calls take with `flock`; a seat's calls do not, so a long-running command never holds up pairing |
| `ADE_TESTIMONY_FILE` | where the supervisor writes its engine standing and attach coordinate |
| `ADE_FACET_FILE` | the staged provided-cognition carriage (absent or empty when none) |
| `ADE_PORT` | T3's private port, default `6768` |
| `ADE_WORKSPACE_ROOT` | the directory whose git checkouts are registered as T3 projects (none registered when absent) |
| `SDLC_MACHINE_SERVING_SCHEME` | `http` or `https`, set together with HOST and PORT where the provision's surroundings cannot disclose the serving coordinate |
| `SDLC_MACHINE_SERVING_HOST` | the hostname or IP at which the platform edge reaches the resident |
| `SDLC_MACHINE_SERVING_PORT` | the port at that host |

The supervisor never writes the task output file. It writes only the testimony
file, atomically and mode 0600, and removes it on exit.

## Pin

To change the T3 Code release, run the pin resolver from this directory and
commit the resulting `t3-pin.json` with the composition.

```sh
node --experimental-strip-types scripts/resolve-t3-pin.ts --version X.Y.Z
node --experimental-strip-types scripts/resolve-t3-pin.ts --check
```

Run `sh scripts/check-composition.sh` to check that the default app resolves to
a program in the Nix store.

## Tests

```sh
cd supervisor && node --experimental-strip-types --test
```

Run them on a build host, not on a development machine.

## Managed runtime policy

Before serving T3 the supervisor writes `/etc/t3code/policy.json`: every thread
may run with full access, full access is the locked default, only the Claude, Codex and
OpenCode drivers run, T3 Connect and self-update are off. The pinned checker
validates the staged file before it is placed.

## Seat environment

T3 and the shells it starts carry, after the holder's `~/.local/bin` and the
host's own directories, the directories of the pinned `sdlc` CLI and of `git` on
`PATH`. `SDLC_CONFIG_CREDENTIAL_STORE` is `file`, so `sdlc` runs there under the
machine session. `SDLC_PREVIEW_URL_TEMPLATE` is the public address of a server on
this machine with a literal `{port}`, derived from the run's identity and the
edge's origin; it is absent on a machine registered over `https`, because the
edge serves no previews for it.

## Guide

At start the supervisor keeps one guide for the seat's agents in the holder's
home:

- `~/.claude/skills/sdlc/SKILL.md` says how to use the platform from the machine:
  sending work upstream, checking a request, and finding everything else. It is
  restored to the shipped text whenever it differs.
- A marked note in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` gives the
  boundaries, points to the skill file and, where the machine has one, gives its
  preview address. It is placed in OpenCode's own global `AGENTS.md` only where
  one exists, since OpenCode otherwise reads Claude's. It is replaced in place
  when its text changes; text outside its markers is never touched.

## Provided cognition and its account

The supervisor regenerates OpenCode's provided instance from the canonical
facet in the staged carriage and restarts T3 when the access token rotates. It
reads OpenCode's own assistant-message records to attest consumption, counts
only, never key material or prices.
