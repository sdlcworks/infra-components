---
name: machine-access-broker
definition: >
  The platform-operated edge standing before a member's machine, serving
  one public origin under two laws. At the machine-door host — the
  origin joined with the run's registered name — it is the authenticated
  edge: its edge session admits the person's navigations only under the
  conjunction of a platform-authenticated session and the machine's own
  pairing admission, while credentialed acts — each presenting a
  credential the machine issued only downstream of that same conjunction
  and verifies itself — ride their own credential alone. At a preview
  host — the environment's platform-settled preview name joined with a
  port, or with one of the environment's recorded app names, naming the
  served thing itself — it serves the environment's development servers
  to the public:
  any possessor of the coordinate is answered, under no authentication,
  no admission and no session, because previews are by declared rule
  public and the memorable name is deliberately no protection; this
  edge's judgment at a preview host is resolution against the platform's
  recorded claims — the host read as a port joined with a recorded
  environment name where its leftmost dash-terminated segment is all
  digits, else as a recorded app name joined with a recorded environment
  name, never by a grammar of this edge's own — to the live run's
  coordinate, never admission; a host no recorded claim matches is
  answered as absence. Both families it
  forwards as bytes to the environment's registered serving coordinate,
  approached exactly as registered; preview delivery addresses only the
  environment's preview serving and is never a route to the
  environment's door, its pairing or its sessions. It holds no workbench
  semantics, no pairing material at rest, no provision knowledge of its
  own, and no power authority. Its public origin joined with each run's
  registered name is the one durable attach coordinate a machine ever
  publishes, surviving every pause and resume while the registered
  coordinate behind it changes; its origin joined with the environment's
  preview name is the one durable public coordinate a machine's
  development servers ever earn, surviving every machine update while
  the run behind it changes — both names are registered platform truth,
  read here and never derived. It exists because a provided machine's
  own serving coordinate is never published — the world holds no name
  for a machine but this edge's coordinates, and whatever a provision's
  transport exposes, the environment grants entry to no one without its
  own pairing admission — and because a credential-gated address is by
  declared law not a task-boundary public ingress, so admission
  brokering must live in a middle layer the platform operates, never in
  the control plane's intent surface and never on the machine.
inputs:
  - name: ade-session-traffic
    boundary: environment/operator
    description: >
      The member's paired-device interaction under an authenticated
      session at the machine-door host. Flows inward because the member
      reaches their machine only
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
      Consumed for the machine-door host's admission alone: nothing is
      judged and no session exists at a preview host.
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
      The read also answers, per environment with a live registration,
      the platform-settled preview name and the app names recorded
      under it, resolved to that run's coordinate — the one ground
      against which preview hosts are resolved, so a claim, a rename's
      move and a release, of the environment's name or of an app's,
      each reach this edge at the next read.
  - name: preview-navigation
    boundary: environment/preview-audience
    description: >
      Any party's navigation to a preview host — port-addressed, or
      addressed by a recorded app name of the environment — the
      person, their collaborator, or a stranger who formed or obtained
      the memorable coordinate. Flows inward unauthenticated because the
      platform rules previews public: possession of the coordinate is
      the whole ask, and this edge answers it with resolution, never
      with a question.
outputs:
  - name: machine-admission
    description: >
      Doubly-admitted workbench traffic delivered to the environment's
      registered serving coordinate in its registered manner of
      approach. Flows outward because the environment's own pairing
      remains the final admission; the broker's judgment is necessary,
      never sufficient, and reaching the environment's door is never
      entering it.
  - name: preview-delivery
    description: >
      Preview-addressed traffic forwarded as bytes to the registered
      serving coordinate of the preview name's live run, marked with
      the asked port, or with the asked recorded app name whose
      resolution to a serving port is the environment's own, admitted
      by nothing but possession of the coordinate.
      Flows outward because development servers answer where the
      environment lives; it addresses only the environment's preview
      serving, never the environment's own door, so a public dial can
      reach what the person chose to serve and nothing that admits.
---
