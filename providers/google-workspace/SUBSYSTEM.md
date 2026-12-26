---
name: google-workspace
definition: >
  This composition's sole declaration of the google-workspace world: the
  one declared relationship between the platform and this productivity-
  domain provider world, standing independently of every entity realized
  in it. The label names the relationship and nothing else. It declares,
  once: its credential requirement — one confidential delegated-signer
  material by which the platform mints its own proof of authority,
  together with one non-confidential named administrative identity
  within the customer's domain on whose behalf that authority acts, the
  pairing existing because this world grants consent-free administration
  only to a signer the domain's own steward has registered against an
  exact declared scope of action; its initialization — the judgment that
  supplied material conforms and is sound, rendered by minting such
  proof and acting as the named identity against the world, observing
  the authority the world itself attests, never by inspecting form
  alone, followed by construction of the typed world-context
  realizations act through; and exactly three author-named capabilities,
  each validated independently — account-custody, the world's affordance
  of bringing member accounts into existence within the domain's
  verified names, placing each within the domain's tree of policy
  containers, and suspending, restoring and renaming them, custody being
  whole because in this world the account is the person's working
  existence; access-group-stewardship, the world's affordance of
  declaring named access groupings and asserting their memberships; and
  entitlement-assignment, the world's affordance of granting and
  withdrawing the commercial entitlements that make an account's
  services real, named separately because domains may let entitlement
  follow existence of its own accord. Each validation answers satisfied,
  refused with a named reason, or unable to answer, and a refusal never
  echoes credential material.
inputs:
  - name: world-credential-material
    boundary: environment/deployment
    description: >
      The admitted credential material of one organization's binding to
      this world — the delegated-signer material and the named
      administrative identity — supplied by the enacting platform
      boundary for exactly one initialization or adjudication act and
      retained no longer. Flows inward because material custody and the
      decision to disclose live with the platform, while judging
      soundness is solely this declaration's.
outputs:
  - name: google-workspace-world-relationship
    description: >
      The initialized, capability-validated relationship: the typed
      world-context this declaration constructs, and the by-name
      satisfaction of demanded capabilities. Flows outward because
      realizations in this composition bind to this declaration by
      reference, demand account-custody, access-group-stewardship and
      entitlement-assignment by name, and act in the world only through
      the context it constructs — never through ambient authority of
      their own.
---
