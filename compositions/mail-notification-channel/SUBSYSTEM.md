---
name: mail-notification-channel
definition: >
  The notification channel composition for the mail medium: a standing
  listener on the platform's delivery intent — the cursor-bearing tail
  that is the doctrine's own standing-read posture — composing what it
  hears into legible mail and relaying it outward to its designated
  recipients' mailboxes. It exists because the system's telling ends at
  that tail: the system alone judges what an identity is to be told —
  admission by the recipient's configured attention, the visibility
  judgment at egress, told never exceeding see — and a recipient who
  does not stand at a reading surface is told nothing unless some
  carriage relays the tail into a medium the recipient inhabits. This
  node is that carriage for mail, and it is an implementation executing
  delivery: carriage and rendition only — composing, weighting,
  windowing, relaying — never vetoing, re-admitting or second-guessing
  what the system judged deliverable. Without it, mail-borne telling
  would not exist, or every consumer would re-invent carriage with its
  own judgment creep inside it.

  It upholds at-most-once per recipient per occurrence: a heard
  occurrence enters at most one mail to a recipient, and this dominates
  delivery completeness — where a relayed mail's fate is unknown, the
  channel resumes past it rather than risk telling twice, and what that
  mail deferred is the accepted cost. Its resumption position is the
  tail's own resumption meaning, kept per heard identity and entrusted
  to durable custody at the place the channel serves, so hearing
  resumes where it left; it is no enactment's bookkeeping, and this
  node does not know what enacts it — whatever does changes only how
  promptly renditions happen, never what a rendition is.

  Rendition is this node's own presentation judgment over an unbounded
  heard stream, decided on presentation grounds alone. Occurrences
  whose kind speaks observation — reading and listing, wherever that
  verb appears in the kind's name — are quiet: account, not news; they
  fold into one summarizing line counted by kind. The rest are featured
  as the rendition's timeline, spoken in the recipient's vocabulary. A
  stretch of hearing whose occurrences are all quiet warrants no mail:
  its fold counts carry forward as pending presentation weight into the
  next rendition that features news, while the resumption position
  advances regardless — deferral is presentation, never a ledger, and
  nothing heard is dropped, only weighted. No part of this judgment is
  an artifact of any firing schedule or hosting rhythm.

  One judgment-shaped residue remains, grounded as: carriage's own
  mechanics are not occurrences for the recipient. The channel's own
  hearing, custody and relay acts, recorded by the system like any
  acts, are not presented — a mail must not report its own carriage.
  The exclusion sits rendition-side only because the system's attention
  grammar cannot yet express the recipient's admission as the scope's
  activity except the channel's own carriage; the day it can, the
  exclusion moves into the recipient's configured attention and this
  node loses its last judgment-shaped residue.
inputs:
  - name: notification-delivery
    boundary: environment/platform-intent-surface
    description: >
      The standing delivered stream for each identity the channel
      carries for: every occurrence the system judged deliverable to
      that identity — admitted by its attached attention, passed by the
      visibility judgment — carrying the opaque resumption cursor from
      which hearing resumes. Flows inward because telling is the
      system's meaning and this tail is its entire egress; the channel
      hears exactly what the tail serves the heard identity, under that
      identity's own standing, and never widens, narrows or re-judges
      it. A quiet tail is truthful standing, never a fault.
  - name: carriage-designation
    boundary: environment/platform-intent-surface
    description: >
      The authored designation of whom this channel carries for: the
      identities whose tails it hears and, for each, the mailbox
      address at which that recipient is reached. Flows inward because
      whom a channel serves is its serving place's declared
      configuration, never the channel's own choice; an identity the
      designation does not name is not heard, and nothing here touches
      what any identity's attention admits — admission remains the
      system's.
  - name: carriage-context
    boundary: environment/platform-intent-surface
    description: >
      The confidential grounds of outward carriage, held by the place
      the channel serves: the mail-carrier credential and the sender
      identity under which every mail leaves. Flows inward because
      these are facts of the serving place's configuration — rotated
      and revoked there, never retained here — and the channel is inert
      without them; they ground how mail leaves, never what it says.
  - name: referenced-subject-account
    boundary: environment/platform-intent-surface
    description: >
      The observable accounts of the entities a heard occurrence
      references, read under the heard identity's own standing so the
      rendition can speak of them in the recipient's vocabulary rather
      than by opaque identity. Flows inward because the tail carries
      accountability cores and evidence references, never legible
      names; reading under the same identity keeps elaboration inside
      the same visibility bound that governed delivery, so rendition
      can never disclose more than the recipient may see.
  - name: resumption-position
    boundary: environment/platform-intent-surface
    description: >
      The recalled resumption position, per heard identity, from the
      durable custody of the place the channel serves. Flows inward at
      every resumption of hearing because the position must outlive
      whatever enacted the last hearing: custody of where the tail
      resumes belongs to the serving place, never to any vehicle.
outputs:
  - name: resumption-position
    boundary: environment/platform-intent-surface
    description: >
      The advanced resumption position, per heard identity, entrusted
      back to the serving place's durable custody as hearing and
      rendition progress — together with any fold counts whose
      presentation is deferred. Flows outward because at-most-once
      survives only through durable progression: a position once
      advanced is never re-heard into a recipient's mail.
  - name: mail-delivery
    boundary: environment/mail-carrier
    description: >
      The composed rendition — featured occurrences as a timeline,
      quiet occurrences folded into counted summary, carried deferred
      counts included — formed into one mail, legible in the
      recipient's vocabulary, and relayed toward the recipient's
      mailbox under the designated sender identity. Each relay names
      the sameness under which its repetition is one mail, derived from
      the recipient and the rendition's position, so re-enactment and
      unknown outcomes never tell a recipient twice. Flows outward
      because the recipient's mailbox is outside every system boundary
      here; this relation is the node's entire reason to exist.
---
