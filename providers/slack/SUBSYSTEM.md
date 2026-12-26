---
name: slack
definition: >
  This composition's sole declaration of the slack world: the one
  declared relationship between the platform and this messaging-workspace
  provider world, standing independently of every entity realized in it.
  The label names the relationship and nothing else. It declares, once:
  its credential requirement — one required confidential token embodying
  the acting presence the workspace has admitted, through which
  conversations are stewarded and members placed, and one optional
  confidential lifecycle token granting the world's account-provisioning
  surface, optional because the world gates that surface behind
  commercial standing not every workspace holds; its initialization —
  the judgment that supplied material conforms and is sound, rendered by
  authenticating each supplied element against the world and observing
  the authority the world itself attests, never by inspecting form
  alone, followed by construction of the typed world-context
  realizations act through; exactly three author-named capabilities,
  each validated independently — workspace-membership-provisioning, the
  world's affordance of bringing a member account into existence by its
  named identity and of deactivating and reactivating it, refused with a
  named reason when no lifecycle material was supplied or the world's
  standing does not afford the surface, so that the gap is adjudicated
  before any act depends on it; channel-placement, the world's
  affordance of creating and stewarding conversations and of placing
  existing members into them and removing them; and
  mention-group-stewardship, the world's affordance of declaring named
  addressable member groupings whose whole membership is asserted at
  once; and its credential acquisition dialect — the redirect-consent
  method under a confidential client shape, with a scope map stating for
  each capability the grant scopes it requires of the world: the two
  conversation capabilities each name the grants covering every write
  they perform, while workspace-membership-provisioning names no grant
  scope, because the world affords its account-provisioning surface only
  through the separately held lifecycle material no consent can yield —
  the dialect acquires the acting-presence element alone and the
  lifecycle element remains hand-supplied; an authored
  authorization-address construction that contributes only the world's
  consent endpoint and dialect quirks over the platform-supplied flow
  facts and this declaration's own scope resolution — among those quirks
  a deliberate abstention from proof-key participation, the world
  coupling proof-key clients to ephemeral rotating grants that
  contradict the declared durable element; and an authored redemption
  that exchanges the returned one-time code with the world and answers
  durable material in this declaration's own credential shape — the
  acting presence the consenting workspace admitted — so the same
  initialization judges acquired and hand-supplied material alike.
  Each validation answers satisfied, refused with a named reason,
  or unable to answer, and a refusal never echoes credential material.
inputs:
  - name: world-credential-material
    boundary: environment/deployment
    description: >
      The admitted credential material of one organization's binding to
      this world — the acting-presence token and, where held, the
      lifecycle token, whether typed by hand or redeemed through this
      declaration's own dialect — supplied by the enacting platform
      boundary for exactly one initialization or adjudication act and
      retained no longer. Flows inward because material custody and the
      decision to disclose live with the platform, while judging
      soundness is solely this declaration's.
  - name: credential-acquisition-instruction
    boundary: environment/deployment
    description: >
      The platform-known facts of one acquisition act: for address
      construction the client identity, redirect address, anti-forgery
      state, code challenge and requested capabilities with this
      declaration's resolved scopes; for redemption the returned
      one-time code, the proof-key verifier and the relationship's
      client material. Flows inward because flow custody and
      anti-forgery are the platform's, while speaking the world's
      authorization language is solely this declaration's.
outputs:
  - name: slack-world-relationship
    description: >
      The initialized, capability-validated relationship: the typed
      world-context this declaration constructs, and the by-name
      satisfaction of demanded capabilities. Flows outward because
      realizations in this composition bind to this declaration by
      reference, demand workspace-membership-provisioning,
      channel-placement and mention-group-stewardship by name, and act
      in the world only through the context it constructs — never
      through ambient authority of their own.
  - name: redeemed-credential-material
    boundary: environment/deployment
    description: >
      The durable material this declaration's redemption acquired from
      the world — the acting-presence element in this declaration's own
      credential shape, never the lifecycle element — answered to the
      enacting platform boundary for custody at the declaring grain and
      judged later by this declaration's initialization like any
      material. Flows outward because custody is the platform's and
      acquisition is the sole act whose result is material.
---
