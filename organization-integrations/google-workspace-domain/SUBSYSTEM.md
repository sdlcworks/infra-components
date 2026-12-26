---
name: google-workspace-domain
definition: >
  The organization-integration member realizing an organization's
  standing in the google-workspace productivity-domain world.
  Provisioning stewards a pre-existing verified domain: it takes the
  configured domain coordinate and the base policy container beneath
  which stewarded accounts live, declares the named access groupings the
  organization owns there, and records the domain's and each grouping's
  external identity; the domain's existence and verification are the
  customer's establishment, never this member's claim. The
  member scope's desired-state resource is the member's working existence
  itself — this is the one world in this family where the platform holds
  whole custody of the account: the member scope's provision brings the
  account into
  existence under the member's primary address within the domain's
  verified names, places it in its policy container so the container's
  law governs it, asserts its access-grouping memberships, grants its
  declared entitlements, and expresses a ceased member-scope provision as suspension
  — reversible, data-preserving — leaving destruction and handoff to the
  convergence boundary's recorded disposition. Because existence is
  billed in this world, bringing an account into existence is reported
  as the commercial fact it is. The account, once created, is recorded
  under the world's own immutable principal coordinate, never only its
  mutable address. Exactly two lifecycles are authored — the electing
  scope's provision and the member scope's provision — and no removal, retention or cleanup authoring
  exists, those being the convergence boundary's law. Both lifecycles
  yield one declared output shape recording external identities only;
  retained state carries exactly what the member scope's provision needs — the domain
  coordinate, the base policy container, and the owned groupings'
  external identities. Credential material appears in no configuration,
  no output, no state and no refusal. The member carries one
  realization, bound by reference to this composition's google-workspace
  declaration and demanding by name exactly the three capabilities its
  lifecycles exercise — account-custody for existence and placement,
  access-group-stewardship for groupings, entitlement-assignment for
  entitlements — acting in the world only through the world-context that
  declaration constructs.
inputs:
  - name: organization-presence-intent
    boundary: environment/deployment
    description: >
      The judged configuration of one integration entry electing this
      member: the verified domain to steward, the base policy container,
      and the named access groupings the organization declares there,
      supplied by the enacting platform boundary from an admitted
      organization stack configuration. Flows inward because what shape
      the organization's world should have is the customer's
      declaration, judged elsewhere; this member only realizes it.
  - name: scope-provision-intent
    boundary: environment/deployment
    description: >
      The admitted scope-provision declarations of each integration entry
      electing this member, delivered per provisioned scope with its
      declared inputs — for this member the member scope: per current
      member, the primary address and name, the policy container
      placement, the access-grouping memberships, the entitlements to
      hold, and whether the account stands suspended, the member-scope
      configuration the enacting platform derives from declared roles and
      overrides. Flows inward because which scopes stand provisioned and
      under what inputs is declared meaning the platform derives; this
      member realizes exactly the delivered set and nothing it infers,
      each scope by its own provision lifecycle, and no de-provision is
      ever delivered: a scope absent from the delivered set is reconciled
      away.
  - name: google-workspace-world-relationship
    description: >
      The initialized, capability-validated relationship with the
      productivity-domain world, constructed by this composition's
      google-workspace declaration. Flows inward because every act this
      member performs in the world goes through that context and through
      the three capabilities it demands by name — the member holds no
      world authority of its own.
outputs:
  - name: external-organization-standing
    boundary: environment/deployment
    description: >
      The recorded external identities and observed standing this
      member's reconciliation yields: the stewarded domain's and owned
      groupings' external identities, and per provisioned member the
      account's external principal identity, its working standing —
      active or suspended — its policy container, the grouping
      memberships and entitlements actually held, and the commercial
      fact of each account brought into existence. Flows outward because
      the enacting platform records convergence standing faithfully and
      renders it on readback.
---
