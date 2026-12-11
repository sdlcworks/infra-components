---
name: machine-access-broker
definition: >
  The authenticated edge between a member's paired devices and that member's
  machine. It admits traffic only under the conjunction of a platform-
  authenticated session and the machine's own pairing admission — except the
  machine's own credential-establishment acts, each gated by a one-time or
  short-lived admission that exists only downstream of that same conjunction,
  which it forwards on their own credential alone so an admitted surface may
  establish its session without re-presenting the edge's — and forwards
  bytes to the machine's private ADE port, whose answering surface the
  console surface alone may host framed, under the same admission; it holds
  no ADE semantics, no pairing material at rest, and no power authority. It
  exists because a
  provided machine answers the anonymous world on no port, and because a
  credential-gated address is by declared law not a task-boundary public
  ingress — so admission brokering must live in the middle layer.
inputs:
  - name: ade-session-traffic
    boundary: environment/operator
    description: >
      The member's paired-device interaction under an authenticated session.
      Flows inward because the member reaches their machine only here.
  - name: member-session-assertion
    boundary: environment/platform-ingress
    description: >
      The consent-issued, audience-bound, revocable platform credential and
      the principal the platform resolves it to, obtained by this node as a
      registered client of the platform's one authorization surface
      (authorization-code + PKCE; refresh renewal). Flows inward because the
      broker's admission judgment is the platform's authentication — the
      broker holds no verifier, no signing material, and no session concept
      of its own beyond an edge binding whose life is this credential's.
  - name: machine-address-registration
    description: >
      Per-machine private addressing and admission facts from the custodian.
      Flows inward because the broker routes and admits; it never discovers.
outputs:
  - name: machine-admission
    description: >
      Doubly-admitted ADE traffic forwarded onto the machine's private port.
      Flows outward because the environment's own pairing remains the final
      admission; the broker's judgment is necessary, never sufficient.
---
