---
name: machine-access-broker
definition: >
  The authenticated edge between a member's paired devices and that
  member's machine. Its edge session admits the person's navigations only
  under the conjunction of a platform-authenticated session and the
  machine's own pairing admission, while credentialed acts — each
  presenting a credential the machine issued only downstream of that same
  conjunction and verifies itself — ride their own credential alone; it
  forwards both as bytes to the machine's private serving port, and it
  holds no workbench semantics, no pairing material at rest, and no power
  authority. Its public origin joined with each run's registered name is
  the one durable attach coordinate a machine ever publishes: the
  coordinate names the run at this edge, so it survives every pause and
  resume while the private address behind it changes. It exists because a
  provided machine answers the anonymous world on no port, and because a
  credential-gated address is by declared law not a task-boundary public
  ingress — so admission brokering must live in a middle layer the
  platform operates, never in the control plane's intent surface and
  never on the machine.
inputs:
  - name: ade-session-traffic
    boundary: environment/operator
    description: >
      The member's paired-device interaction under an authenticated
      session. Flows inward because the member reaches their machine only
      here.
  - name: member-session-assertion
    boundary: environment/platform-intent-surface
    description: >
      The consent-issued, audience-bound, revocable platform credential
      and the principal the platform resolves it to, obtained by this
      node as a registered client of the platform's one authorization
      surface. Flows inward because the broker's admission judgment is
      the platform's authentication — the broker holds no verifier, no
      signing material, and no session concept of its own beyond an edge
      binding whose life is this credential's.
  - name: machine-address-registry
    boundary: environment/platform-intent-surface
    description: >
      Per-run name, current private serving address and holder principal,
      read from the platform's custody on this node's own ordinary
      authenticated read. Flows inward because the broker routes and
      admits; it never discovers, and what answers where is the
      environment's registered truth held by the platform, not this
      edge's memory.
outputs:
  - name: machine-admission
    description: >
      Doubly-admitted workbench traffic forwarded onto the machine's
      private port. Flows outward because the environment's own pairing
      remains the final admission; the broker's judgment is necessary,
      never sufficient.
---
