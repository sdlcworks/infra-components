---
name: azure
definition: >
  This composition's sole declaration of the azure world: the one
  declared relationship between the platform and this
  development-organization provider world, standing independently of
  every entity realized in it. The label names the relationship and
  nothing else. It declares, once: its credential requirement — one
  required non-confidential organization name addressing the governed
  development organization, the world scoping authority by organization
  and never attesting it from material alone, and one required
  confidential durable token whose bearer holds publication authority
  there; its initialization — the judgment that supplied material
  conforms to the requirement, followed by construction of the typed
  world-context realizations act through, the world's own attestation of
  the material observed by the capability validation against the
  addressed organization; exactly one author-named capability —
  package-publish, the world's affordance of publishing packages into
  the governed organization's artifact feeds, validated by
  authenticating against the addressed organization and observing the
  world's answer; and its credential acquisition dialect — the
  redirect-consent method under a confidential client shape, with a
  scope map stating for the sole capability the world's delegated
  full-surface grant for its development-organization service, covering
  every write the validated ability performs; an authored
  authorization-address construction that contributes only the world's
  consent endpoint, addressed to organizational principals, and its
  dialect quirks over the platform-supplied flow facts and this
  declaration's own scope resolution; and an authored redemption that
  exchanges the returned one-time code for the world's short-lived
  grant and — the world yielding no durable material by consent alone —
  exercises, still within the one redemption act, the world's
  token-minting affordance under that grant to mint durable
  organization-scoped material in this declaration's own credential
  shape; because consent names a principal and never an organization,
  redemption observes the organizations the consenting principal
  belongs to and answers material, organization name and token
  together, only when exactly one exists, refusing by a named ambiguity
  otherwise; the minted material belongs to the consenting principal
  and is bounded-lived by the world's law, so it is renewed only by
  fresh consent and this declaration never declares material
  succession — and the same initialization judges acquired and
  hand-supplied material alike. The capability validation answers
  satisfied, refused with a named reason, or unable to answer, and a
  refusal never echoes credential material. No capability vocabulary
  exists here beyond this one name.
inputs:
  - name: world-credential-material
    boundary: environment/deployment
    description: >
      The admitted credential material of one organization's binding to
      this world — the organization name and the durable token, whether
      typed by hand or minted through this declaration's own dialect —
      supplied by the enacting platform boundary for exactly one
      initialization or adjudication act and retained no longer. Flows
      inward because material custody and the decision to disclose live
      with the platform, while judging soundness is solely this
      declaration's.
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
  - name: azure-world-relationship
    description: >
      The initialized, capability-validated relationship: the typed
      world-context this declaration constructs, and the by-name
      satisfaction of the demanded capability. Flows outward because
      realizations in this composition bind to this declaration by
      reference, demand package-publish by name, and act in the world
      only through the context it constructs — never through ambient
      authority of their own.
  - name: redeemed-credential-material
    boundary: environment/deployment
    description: >
      The durable organization-scoped material this declaration's
      redemption minted from the world, in this declaration's own
      credential shape, answered to the enacting platform boundary for
      custody at the declaring grain and judged later by this
      declaration's initialization like any material. Flows outward
      because custody is the platform's and acquisition is the sole act
      whose result is material.
---
