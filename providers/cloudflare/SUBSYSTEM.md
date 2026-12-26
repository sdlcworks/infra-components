---
name: cloudflare
definition: >
  This composition's sole declaration of the cloudflare world: the one
  declared relationship between the platform and this public-edge
  provider world — domain zones, edge compute, edge storage — standing
  independently of every entity realized in it. The label names the
  relationship and nothing else. It declares, once: its credential
  requirement — exactly one of two confidential elements: a
  hand-supplied durable token the world honours at its programmatic
  surface, or an acquired renewal handle, the material the world's
  authorization affordance yields, standing for the same authority
  through renewal rather than through durability of its own; supplying
  both at once is refused by name; together with one optional,
  non-confidential account identifier naming the world account that
  account-scoped affordances act within; its initialization — the
  judgment that supplied material conforms: holding the durable token,
  construction of the typed world-context realizations act through, the
  world's own attestation of the material observed by each capability
  validation; holding the renewal handle, the handle is first exchanged
  with the world through the relationship's disclosed client material —
  refused by name when no client material is held — so that the context
  carries a world-honoured grant, and material succession is declared
  exactly when the world answers a revised handle, the revision handed
  back for uncomprehending re-custody at the same grain, never
  fabricated and never suppressed; exactly four author-named
  capabilities, each validated independently against the world's own
  token-verification affordance — name-registration, the world's
  affordance of registering public names and routing them; workers, the
  world's affordance of stewarding edge-compute units and their routes;
  object-store, the world's affordance of creating and managing edge
  object storage, refused by name when no account identifier is held;
  and d1-database, the world's affordance of creating and managing its
  edge relational databases, likewise refused by name without an
  account identifier; and its credential acquisition dialect — the
  redirect-consent method under a confidential client shape, with a
  scope map stating for each capability the world's permission-named
  grant scopes covering every write it performs, the world publishing
  its scope vocabulary as an enumerable affordance mirroring its token
  permissions; an authored authorization-address construction that
  contributes only the world's consent endpoint and dialect quirks over
  the platform-supplied flow facts and this declaration's own scope
  resolution — among those quirks the world's renewal-standing scope,
  requested beyond the capability resolution because acquired standing
  lives only through renewal; and an authored redemption that exchanges
  the returned one-time code with the world and answers material in
  this declaration's own credential shape — renewal-shaped, the world
  yielding no durable grant by consent — so the same initialization
  judges acquired and hand-supplied material alike. Each capability
  validation answers satisfied, refused with a named reason, or unable
  to answer, and a refusal never echoes credential material. No
  capability vocabulary exists here beyond these four names.
inputs:
  - name: world-credential-material
    boundary: environment/deployment
    description: >
      The admitted credential material of one organization's binding to
      this world — the durable token or the renewal handle, with the
      optional account identifier, whether typed by hand or redeemed
      through this declaration's own dialect — supplied by the enacting
      platform boundary for exactly one initialization or adjudication
      act and retained no longer, together with the relationship's
      client material where the enclosing organization holds one for
      this label, disclosed beside the material because renewal speaks
      the world's exchange language and the platform never interprets
      why its inputs are needed. Flows inward because material custody
      and the decision to disclose live with the platform, while judging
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
  - name: cloudflare-world-relationship
    description: >
      The initialized, capability-validated relationship: the typed
      world-context this declaration constructs, and the by-name
      satisfaction of demanded capabilities. Flows outward because
      realizations in this composition bind to this declaration by
      reference, demand name-registration, workers, object-store and
      d1-database by name, and act in the world only through the context
      it constructs — never through ambient authority of their own.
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
      renewal-shaped material hands back when the world answers a
      successor handle. Flows outward because the platform is the
      uncomprehending succession custodian: it re-custodies the revision
      at the declaring grain without reading it, and the next act is
      judged over the revision.
---
