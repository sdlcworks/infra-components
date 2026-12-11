---
name: machine-access-broker
definition: >
  The authenticated edge between a member's paired devices and that member's
  machine. Its edge session admits the person's navigations only under the
  conjunction of a platform-authenticated session and the machine's own
  pairing admission, while credentialed acts — each presenting a credential
  the machine issued only downstream of that same conjunction and verifies
  itself — ride their own credential alone; it forwards both as bytes to the
  machine's private ADE port, and it holds no ADE semantics, no
  pairing material at rest, and no power authority. It exists because a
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
