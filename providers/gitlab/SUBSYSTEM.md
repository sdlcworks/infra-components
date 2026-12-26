---
name: gitlab
definition: >
  This composition's sole declaration of the gitlab world: the one
  declared relationship between the platform and this code-host provider
  world, standing independently of every entity realized in it. The
  label names the relationship and nothing else. It declares, once: its
  credential requirement — exactly one of two confidential elements: a
  hand-supplied durable token whose bearer must be a world principal
  holding stewardship authority over the governed group, or an acquired
  renewal handle, the single-use material the world's authorization
  affordance yields, standing for the same authority through renewal
  rather than through any durability of its own; supplying both at once
  is refused by name, because one relationship holds one authority;
  together with one optional, non-confidential alternate world address
  for self-hosted worlds, normalized once so that judgment and later
  action address the same world; its initialization — the judgment that
  supplied material conforms and is sound: holding the durable token,
  rendered by authenticating against the addressed world and observing
  the identity and grants the world itself attests, never by inspecting
  the material's form alone; holding the renewal handle, rendered by
  first exchanging the handle with the world through the relationship's
  disclosed client material — refused by name when no client material is
  held — and then observing what the world attests for the obtained
  grant; in either standing followed by construction of the typed
  world-context realizations act through; and because the world's law
  makes every renewal handle single-use and answers a successor with
  each exchange, an initialization act over renewal-shaped material
  always declares material succession, handing the revised durable
  material back for uncomprehending re-custody at the same grain, and an
  act over the hand-supplied token never does; exactly two author-named
  capabilities, each validated independently against the initialized
  relationship — group-membership-administration, the world's affordance
  of attaching principals to a group under one of the world's own access
  grades, observing their standing, and detaching them, with attachment
  taking effect by the world's law immediately and without the
  principal's acceptance; and project-access-administration, the world's
  affordance of raising a principal's access on individual projects
  within the group, the world permitting only elevation above, never
  reduction below, what the group already confers; and its credential
  acquisition dialect — the redirect-consent method under a confidential
  client shape, with a scope map stating for each capability the grant
  it requires of the world: both capabilities name the world's unitary
  programmatic-surface grant, the world offering no finer write
  partition that covers membership and project-access administration; an
  authored authorization-address construction that contributes only the
  vendor-hosted world's consent endpoint and dialect quirks over the
  platform-supplied flow facts and this declaration's own scope
  resolution — the flow facts carry no world address, so the dialect
  addresses the vendor-hosted world alone and self-hosted worlds acquire
  material by hand; and an authored redemption that exchanges the
  returned one-time code with the world and answers material in this
  declaration's own credential shape — renewal-shaped, the world
  yielding no durable grant by consent — so the same initialization
  judges acquired and hand-supplied material alike. Each capability
  validation answers satisfied, refused with a named reason, or unable
  to answer, and a refusal never echoes credential material. No
  capability vocabulary exists here beyond these two names.
inputs:
  - name: world-credential-material
    boundary: environment/deployment
    description: >
      The admitted credential material of one organization's binding to
      this world — the durable token or the renewal handle, with the
      optional alternate world address, whether typed by hand or
      redeemed through this declaration's own dialect — supplied by the
      enacting platform boundary for exactly one initialization or
      adjudication act and retained no longer, together with the
      relationship's client material where the enclosing organization
      holds one for this label, disclosed beside the material because
      renewal speaks the world's exchange language and the platform
      never interprets why its inputs are needed. Flows inward because
      material custody and the decision to disclose live with the
      platform, while judging soundness is solely this declaration's.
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
  - name: gitlab-world-relationship
    description: >
      The initialized, capability-validated relationship: the typed
      world-context this declaration constructs, and the by-name
      satisfaction of demanded capabilities. Flows outward because
      realizations in this composition bind to this declaration by
      reference, demand group-membership-administration and
      project-access-administration by name, and act in the world only
      through the context it constructs — never through ambient
      authority of their own.
  - name: redeemed-credential-material
    boundary: environment/deployment
    description: >
      The material this declaration's redemption acquired from the
      world, renewal-shaped and in this declaration's own credential
      shape, answered to the enacting platform boundary for custody at
      the declaring grain and judged later by this declaration's
      initialization like any material. Flows outward because custody is
      the platform's and acquisition is the sole act whose result is
      material.
  - name: credential-material-succession
    boundary: environment/deployment
    description: >
      The revised durable material an initialization act over
      renewal-shaped material hands back, the world's renewal law having
      rotated the relationship's material within the act. Flows outward
      because the platform is the uncomprehending succession custodian:
      it re-custodies the revision at the declaring grain without
      reading it, and the next act is judged over the revision.
---
