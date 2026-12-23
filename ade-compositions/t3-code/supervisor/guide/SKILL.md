---
name: sdlc
description: How to use the SDLC platform from this machine. Use when the person wants to push, send work upstream, open or check a change request or pull request, share a running server, or see what the platform can do.
---

# Using the SDLC platform from this machine

You are on a development environment: its own copy of the project, made from a parent branch. The work goes back to
the parent as one **change request**. It carries the code you pushed and any changes to the project's setup.

You act through one command, `sdlc`. It is already signed in.

## Where you are

```sh
cat ~/.sdlc/state.json    # "project" and "branch"
```

Below, `P` is the project, `B` is this branch, and `PARENT` is the branch it was made from. To find the parent:

```sh
sdlc branch-definition-lineage read --in '{"project_name":"P","branch_name":"B"}'   # the parent's id
sdlc branch list --in '{"project_name":"P","include_deleted":false}'                # its name
```

## Send work upstream

Only pushed commits are sent.

1. Commit and push every repository you changed, on the branch already checked out. If git asks who you are, use the
   person's name and email from `sdlc user read --in '{}'`.

   ```sh
   git push origin HEAD
   ```

2. Take a snapshot. Keep the `identity` inside `record`.

   ```sh
   sdlc branch-definition-snapshot declare --in '{"project_name":"P","branch_name":"B"}'
   ```

3. Send it. `ID` is a new id from `cat /proc/sys/kernel/random/uuid`.

   ```sh
   sdlc change-request declare --in '{"project_name":"P","change_request_id":"ID","source_branch":"B","source_snapshot_identity":"IDENTITY","target_branch":"PARENT","title":"What changed, in one line","description":"Why, and how you checked it"}'
   ```

Tell the person it was sent, its title, and what it is waiting for.

**More work later?** Push, take a new snapshot, and send with the **same** `ID`. If the request was applied or
withdrawn, use a new one.

## Check a request

```sh
sdlc observability read --in '{"project_name":"P","branch_name":"B","body":{"kind":"change_requests"}}'
sdlc change-request read --in '{"project_name":"P","change_request_id":"ID"}'
```

| `lifecycle` | Meaning |
|---|---|
| `open` | Something needs a decision. Look at `conflicts`. |
| `awaiting-projection` | The pull request is not ready. Look at the `facts` under `projections`. |
| `ready` | Waiting for approval. |
| `approved` | Can be applied. |
| `enacted` | Applied to the parent. Done. |
| `refused` | It cannot be applied as it is. The reason is in the current judgment. |
| `withdrawn` | Taken back. |

- `projection-conflicted`: fetch the parent's code branch, merge it into yours, fix the conflicts, push, and send again.
- `projection-diverged`: the parent moved. Send again.
- Anything about protection or authority: tell the person. Do not work around it.

The platform opens and merges the pull request itself. Never open, edit, approve or merge one yourself.

## Approve or apply

Only when the person asks, and only if they may:

```sh
sdlc change-request approve --in '{"project_name":"P","change_request_id":"ID"}'
sdlc change-request enact --in '{"project_name":"P","change_request_id":"ID","enactment_id":"NEW-UUID"}'
```

To take a request back: `sdlc change-request withdraw`, with the same input as approve.

## Show a running server

The person cannot open `localhost` on this machine. Follow "Showing a running server" in your machine instructions. If
that section is missing, previews are not available here; say so.

## Everything else the platform can do

```sh
sdlc orient                              # what you are connected to
sdlc --help                              # every area
sdlc <area> <act> --help                 # one act and its input
sdlc platform guide --in '{}'            # how the platform works
```

Components, configuration, databases, integrations, builds and releases are all there. If you need something a provider
offers, look for it here first.

## When the platform says no

A refusal is an answer, not a fault. Tell the person what it says in plain words, and the next step. Never retry it
another way through a provider. If it says the session ended, the person wakes or updates the coding environment from
the console.
