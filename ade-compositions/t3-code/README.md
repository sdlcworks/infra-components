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
| `ADE_TESTIMONY_FILE` | where the supervisor writes the standing of its cognition lease; absent until a facet was delivered |
| `ADE_FACET_FILE` | the staged provided-cognition carriage (absent or empty when none) |
| `ADE_PORT` | T3's private port, default `6768`; it must not be `6770`, the named-preview port |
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

## Stand-up

The supervisor prepares only what serving needs, in this order: the guide, the
T3 install with its version check, the managed policy, T3 itself. While T3 is
starting its health is asked every half second. Once it is healthy the
supervisor registers, answers pending pairings, adds the workspace's checkouts
as projects, and only then lets the browser host's packages and
`t3 browser setup` converge in the background. That aide runs once per start; a
failure is reported as `browser-host-unprepared` and the machine keeps serving.
A refused registration is retried after 3 seconds, doubling to 30.

The registration says that T3 answers now, so the supervisor withdraws it, by
the position the platform gave it, when it stops itself, when T3 exits and
before it restarts T3 for new provider settings. A changed address replaces the
registration without a withdrawal, and one failed health check of a living T3
withdraws nothing. A stopping supervisor tries twice, 5 seconds each, beside
stopping T3, and exits whether or not the platform answered; a withdrawal
without an answer is reported as `withdrawal-unanswered:<reason>`.

The supervisor writes what each part took to its standard error, in whole
milliseconds:

| Line | Meaning |
|---|---|
| `timing:guide=`, `timing:install=`, `timing:policy=`, `timing:browser=` | how long that part took, whether or not it succeeded |
| `timing:registered=` | from the process's start to an accepted registration |

`scripts/measure-stand-up.ts` measures the whole on a disposable host.

## Managed runtime policy

Before serving T3 the supervisor writes `/etc/t3code/policy.json`: every thread
may run with full access, full access is the locked default, only the Claude, Codex and
OpenCode drivers run, T3 Connect and self-update are off. The pinned checker
validates the staged file before it is placed.

## Seat environment

T3 and the shells it starts carry, after the holder's `~/.local/bin` and the
host's own directories, the directories of the pinned `sdlc` CLI and of `git` on
`PATH`. `SDLC_CONFIG_CREDENTIAL_STORE` is `file`, so `sdlc` runs there under the
machine session.

## Guide

At start the supervisor keeps one guide for the seat's agents in the holder's
home:

- `~/.claude/skills/sdlc/SKILL.md` says how to use the platform from the machine:
  sending work upstream, checking a request, and finding everything else. It is
  restored to the shipped text whenever it differs.
- A marked note in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` gives the
  boundaries, points to the skill file and says how to ask the platform for the
  preview address. It is placed in OpenCode's own global `AGENTS.md` only where
  one exists, since OpenCode otherwise reads Claude's. It is replaced in place
  when its text changes; text outside its markers is never touched.

## Named previews

A development server started with `SDLC_PREVIEW_APP=<app name>` in its
environment answers that app's public address, on whatever port it listens:

```sh
SDLC_PREVIEW_APP=web npm run dev
```

The platform edge delivers a named address to the supervisor on port `6770` and
names the app in the `x-sdlc-preview-app` header. The supervisor finds the
process that carries the name in `/proc`, removes the header and passes the
request on. The server must listen on all interfaces. Give a name to one server
only: a name found on two ports answers 404, as does a name no server carries.
Nothing about a name's server is recorded, so a restarted server is found on its
new port and a stopped one is gone. The supervisor does not open port `6770`
when its serving scheme is `https`.

## Provided cognition and its account

The supervisor regenerates OpenCode's provided instance from the canonical
facet in the staged carriage. The access token never enters T3's environment:
T3 is started with a stand-in key and a loopback address, and the supervisor
answers that address as a relay to the provider, putting the token it holds at
that moment on each call that presents the stand-in. A call with any other key
passes through as it is. T3 restarts only when what it was started with changes,
which a new token does not do.

The supervisor renews the lease with `sdlc devenvironment cognition-lease-renew`
an hour before its horizon, or within the last sixth of a shorter lease, and
whenever the provider answers 401 to the held token. On a 401 the relay waits up
to 20 seconds for the renewal and repeats the call under the new token. Where no
new token came it answers in the provider's error shape: 503 with "is being
renewed" while the renewal is unanswered, which OpenCode retries by itself, or
401 with the named cause once the renewal was refused. Every other provider
answer passes through unchanged. After a start or a wake the supervisor waits a
minute for a delivered facet before it asks for a renewal.

The testimony file states the lease and nothing else, once a facet was
delivered, as `cognition`. Whether T3 answers is said by the registration alone.

| Value | Meaning |
|---|---|
| `{"standing":"met","until":"<instant>"}` | model access stands until that horizon |
| `{"standing":"renewing"}` | the lease lapsed and its renewal is not answered yet |
| `{"standing":"lapsed","reason":"<cause>"}` | the lease lapsed and the renewal was refused, by the platform's name for the refusal, or `platform-unavailable` |

The supervisor reads OpenCode's own assistant-message records to attest
consumption, counts only, never key material or prices.
