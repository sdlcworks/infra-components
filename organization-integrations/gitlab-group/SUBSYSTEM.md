---
name: gitlab-group
definition: >
  The organization-integration member realizing an organization's
  standing in the gitlab code-host world. Provisioning stewards a
  pre-existing top-level group — the world affords creating groups, but
  the stewarded container is the customer's establishment, so this
  member takes the configured group coordinate, brings the group's
  declared shape under engine management, and records its external
  identity; it manages the declared shape of a group that already
  exists, never the group's existence. The member scope's desired-state
  resources are the memberships themselves: the member's attachment to
  the group under the lowest viable of the world's own access grades,
  taking effect by the world's law immediately and without the
  principal's acceptance, and, per declared project within the group, an
  elevation of that principal's access — the world permits raising,
  never lowering, what the group confers, so fine-grained access is
  realized as a low grade at the group and declared elevations per
  project, and no member-scope provision may pretend to subtract. The provisioned
  principal is named by the world's own immutable principal coordinate,
  never by a mutable display name. Exactly two lifecycles are authored —
  the electing scope's provision and the member scope's provision — and no removal, retention or cleanup
  authoring exists, those being the convergence boundary's law. Both
  lifecycles yield one declared output shape recording external
  identities only; retained state carries exactly what the member scope's provision needs
  — the group's external identity. Credential material appears in no
  configuration, no output, no state and no refusal. The member carries
  one realization, bound by reference to this composition's gitlab
  declaration and demanding by name exactly the two capabilities its
  lifecycles exercise — group-membership-administration for attachment,
  project-access-administration for elevations — acting in the world
  only through the world-context that declaration constructs.
inputs:
  - name: organization-presence-intent
    boundary: environment/deployment
    description: >
      The judged configuration of one integration entry electing this
      member: the external group coordinate to steward and the declared
      shape it is to hold, supplied by the enacting platform boundary
      from an admitted organization stack configuration. Flows inward
      because what shape the organization's world should have is the
      customer's declaration, judged elsewhere; this member only
      realizes it.
  - name: scope-provision-intent
    boundary: environment/deployment
    description: >
      The admitted scope-provision declarations of each integration entry
      electing this member, delivered per provisioned scope with its
      declared inputs — for this member the member scope: per current
      member, the external principal coordinate, the group grade, and the
      per-project elevations, drawn from the world's own grades, the
      member-scope configuration the enacting platform derives from
      declared roles and overrides. Flows inward because which scopes
      stand provisioned and under what inputs is declared meaning the
      platform derives; this member realizes exactly the delivered set
      and nothing it infers, each scope by its own provision lifecycle,
      and no de-provision is ever delivered: a scope absent from the
      delivered set is reconciled away.
  - name: gitlab-world-relationship
    description: >
      The initialized, capability-validated relationship with the
      code-host world, constructed by this composition's gitlab
      declaration. Flows inward because every act this member performs
      in the world goes through that context and through the two
      capabilities it demands by name — the member holds no world
      authority of its own.
outputs:
  - name: external-organization-standing
    boundary: environment/deployment
    description: >
      The recorded external identities and observed standing this
      member's reconciliation yields: the stewarded group's external
      identity, and per provisioned member the external principal
      identity, the group membership identity with its grade, and each
      project elevation with its grade. Flows outward because the
      enacting platform records convergence standing faithfully and
      renders it on readback; attachment in this world is immediate, so
      standing reports held grades, not pendency.
---
