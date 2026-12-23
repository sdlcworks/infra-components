---
name: machine-access-broker
definition: >
  The authenticated edge between a member's paired devices and that
  member's machine. Its edge session admits the person's navigations only
  under the conjunction of a platform-authenticated session and the
  machine's own pairing admission, while credentialed acts — each
  presenting a credential the machine issued only downstream of that same
  conjunction and verifies itself — ride their own credential alone; it
  forwards both as bytes to the environment's registered serving
  coordinate, approached exactly as registered, and it holds no workbench
  semantics, no pairing material at rest, no provision knowledge of its
  own, and no power authority. It also serves, under names of its own
  publication, the machine's dev-server previews, admitted by the same
  holder judgment; the member's console may assert that standing
  directly at this node's own origin — a presentation this node answers
  itself and forwards nowhere — and where the assertion fails, this
  node's own sign-in remains the person's route. Its public origin joined with each run's
  registered name is the one durable attach coordinate a machine ever
  publishes: the coordinate names the run at this edge, so it survives
  every pause and resume while the registered coordinate behind it
  changes. It exists because a provided machine's own serving coordinate
  is never published — the world holds no name for a machine but this
  edge's coordinate, and whatever a provision's transport exposes, the
  environment grants entry to no one without its own pairing admission —
  and because a credential-gated address is by declared law not a
  task-boundary public ingress, so admission brokering must live in a
  middle layer the platform operates, never in the control plane's
  intent surface and never on the machine.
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
  - name: seated-preview-admission
    boundary: environment/operator
    description: >
      The member's standing asserted directly at this node's own origin
      by the member's console: the person's platform credential
      presented so the member's own dev-server previews admit them
      without a sign-in detour. Flows inward because the admission
      judgment is still the platform's authentication — this node
      answers the assertion itself, forwards nothing of it toward the
      machine, and where it fails this node's own sign-in remains the
      person's route.
  - name: machine-address-registry
    boundary: environment/platform-intent-surface
    description: >
      Per-run name, holder principal, and the registered serving
      coordinate as a complete manner of approach — where the
      environment answers this edge, under what confidentiality, and any
      entry-manner proof its door requires of its dialer — read from the
      platform's custody on this node's own ordinary authenticated read.
      Flows inward because the broker routes and admits; it never
      discovers and never interprets: what answers where, and how it
      must be approached, is the environment's registered truth held by
      the platform, dialled verbatim, not this edge's memory or
      inference.
outputs:
  - name: machine-admission
    description: >
      Doubly-admitted workbench and dev-server preview traffic delivered
      to the environment's
      registered serving coordinate in its registered manner of
      approach. Flows outward because the environment's own pairing
      remains the final admission; the broker's judgment is necessary,
      never sufficient, and reaching the environment's door is never
      entering it.
---
