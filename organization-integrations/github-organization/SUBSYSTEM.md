---
name: github-organization
definition: >
  The organization-integration member realizing an organization's
  standing in the code-host world: the composition's proof that an
  organization's declared world extends beyond infrastructure to the
  worlds its members work in. Provisioning stewards a pre-existing
  external organization — the world does not afford creating one, so
  this member never claims to: it takes the configured organization
  coordinate, brings that organization's declared settings under
  engine management, and records the organization's external identity;
  what it manages is the declared shape of an organization that already
  exists, never the organization's existence. The member
  scope's desired-state resource is the external membership itself:
  declaring a member's scope extends the world's own invitation to the
  named
  external principal under one of the world's own membership grades;
  an invitation awaiting the principal's acceptance is observed state
  of that one resource, not a lifecycle act, so no acceptance is polled
  for and no callback exists; acceptance converges the same resource to
  membership, and a member leaving the effective member-scope set has the
  invitation withdrawn or the membership removed by ordinary
  reconciliation of the shrunk declared set. The member's scope further
  declares,
  per named repository, the principal's standing on that repository
  under one of the world's own repository grades — the finest unit of
  access the world orders — each such standing a desired-state resource
  of its own, taking effect without acceptance for an organization
  member and as observed awaiting-acceptance state for an outside
  principal, and leaving the declared set by the same ordinary
  reconciliation. Exactly two lifecycles are
  authored — the electing scope's provision and the member scope's provision — and no removal,
  retention or cleanup authoring exists, those being the convergence
  boundary's law, not this member's. Both lifecycles yield one declared
  output shape recording external identifiers together with the
  standing the world actually evidences: the organization's external
  identity and its settings-stewardship identity always, and, when a
  member is provisioned, the principal's external identity and
  membership
  identity with the provider-observed standing of each declared
  resource — whether the world sees the principal as invited or as
  member, and each per-repository standing's grade and acceptance;
  where the world has not yet yielded that evidence, the standing is
  named pending or unavailable in the same shape, never omitted and
  never presumed. Retained state carries exactly the identity and
  configuration continuity the member scope's provision needs — the
  organization's
  external identity and settings-stewardship identity — and nothing
  more. Credential material appears in no
  configuration, no output, no state and no refusal. The member carries
  one realization, bound by reference to this composition's github
  declaration and demanding by name exactly the three capabilities its
  lifecycles exercise — organization-settings for the electing scope's
  provision, organization-membership-invitations for the member scope's
  membership standing, repository-collaborator-administration for its
  per-repository standing —
  acting in the world only through the world-context that declaration
  constructs.
inputs:
  - name: organization-presence-intent
    boundary: environment/deployment
    description: >
      The judged configuration of one integration entry electing this
      member: the external organization coordinate to steward and the
      declared settings it is to hold, supplied by the enacting platform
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
      member, the external principal coordinate, the membership grade,
      and the per-repository standings to hold, drawn from the world's
      own grades, the member-scope configuration the enacting platform
      derives from declared roles and overrides. Flows inward because
      which scopes stand provisioned and under what inputs is declared
      meaning the platform derives; this member realizes exactly the
      delivered set and nothing it infers, each scope by its own
      provision lifecycle, and no de-provision is ever delivered: a scope
      absent from the delivered set is reconciled away.
  - name: github-world-relationship
    description: >
      The initialized, capability-validated relationship with the
      code-host world, constructed by this composition's github
      declaration. Flows inward because every act this member performs
      in the world goes through that context and through the three
      capabilities it demands by name — the member holds no world
      authority of its own.
outputs:
  - name: external-organization-standing
    boundary: environment/deployment
    description: >
      The recorded external identities and observed standing this
      member's reconciliation yields: the stewarded organization's
      external identity and settings-stewardship identity, and per
      provisioned member the external principal identity, the membership
      identity, whether the world observes the principal as invited or
      as member, and each per-repository standing with its grade and
      observed acceptance. Flows outward because the enacting platform records
      convergence standing faithfully and renders it on readback, and
      pending acceptance is world-originated fact the platform must
      show, never a failure of provision.
---
