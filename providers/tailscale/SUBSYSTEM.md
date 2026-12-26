---
name: tailscale
definition: >
  This composition's sole declaration of the tailscale world: the one
  declared relationship between the platform and this private-network
  provider world, standing independently of every entity realized in it.
  The label names the relationship and nothing else. It declares, once:
  its credential requirement — one confidential delegated-client
  credential, identifier and secret together, persisting independently
  of any person and exchanged by the world for short-lived acting
  authority whose grant must carry member governance, policy authorship
  and enrollment issuance over the tailnet; its initialization — the
  judgment that supplied material conforms and is sound, rendered by
  performing that exchange against the world and observing the authority
  the world itself attests, never by inspecting form alone, followed by
  construction of the typed world-context realizations act through; and
  exactly four author-named capabilities, each validated independently
  — member-standing-governance, the world's affordance of governing the
  standing of identities that arrive in the tailnet by their own
  sign-in: admitting the awaited, suspending, restoring, dismissing, and
  grading their tailnet role, never of creating the identity itself,
  which lives with the identity provider; access-policy-authorship, the
  world's affordance of holding the tailnet's entire access law as one
  declared document asserted whole, validated before assertion, and
  guarded against concurrent assertion; device-enrollment-issuance,
  the world's affordance of minting bounded, one-use enrollment grants
  by which machines take their place in the tailnet — a member's machine
  only through the member's own completing act, the platform's own
  machines without one — each grant able to carry attribution markings
  the enrolled machine will bear, the credential's own marking endowment
  being world-attested, and of governing enrolled devices: admitting,
  expiring and removing them; and enrollment-attribution-witnessing, the
  world's affordance of testifying, after the fact, which registration
  acts occurred and when, under what event lineage, whether a machine's
  markings were altered since, and — only where the world verifiably
  affords it — which issuance act a registration consumed or an
  exclusive per-grant marking the world itself placed at registration.
  The first three validations answer satisfied, refused with a named
  reason, or unable to answer; the fourth additionally admits
  unavailable-on-this-world as a non-refusing answer that fixes the
  attribution regime rather than refusing the binding — what a world
  does not verifiably afford is an explicit unavailability fact, never
  an assumed implementability. A refusal never echoes credential
  material.
inputs:
  - name: world-credential-material
    boundary: environment/deployment
    description: >
      The admitted credential material of one organization's binding to
      this world — the delegated-client identifier and secret — supplied
      by the enacting platform boundary for exactly one initialization
      or adjudication act and retained no longer. Flows inward because
      material custody and the decision to disclose live with the
      platform, while judging soundness is solely this declaration's.
outputs:
  - name: tailscale-world-relationship
    description: >
      The initialized, capability-validated relationship: the typed
      world-context this declaration constructs, and the by-name
      satisfaction of demanded capabilities. Flows outward because
      realizations in this composition bind to this declaration by
      reference, demand member-standing-governance,
      access-policy-authorship, device-enrollment-issuance and
      enrollment-attribution-witnessing by name,
      and act in the world only through the context it constructs —
      never through ambient authority of their own.
  - name: tailscale-world-relationship
    boundary: environment/deployment
    description: >
      The same initialized, capability-validated relationship, consumed
      at the platform boundary for exactly one admitted act at a time:
      the adjudication of a binding, or the minting of one bounded,
      one-use device-enrollment grant demanded by an owning member's
      authenticated solicitation. Flows outward because the one-use
      secret may exist only in flight inside that solicitation, which no
      authored lifecycle hosts; the platform acts through this
      relationship and never through ambient authority or retained
      material.
---
