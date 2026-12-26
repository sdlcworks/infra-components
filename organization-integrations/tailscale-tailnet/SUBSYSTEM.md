---
name: tailscale-tailnet
definition: >
  The organization-integration member realizing an organization's
  standing in the tailscale private-network world. Provisioning stewards
  a pre-existing tailnet: it asserts that the tailnet's access law is
  externally authored, and within the platform it is that law's sole
  author — one declared policy document rendered whole from the
  organization's declared policy body together with the complete
  effective member-scope configuration set: groups derived from every
  current member-scope configuration, the marker under which
  platform-enrolled machines stand,
  and the grants among them — validated before assertion, asserted
  whole, and guarded against concurrent assertion, a guard the single
  writer leaves meaning external authorship only; it records the
  tailnet's external identity and never claims to create the tailnet or
  the identities within it. The
  member scope's desired-state resource is the member's standing and
  reach: identities arrive in this world only by the member's own
  sign-in through the organization's identity provider, so a member's
  scope declaration never creates an identity — it declares, for the
  member named by their
  sign-in identity, the admission of the awaited identity when it
  arrives, the tailnet role to grade it, the policy groups through which
  its reach flows, and the member's device entitlements: each live held
  identity the member holds entitled to at most one managed machine,
  held at zero while the member's own standing is pending. The member's
  scope declares the entitlement only; enrollment grants are never
  minted by the authored lifecycles — they are minted at the enacting
  platform's boundary upon the owning member's authenticated
  solicitation, one-use and bounded, the secret existing only in flight
  within that solicitation, and a machine takes its place only through
  the member's own completing act. The policy groups a member's scope
  declares are intent for the sole policy author to render; the member
  scope's provision never asserts the policy document
  itself, so member arrival and departure reach the law only through
  the whole document's re-rendering. An identity the world has not
  yet observed, and a machine not yet enrolled, are recorded as
  observed standing of the declared member-scope provision — awaited, never failed.
  This member observes the grants, the marked machines standing in the
  tailnet, and the world's registration testimony; a marking selects
  candidates and never attributes. Attribution of an enrolled machine
  to the one grant that admitted it is claimed only on a witness: the
  world's direct testimony binding the registration to that issuance
  act, an exclusive per-grant marking the world itself placed at
  registration, or the owning member's authenticated confirmation
  proving possession of the specific machine and naming the outstanding
  grant — a machine created within a grant's validity bearing the right
  marking is never proof by itself, because the platform's own grant
  serialization establishes no exclusivity against externally minted
  keys or externally applied markings. A proven attribution is captured
  against the grant and the machine's stable external identity, and
  every later act resolves by that capture, never by re-reading
  markings. Without a captured witness, standing is reported pending,
  unwitnessed or ambiguous by name, and no candidate machine is removed
  or expired. Destruction is gated on capture: ceased entitlement
  removes exactly the captured machine and nothing else; member
  suspension expires only a previously attributed machine; this member
  is the sole remover and never touches unmarked machines or machines
  shared in from foreign networks.
  Suspension rather than destruction expresses a ceased member-scope provision where
  reversal must stay possible; the convergence boundary, not this
  member, decides disposition. Exactly two lifecycles are authored —
  the electing scope's provision and the member scope's provision — and no removal, retention or cleanup
  authoring exists, those being the convergence boundary's law. Both
  lifecycles yield one declared output shape recording external
  identities only; retained state carries exactly what the member scope's provision needs
  — the tailnet's external identity and the declared policy document's
  authorship guard. Credential material appears in no configuration, no
  output, no state and no refusal. The member carries one realization,
  bound by reference to this composition's tailscale declaration and
  demanding by name the four capabilities it exercises —
  member-standing-governance for standing,
  access-policy-authorship for the law, device-enrollment-issuance for
  machines, and enrollment-attribution-witnessing for the registration
  witness, whose explicitly validated unavailability on a world names
  the owner-confirmed attribution regime rather than refusing the
  binding — acting in the world only through the world-context that
  declaration constructs.
inputs:
  - name: organization-presence-intent
    counterpart: environment
    description: >
      The judged configuration of one integration entry electing this
      member: the external tailnet coordinate to steward, the assertion
      of external policy authorship, and the marker namespace for
      platform-enrolled machines, supplied by the enacting platform
      boundary from an admitted organization stack configuration. Flows
      inward because what shape the organization's world should have is
      the customer's declaration, judged elsewhere; this member only
      realizes it.
  - name: scope-provision-intent
    boundary: environment/deployment
    description: >
      The admitted scope-provision declarations of each integration entry
      electing this member, delivered per provisioned scope with its
      declared inputs — for this member the member scope: per current
      member, the sign-in identity, the tailnet role, the policy groups
      to flow through, and the member's device entitlements — the live
      held identities of that member, each entitled to at most one
      managed machine, with bounds — the member-scope configuration the
      enacting platform derives from declared roles, overrides and the
      identity owner's population fact. The electing scope's provision
      receives the complete member-scope configuration set — the whole
      image of this relation — because the tailnet's one access law is
      rendered whole from organization and member intent by one writer;
      each member scope's provision receives its own slice, and no
      slice's realization rewrites what only the whole set determines.
      Flows inward because which scopes stand provisioned and under what
      inputs is declared meaning the platform derives; this member
      realizes exactly the delivered set and nothing it infers, and no
      de-provision is ever delivered: a scope absent from the delivered
      set is reconciled away.
  - name: tailscale-world-relationship
    description: >
      The initialized, capability-validated relationship with the
      private-network world, constructed by this composition's tailscale
      declaration. Flows inward because every act this member performs
      in the world goes through that context and through the four
      capabilities it demands by name — the member holds no world
      authority of its own.
  - name: enrollment-lineage-testimony
    counterpart: environment
    description: >
      The world's own account of registration and marking history —
      which machines were created when, under what event lineage,
      whether their markings were altered since, and, only where the
      world verifiably affords it, which issuance act a registration
      consumed — consumed read-only during reconciliation. Flows inward
      because binding an enrolled machine to the one grant that admitted
      it is testimony only the world or the owning member can give; the
      platform judges and records, it never infers the binding from
      mutable markings or from timing alone, and a world that cannot
      give this testimony is an explicit unavailability fact fixing the
      owner-confirmed regime, never an assumed affordance.
outputs:
  - name: external-organization-standing
    counterpart: environment
    description: >
      The recorded external identities and observed standing this
      member's reconciliation yields: the stewarded tailnet's external
      identity, the asserted policy document's standing, and per
      provisioned member the external identity where arrived, its
      admission and role standing — awaited, admitted, suspended — and
      per entitled held identity the enrollment-grant standing — none,
      outstanding, lapsed, consumed — with the attributed machine's
      external identity where, and only where, a verified witness
      proves the attribution, together with the kind of witness that
      proved it, or the named fact that attribution is pending a
      witness, ambiguous, unwitnessed, or a stale enrollment. Flows
      outward because the enacting platform records convergence
      standing faithfully and renders it on readback; an identity or
      machine the world has not yet observed, an observation the world
      cannot disambiguate, and a lineage the world can no longer
      testify to are world-originated facts the platform must show,
      never failures and never guesses.
---
