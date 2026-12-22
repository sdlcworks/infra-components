---
name: ade-resident-supervisor
definition: >
  The canonical resident of a development machine's environment: launched
  as the machine task program's one long-lived process, it serves the
  composed agent development environment to admitted traffic on the
  machine's private port, and it is the environment's one voice toward
  the platform under the run's own machine session. It mints one-time
  pairing admissions only against demands disclosed for its own run,
  seals each to the demanding session's key, and conveys it as ciphertext
  — pairing material rests durably only here, and admission to the
  environment is granted only by exchanging such an admission at this
  node's own door for a session credential this node issues and verifies
  itself; no platform credential is verified or accepted here. It mints
  the run's one attach coordinate — the edge's public origin joined with
  its run's name — registers where it privately answers at every boot and
  resume, and publishes its readiness standing and that coordinate as
  task truth, naming the earliest missing fact whenever it does not yet
  stand ready, so an unconnectable machine is never silent. It seeds the
  orchestrator's provider instance from the delivered provided-cognition
  facet in the facet's one canonical shape and attests witnessed
  consumption back to the platform — the environment is the only witness
  of use. The agent orchestrator it serves is its interior; vendor
  identity ends here, so the platform gains and loses orchestrator kinds
  with zero platform change. No party outside the environment may mint
  its admissions, witness its consumption, or speak its standing.
inputs:
  - name: machine-admission
    description: >
      Doubly-admitted member traffic from the access broker, answered as
      the environment's own sessions under its pairing truth — the
      one-time admission's exchange at this node's door, and every
      session act thereafter under the session credential issued there.
  - name: pairing-demand-disclosure
    boundary: environment/platform-intent-surface
    description: >
      The pending pairing demands for exactly this run — each carrying
      the demanding session's sealing key and reference — read under the
      run's own machine session. Flows inward because the person's demand
      reaches the environment only through the one party both sides
      already trust.
  - name: provided-cognition-facet
    boundary: environment/platform-intent-surface
    description: >
      The confidential provided-cognition lease delivered into the
      environment by the task boundary — the canonical facet of provider
      identity, access material and expiry inside its delivery carriage.
      Flows inward to be consumed into the orchestrator's provider
      instance; never re-emitted, never surfaced to the member, and
      regenerated as configuration at this consuming end rather than
      transported in any derived shape.
  - name: resident-launch-grounding
    boundary: environment/task-environment
    description: >
      The grounding the task program's entry hands this process at
      launch: the run's identity, its machine-session credential custody
      and the edge's public origin. Flows inward because this node speaks
      as the machine only by what the machine's own establishment gave
      it, and mints the attach coordinate only from what it is handed
      plus what it is.
outputs:
  - name: environment-status-testimony
    boundary: environment/platform-intent-surface
    description: >
      The resident's standing published through the task boundary's
      output carriage as task truth: the readiness document's resident-
      engine constituent — met, or unmet with the named earliest missing
      fact — beside the layer-established constituents, and the run's one
      attach coordinate. Flows outward because only the resident
      witnesses these facts, and the console may judge connectability
      from judged task truth alone.
  - name: pairing-conveyance
    boundary: environment/platform-intent-surface
    description: >
      The environment-minted one-time admission, sealed to the demanding
      session's key and delivered as ciphertext under the run's machine
      session, retained at rest nowhere outside this environment. Flows
      outward because admission is minted where the machine lives and
      consumed where the member is.
  - name: resident-coordinate-registration
    boundary: environment/platform-intent-surface
    description: >
      The run's current private serving address and its public edge
      coordinate, registered under the run's machine session at every
      boot and resume. Flows outward because only the environment knows
      where it currently answers, and the edge reads addressing truth
      from the platform, never from discovery.
  - name: cognition-usage-attestation
    boundary: environment/platform-intent-surface
    description: >
      The witnessed provided-cognition consumption — counts and
      identities, never key material, never prices — attested under the
      run's machine session into the scope's usage ledger. Flows outward
      because the witness lives here and the record lives in the
      platform.
---
