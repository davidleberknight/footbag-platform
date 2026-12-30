/**
 * EventService -- event lifecycle and public event reads.
 *
 * Owns:
 *   - Event lifecycle (create through completion or cancellation)
 *   - Management of the event's categories and divisions (event_disciplines rows)
 *   - Co-organizer management
 *   - Sanction requests
 *   - Cancellation, closing and deletion of events, and cancellation of registrations
 *   - The organizers' participant list, exports, check-in sheet and participant email
 *   - Corrections at the event: Add Entrant and Edit Entry, by an organizer or
 *     an administrator
 *   - The writes of an administrator's event corrections (AdminEventService shapes
 *     their pages)
 *   - Results upload
 *   - Public event browse and detail page reads. Every list of events (the
 *     landing page's upcoming events, a year page) draws each
 *     event as the same dated item through eventListing, which also shapes the
 *     status badge: an open event past its cutoff or paused reads as closed.
 *     The badge and the register button share one rule, so an event offering
 *     no registration type a member could take reads as closed too. A
 *     non-member on an upcoming event's page is told what registering takes:
 *     a visitor that it needs membership, with log-in back to the form; a
 *     registrant still onboarding, to finish it (membershipPrompt). The
 *     landing page opens its upcoming events with an organizer card: the
 *     create button only for a member with Tier 1 benefits, and the Tier 1
 *     notice in its place for a member without them.
 *   - The deadline job's pass (SYS_Close_Event_Registration): closing
 *     registration on every open event whose cutoff has passed, as the system
 *   - The event's cover photo pointer (`events.cover_media_id`): who may set or
 *     clear it, and where it shows. The photo itself is an ordinary member
 *     photo, uploaded through entityCoverPhoto and CuratorMediaService.
 *
 * Does not own:
 *   - Registration payments (PaymentService): the checkout, the payment row and
 *     its settlement. A paid registration's pending row is written inside the
 *     payment's opening transaction, and confirmed or canceled inside its
 *     webhook's, through eventRegistrationSettlement.
 *   - Competition participation records (CompetitionParticipationService)
 *
 * Required patterns:
 *   - Public eventKey parsing and validation live in this service. Public form
 *     `event_{year}_{event_slug}` maps to stored standard-tag `#event_{year}_{event_slug}`
 *     before DB lookup; no aliasing, no fuzzy match.
 *   - Status state machine: `draft -> pending_approval -> reg_open -> closed ->
 *     completed | canceled`; a rejected sanction request returns `pending_approval ->
 *     draft`. `completed` and `canceled` are terminal. The first committed results
 *     upload moves an event to `completed`, from `reg_open` or `closed`.
 *   - Public detail visibility limited to `reg_open`, `closed`, `completed`. Other
 *     statuses resolve through standard not-found behavior.
 *   - HD guard: an event is hard-deleted only if it never took a registration, has no
 *     result rows, sent no participant email and has no after-event summary written,
 *     whatever became of it, and is not pending_approval or completed.
 *   - Each way an event goes public (a free event's creation, a sanction
 *     grant) and its first results publication emits one news item in the
 *     same transaction, so the item never outlives a rolled-back act and the
 *     act never lands without it. A later upload adds none, even once an
 *     administrator has deleted the first item or removed the results. The
 *     cancellation of a sanctioned event that was publicly visible, by an
 *     organizer or an administrator, emits one the same way, dated the moment
 *     of cancellation and judged on the event as read just before the change;
 *     a free event's, or one canceled before it was public, emits none. A
 *     change of the event's title, dates or place, by an organizer or an
 *     administrator, rewords the items it already has in the same transaction,
 *     each only where an administrator has not written it anew.
 *   - Creating a free event takes Tier 1 benefits and opens it at once
 *     (`draft -> reg_open` in the creating transaction, emailing its organizers).
 *     Past days are accepted, and the creator is told that such an event is over, or
 *     that one already under way takes no online registration. A creation form sent
 *     again is a repeat only when every field it asks matches and the event is not
 *     canceled; it is answered as the first submit was, whatever happened since.
 *     Choosing the sanctioned path, and with it any registration fee, takes Tier 2
 *     or Tier 3; such an event stays `draft` until its sanction request is approved.
 *     Free or sanctioned is fixed at creation; editing or canceling never changes it, and fees
 *     change only while the event is still a draft: a form asking for another
 *     fee after that is refused, saving nothing. Creation asks which first,
 *     then shows that kind's own form: the free form takes only the basics, and
 *     a free event never carries the Worlds tick, a registration deadline,
 *     t-shirt sizes or spectator registration until set on the manage page.
 *   - Sanction request and approval require the requesting organizer's Tier 2 or
 *     Tier 3 at each of those two moments only.
 *   - Sanction request: any current organizer of a sanctioned-path draft submits
 *     the attestation and the request's answers, which moves the event to
 *     `pending_approval` and raises a routine `sanction_request` item in the
 *     sanctioning area of the admin work queue; the Sanctioning Director is an
 *     administrator and is reached by the queue's own digest. A rejected request
 *     returns the event to draft and may be revised and resubmitted.
 *   - Sanction decision: one administrator approves (sanctioned, `reg_open`,
 *     payment enabled where a fee is set) or rejects with a reason. An
 *     administrator who organizes the event cannot decide it. The reason given
 *     either way stays on the queue item. A decision is taken
 *     only from the request's own open queue item: one closed since, by a
 *     cancellation or an earlier decision, changes nothing. A Board-awarded
 *     World Championships is sanctioned by an administrator recording the
 *     Board's decision on the draft, with no request.
 *   - A sanction or results exception decision reports whether at least one
 *     organizer's email was queued; its repeat reads that from the outbox.
 *   - Every competition category of a sanctioned event offers a Women's and an
 *     Intermediate division, as IFPA's sanctioning guidelines require. The rule
 *     is checked when the request is submitted, when it is approved and when a
 *     Board award is recorded, and each is refused, naming what is missing,
 *     while any category lacks one. Division editing is never refused for it.
 *   - Every organizer surface resolves the event by its key and refuses, as
 *     not-found, a member who is not a current organizer of it.
 *   - Max 5 organizers per event, all equal with no primary, counted on the current
 *     view inside the write's transaction. The sole organizer cannot remove
 *     themselves or step down. A co-organizer is added by choosing a live,
 *     onboarded member from the member search on the manage page.
 *   - A completed event's organizers still change its details and its
 *     organizers; its competitions, registrations and status are fixed. A
 *     canceled event takes none of these changes, and its manage page still
 *     leads to its participants, its registration summary and the emails sent.
 *   - An event with results took place, so neither an organizer's edit nor an
 *     administrator's correction moves its last day past today where it is.
 *   - Standard tag (`#event_{year}_{slug}`), lowercase and permanent (not HD). Event
 *     creation writes it in the creating transaction, the year from the start date
 *     and the slug folded by the one rule; a typed slug the rule changes is shown
 *     back before anything is saved. The creator edits only the slug: a typed
 *     leading `#event_{year}_` is dropped, never repeated, and shown back the
 *     same way. An event the creator ticks as the World Footbag Championships
 *     is suggested `worlds_{host_country}`, and a typed slug for one must start
 *     `worlds_`; the tick is used only to make the hashtag and is not stored. A
 *     title holding letters with no a to z form suggests none, so the creator types one.
 *     It never changes after, even when the dates move to another year.
 *   - A division's name is generated from its parts (class, gender, entry size,
 *     game), offering only what its game admits in `discipline_games`. A division
 *     with a confirmed registration is not changed or removed here.
 *   - An administrator's correction of a competition takes its sport as recorded
 *     and leaves a class or gender its source never gave empty unless one is
 *     chosen. It makes a new name only when the class, gender or entry size
 *     changes; a competition with no game always keeps its own. Correcting
 *     doubles to another entry size clears the partner on every entry in the
 *     same transaction, and the audit row names each.
 *   - Host club: of the event forms, only an administrator's correction sets it,
 *     to an active or inactive club or to none. Naming a club clears the old
 *     club record an imported event names, and the audit row keeps both.
 *   - Team is the entry size of a historical team contest only: an organizer is
 *     offered singles or doubles, and an administrator's correction of a team
 *     division may keep team but never gives it to another division.
 *   - An organizer's edit of the event or a division records each changed field
 *     before and after: the event is a record its organizers all edit.
 *   - An event may give a start time for its first day, an end time for its last day
 *     and the time zone both are in, chosen by the organizer; a time needs the zone.
 *     The event page and the registration emails show each time with its zone and UTC.
 *   - "Today" for an event is the date in its own time zone, or the UTC date when it
 *     has none: it decides when registration and withdrawal close, when results and
 *     attendance can be recorded, when an organizer may say the event was not held, when
 *     its after-event obligations begin and fall overdue, and when a public event moves
 *     from the upcoming events to the past ones.
 *   - A public event is a past event once its results are complete or its last day has
 *     ended, unless its organizer said it was not held; `completed` alone means its
 *     results are complete. The year pages list past events, each with a link to its
 *     results or word that there are none yet. The page of an event that is over offers
 *     no registration or withdrawal, still shows members who was registered, and shows
 *     its results, that there are none yet, or that it was not held.
 *   - Public archive year derives from `events.start_date`; year archives are not paginated.
 *   - `participantHref` set via `personHref` for the page's viewer: the profile when they
 *     can open it, else the public history page; templates render plain name when null.
 *   - SQLite busy/locked failures translate to temporary-unavailable for controller-level
 *     safe handling.
 *   - The canonical public event page is one route and one template; render emphasis is
 *     expressed through page-model fields (e.g. `primarySection`), not alternate URLs.
 *   - The public event page names the current organizers to everyone and shows their
 *     email to signed-in members only: by role until the event's last day has
 *     ended, then only where the organizer's own setting shows it. Their WhatsApp
 *     shows to members only where they chose to show it. Both are absent from the view
 *     model for a signed-out visitor or a registrant still onboarding.
 *   - Members must be able to reach an organizer. Creating an event is refused while
 *     the creator's email is hidden, unless they agree on the form to show it, which
 *     the creating transaction applies through MemberService (audited there as an edit
 *     of their profile). A co-organizer whose email is hidden is not added: only they
 *     can choose to show it.
 *   - Registration: any signed-in member registers themselves, one row per member
 *     per event, reused when they register again after withdrawing. It is open while
 *     the event is `reg_open`, its organizers have not stopped online registration
 *     (`registration_status`), and the day is on or before the cutoff: the
 *     registration deadline, or the start date when none is set. A free
 *     registration is `confirmed` at once. A type carrying a fee is offered only
 *     once sanction approval has enabled payment; registering for it writes a
 *     `pending` registration and sends the member to checkout, and only the
 *     webhook-confirmed payment confirms it. Submitting the same registration
 *     again returns to its open checkout; a changed one releases that checkout
 *     and opens another. A member whose paid registration was canceled registers
 *     again as the same type with no new charge, whether they paid online and
 *     were not refunded or paid an organizer at the event. The other type is
 *     offered too and charged its whole fee: an online payment counts for the
 *     type it was for, whatever the member registered as since, and for no
 *     other; a paid-at-the-event mark is cleared with the type. While a payment
 *     for that type is still being confirmed, no second checkout opens. A
 *     registered member's submit is a repeat only when every field matches what
 *     is stored; a changed one is refused, saying how to change it. A registration
 *     confirmed again on its old row links the online payment that settled, or may
 *     still settle, for its type; any other payment is left on record, unlinked.
 *     A competitor enters at least one division; a doubles entry names its
 *     partner, a live onboarded member other than the registrant, chosen by
 *     name from the member search and posted by member id, or is ticked as
 *     looking for a partner and names nobody. A partner who has turned member
 *     search off is still taken where their own confirmed entry in that division
 *     names the entrant, or the entrant's stored entry already holds them; the
 *     organizers' entry forms follow the same rule. Gender eligibility is checked
 *     between the two member profiles.
 *   - An administrator's Add Entrant and Edit Entry, on the administrator's own
 *     pages only, find and take any live, onboarded member, search off included.
 *     An administrator using an organizer's page finds what an organizer finds.
 *   - Doubles pairing: each partner holds their own registration, and an entry
 *     is a pair only when the partner's confirmed entry in the same division
 *     names the entrant back. The pairing is derived on read, never stored.
 *     A member named by a confirmed entry, whoever entered it, is emailed once
 *     per event, division and entrant, unless their own entry already names the entrant; their
 *     register and partner forms say who named them and start with that member
 *     chosen. Each doubles division on those forms lists who is looking for a
 *     partner. Choosing someone else is allowed; both entries then show as
 *     unconfirmed.
 *   - Own partner changes: while registration is open, a confirmed competitor
 *     chooses or changes the partner on their own doubles entries, at no
 *     charge. The audit row names the field and no value.
 *   - A partner left behind: when a member's registration ends (by withdrawal, by
 *     an organizer or administrator canceling it, or, for a coming event the
 *     member is not marked attended at, by the member's account being deleted or marked deceased), every standing entry naming
 *     the member, named back or not, is cleared to looking for a partner and its
 *     entrant is emailed. When the member's entry only stops naming a partner (by
 *     registering again, a partner change or a correction), that partner's entry
 *     alone is. The audit row says who made the change, which entries changed
 *     and whom they named.
 *   - What is deleted stays readable in the audit log: a removed division with
 *     the entries it took and the id of the results exception request that went
 *     with it, a deleted event with its divisions, its organizers and the news
 *     items it took (the open review of a member's post among them closes in the
 *     same transaction), and the entry an added-back member had before withdrawing. A sanction request sent again records each changed answer.
 *   - Withdrawal: the member cancels their own registration up to the same cutoff,
 *     and never once the event is completed; the canceled row keeps its entries,
 *     and every current organizer is emailed. A registration waiting at checkout
 *     ends that checkout first.
 *   - The event page shows every visitor how many confirmed registrations each
 *     division has. A signed-in member also sees who is registered (confirmed
 *     registrations only, no contact details) and their own registration.
 *   - Removing a division takes with it the entries no confirmed registration holds.
 *   - Cancellation of an event or a registration is one method each with two doors:
 *     an organizer on an event they organize, found by key, and an administrator
 *     on any event, found by id. Both take a reason, which goes into the audit row
 *     and the notice. Canceling an event keeps its confirmed registrations as the
 *     record of who entered, ends the open checkouts, cancels the pending ones,
 *     closes its open sanction and results exception items, and emails every
 *     registrant and organizer.
 *     The registrants are the ones standing when the cancellation commits, not
 *     when it was asked for; a registration still opening its checkout then is
 *     refused.
 *     Canceling a registration emails its member. It closes an open checkout
 *     first and then reads the registration again inside the transaction, so a
 *     member who paid or withdrew meanwhile is never recorded otherwise. A paid registrant is told that
 *     the Treasurer arranges any refund outside the platform. An administrator
 *     may still cancel one on a completed event, once any attendance mark is
 *     taken off it; the entries naming that member then stand as played.
 *   - Closing registration (`reg_open -> closed`) is irreversible; the
 *     online-registration switch is the reversible pause.
 *   - Corrections at the event: an organizer adds any member the member search
 *     offers as a competitor, or changes a confirmed competitor entry's
 *     divisions, doubles partners, Amateur choice where prize money is offered,
 *     and whether its fee was paid at the event.
 *     They are open from the start of registration, for each division until that
 *     division has results, whatever the deadline or the online-registration
 *     switch says. An entry in a division with results is kept as stored by any
 *     save, and a form that would add, drop or re-partner it is refused.
 *     Partners and gender eligibility are checked as the member's own
 *     registration checks them; a doubles entry may be left with no partner,
 *     and a partner an entry stops naming keeps their own entry naming nobody,
 *     both flagged on the participant list. A registration made here is
 *     confirmed at once and never opens checkout; a fee paid at the table is
 *     recorded on the registration with no payment row and no amount. A
 *     member already registered is edited, not added again; a Spectator's
 *     registration or one awaiting payment has no entry to edit, so it is
 *     canceled first. Removing an entry
 *     is the registration's cancellation. Each save is audited with the
 *     entry's ids before and after and emails the member, and any old partner
 *     whose entry it left with no partner, naming who made the change. An
 *     administrator does the same on any event through the same rules, with an
 *     optional reason, which the emails carry, and confirming a preview first;
 *     a competition's results never close it to an administrator.
 *   - A confirmed registration whose type carries a fee reads to its
 *     organizers as not paid until a payment succeeds or the fee is marked
 *     paid at the event.
 *   - The participant list groups the confirmed entries by division, each with
 *     its count, above the full list of standing registrations. A doubles entry
 *     is flagged when it names no partner, when the partner has not named it
 *     back, or when the partner named someone else, until its division has
 *     results.
 *   - The participant list, its CSV export, the registration summary, the
 *     check-in sheet and participant email are for the event's organizers only.
 *     The export, the sheet and the email reach confirmed registrations only. A
 *     participant's email shows only where they made it visible to members.
 *     Participant email goes to the event audience through the outbox, plain
 *     text with a sender line, archived, one per event in any 24 hours and none
 *     once the event is canceled. Lists read by name put an accented letter
 *     beside its plain one.
 *   - The registration summary counts registrations, whatever became of the
 *     member, and names nobody. Its fees account for every registration once:
 *     paid online, awaiting payment, paid at the event or not paid, and on lines
 *     of their own what was taken for registrations since canceled.
 *   - Administrator corrections reach any field of any event, its sanction once
 *     it has opened, divisions with confirmed entries, and a registration's
 *     attendance. Each takes an optional reason, required when it revokes the
 *     sanction, clears the description or removes a division that has entries,
 *     because someone loses something and is emailed why. Each previews before
 *     it writes, refusing there what the write would refuse, writes nothing
 *     when nothing changes, records each changed value before and after, and
 *     emails the current organizers. An administrator who organizes the event
 *     cannot grant or revoke its sanction; every other correction to it stays
 *     open to them. A sanction is not revoked while anyone has paid or is
 *     paying to enter. Taking an attendance mark back leaves the
 *     Active Player grant it caused, which is corrected on the member record.
 *   - Results upload: an organizer uploads a CSV file from the event's last day
 *     onward, on an event that opened. The file is read into a preview that
 *     writes nothing; the preview's text travels in the form, so nothing is held
 *     between the steps, and the commit reads it again with the organizer's
 *     decisions (declared ties, unadvertised divisions confirmed as contested,
 *     unmatched competitors accepted by name only, doubles pairs accepted though
 *     their registrations do not name each other). Every cell goes through the
 *     shared text cleaner before it is checked.
 *     A malformed file, a cell a spreadsheet would run as a formula, an
 *     undeclared repeated place, a division that already has results, and a name
 *     several confirmed registrants of the event share are refused, naming each
 *     such row; a shared name is taken for the one registrant who entered that
 *     division, where exactly one did. A competitor placed more than once in one
 *     division, and a place nobody holds that no tie explains, are flagged, and
 *     the commit is refused until the file is corrected or the organizer accepts
 *     each one; an acceptance holds for that file's rows only. Matching is quality assurance, not a gate:
 *     a name that matches no confirmed registration, and a doubles pair whose
 *     registrations do not name each other, are flagged, the preview links to
 *     the participant list so the registrations are corrected first, and the
 *     commit is refused until the organizer accepts that row explicitly; the
 *     first preview accepts nothing. A competitor accepted by name is written
 *     with a null member and historical-person link, touches no profile and
 *     marks no attendance, and the audit row counts how many were accepted. An
 *     accepted pair keeps both players' links and attendance. The commit writes the upload, its entries and
 *     competitors, any unadvertised division, the event's completion and the
 *     attendance of every placing member with a confirmed registration, in one
 *     transaction. Published results are corrected by an administrator
 *     (AdminEventResultService), never by a second upload.
 *   - Attendance: from the event's last day, organizers mark confirmed
 *     registrations attended, once each. Each mark grants or extends a Tier 0
 *     member's Active Player standing (ActivePlayerService.applyAttendanceInTx,
 *     in the mark's transaction) and emails a member whose standing changed.
 *     A canceled event takes no mark, an administrator's included; one made
 *     before it was canceled can still be taken back.
 *   - After-event obligations: an event that has ended owes its results until
 *     the shared results test (eventResultsObligation) says they are done: for
 *     an unsanctioned event any committed results, an organizer's "Event Not
 *     Held" or no competitions listed, for a sanctioned one results in every
 *     division. An event that owes none because it lists no competitions stays a
 *     past event, is never said to have results pending, and may still be said
 *     not to have been held. A canceled event owes nothing. A sanctioned event
 *     also owes its after-event summary, an approved announcement marked as its
 *     summary. Both are due within twenty days of the last day. A sanctioned
 *     event past that with results still owed shows its organizers
 *     "Sanctioning requirements not met" on its manage page and its upload page,
 *     never on the public event page, and every current organizer has a
 *     dashboard item (eventActionSource) until what is owed is done; a results
 *     reminder never clears it.
 *   - Event Not Held: an organizer of an unsanctioned event that has ended with
 *     no results, still open or closed to registration, says on a confirm page
 *     that it did not take place. The statement is stored on the event,
 *     audited, and recognised on a repeat. An attendance mark, an organizer's
 *     or an administrator's, or a results upload shows that it did take place
 *     and takes the statement back in the same transaction, once, the audit row
 *     keeping who had said so and when; saying it again after that is a new
 *     statement.
 *   - Results exceptions: from its last day, an organizer of a sanctioned event
 *     asks that one division with no results be excused, choosing it and giving
 *     the reason. The request, its sanctioning-area `results_exception_request`
 *     queue item and the audit row land in one transaction; a division with a
 *     request waiting or granted takes no second one. An administrator who does
 *     not organize the event grants or declines it, a decline with a reason;
 *     the decision, the item's resolution, the audit row and every organizer's
 *     email land together. A granted division counts as having results in the
 *     shared results test. A waiting request ends with its division, its event or
 *     its division's results: removing the division, deleting or canceling the
 *     event, or publishing the division's results, closes that request's queue
 *     item in the same transaction, and a closed item takes no decision. The
 *     request its results answer is deleted, and the upload's audit row names it
 *     and its division by id.
 *   - Cover photo: the organizer creating the event, and later any current
 *     organizer from the manage page, may upload a cover photo; removing it
 *     takes no Tier 1 benefits. An upload goes through
 *     the Share Media photo path and its Tier 1 benefits gate, owned by the
 *     uploader and tagged with the event's hashtag, so it is also in the
 *     event's gallery. The event is created in its own transaction first and the
 *     photo uploaded after, outside any transaction; a refused photo leaves the
 *     event created. Setting the cover only moves the pointer, so a replaced
 *     photo stays in the gallery; removing it clears the pointer and deletes
 *     nothing. Both are audited, and a repeat (the pointer already on the
 *     photo, or already clear) is recognised before acting. A canceled event
 *     takes no cover change. The cover is honoured on read only while it is an
 *     active, non-avatar photo still carrying the event's hashtag, with no
 *     other photo standing in; it shows at the top of the event page as its
 *     share image, and as a thumbnail on the event's listed card, every list
 *     resolving its covers in one statement.
 *
 * Persistence:
 *   events, event_disciplines, discipline_games (read), event_organizers, event_results_uploads,
 *   event_result_entries, event_result_entry_participants, tags, registrations,
 *   registration_discipline_selections, email_archives, audit_entries, outbox_emails,
 *   work_queue_items, active_player_grants (through ActivePlayerService),
 *   member_announcements (read: whether an after-event summary was sent, and
 *   whether one was ever written, which keeps the event),
 *   media_items and media_tags (read for the cover; a cover upload writes them
 *   through CuratorMediaService), news_items (through NewsService),
 *   event_results_exceptions, clubs and legacy_club_candidates (read: the host
 *   club and the old club record an event names).
 *
 * Side effects:
 *   - audit_entries append (event.created, event.details_edited,
 *     event.division_added / _changed / _removed, event.organizer_assigned,
 *     event.organizer_removed, event.organizer_stepped_down,
 *     event.registration_withdrawn, event.registration_status_changed,
 *     event.registration_closed (by an organizer, or by the deadline job as the
 *     system, either way with the cutoff date), event.registration_canceled,
 *     event.registration_partner_changed (the member's own doubles partner, and
 *     each entry left without its partner, by whoever caused it),
 *     event.registration_added, event.registration_corrected, event.canceled,
 *     event.deleted, event.participants_emailed, event.corrected,
 *     event.description_cleared, event.division_corrected,
 *     event.sanction_requested, event.sanction_approved, event.sanction_rejected,
 *     event.sanction_awarded, event.results_uploaded, event.attendance_marked,
 *     event.attendance_corrected, event.not_held, event.not_held_cleared,
 *     event.results_exception_requested, event.results_exception_granted,
 *     event.results_exception_declined, event.cover_photo_set,
 *     event.cover_photo_removed; active_player.grant and _extend through
 *     ActivePlayerService; media.member_uploaded through CuratorMediaService)
 *   - object storage put of a cover photo's renditions, through
 *     CuratorMediaService's storage adapter
 *   - outbox_emails enqueue (organizer confirmations, participant notices, sanction
 *     request and decisions, results exception decisions, cancellations, correction notices, the member's
 *     notice of an entry an organizer or administrator added or changed, the
 *     doubles partner notices of being named and of being left, participant
 *     email, the Active Player notice an attendance grant sends), inside the
 *     act's transaction
 *   - work_queue_items insert (`sanction_request`, routine: read on the queue and
 *     rolled up in the administrators' digest), resolved on its decision and
 *     dismissed when the event is canceled; `results_exception_request`, routine
 *     in the same area, resolved on its decision or when its event is canceled
 *     or deleted, and dismissed when its division is removed or gets its results
 *   - news emission through NewsService, inside the act's transaction: an
 *     `event_published` item when a free event is created, unless its last day
 *     has already passed, and when a sanction is granted (approval or the
 *     Board's award), an `event_results` item on the first results upload, and
 *     an `event_canceled` item when a publicly visible sanctioned event is
 *     canceled; a change of its facts rewords its items and deleting an event
 *     deletes them
 *
 * Service shape: singleton object. It reaches the payment provider only through
 * PaymentService, the outbox only through EmailService and the
 * communication service's event audience, and media storage only through
 * entityCoverPhoto, never an adapter of its own.
 */
import { createHash, randomUUID } from 'crypto';
import { addDaysIso, resultsDeadline, resultsObligationMet, type EventResultsState } from './eventResultsObligation';
import {
  PublicArchiveYearRow,
  PublicPastEventRow,
  PublicEventDetailRow,
  PublicEventDisciplineRow,
  PublicEventResultRow,
  PublicEventSummaryRow,
  emailArchives,
  eventOrganizers,
  eventRegistrations,
  eventResults,
  eventResultsExceptions,
  eventWrites,
  mediaTags,
  type EventResultsExceptionRow,
  outbox,
  publicEvents,
  transaction,
  workQueue,
} from '../db/db';
import { getCommunicationService } from './communicationService';
import { tierBadgeShort, TIER_NAMES } from './membershipTieringService';
import { csvRow } from '../lib/csv';
import { downloadFilename } from '../lib/downloadFilename';
import { searchRefusalMeta } from '../lib/searchRefusal';
import type { PrintColumn, PrintRow, PrintableDocument } from '../lib/printableDocument';
import { config } from '../config/env';
import { workQueueService } from './workQueueService';
import { enforceWorkQueueResolveLimit } from './identityAccessService';
import {
  mediaService,
  type EntityHashtag,
  type EntityMediaBlock,
} from './mediaService';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from './serviceErrors';
import { appendAuditEntry, findOwnLatestAudit, findStandingOwnAct } from './auditService';
import { auditChangesBetween } from '../lib/auditChanges';
import { hasTier1Benefits, isTier2Plus } from './tierPredicates';
import { checkTypedSlug, stripStandardPrefix } from './typedTokenRules';
import { hasUnconvertibleLetters, slugifyForTag } from './slugify';
import { CLOCK_TIME_MESSAGE, dateInZone, eventTimePhrases, isClockTime, isTimeZone, timeZoneOptions } from '../lib/placeTime';
import { INVALID_TEXT_ENCODING_MESSAGE, sanitizeUserText } from '../lib/textSanitizer';
import { canonicalCountryName, personLocation } from './countryUtils';
import {
  EVENT_STATUS_LABELS, eventDateRange, eventStatusBadge, getAdjacentArchiveYears, isEventOver,
  isRegistrationOffered, isRegistrationOpen, offeredRegistrationTypes, registrationCutoff, toEventDatedItem,
} from './eventListing';
import type { DatedItemView } from '../types/datedItem';
import { CURRENT_SPORTS, sportLabel, sportOptions } from './sportCategories';
import { medalClass } from './playerShaping';
import {
  CITY_TOO_LONG_MESSAGE, COUNTRY_CHOICE_MESSAGE, PLACE_NAME_MAX, REGION_TOO_LONG_MESSAGE,
} from './memberLocationRules';
import { actNoticeQueued, emailService } from './emailService';
import { eventItemText, newsService } from './newsService';
import { PUBLIC_EVENT_DETAIL_VISIBLE_STATUSES } from './eventVisibility';
import {
  CONTACT_CONSENT_REFUSAL, NO_CONTACT_CONSENT, agreeToContactInTx, contactConsentView, contactEmailShown,
  contactHiddenRefusal, locationPickers, memberService, whatsappDigits,
  type ContactConsent, type ContactConsentView,
} from './memberService';
import {
  PICKER_LIMIT, buildMemberPicker, pickerSearchOutcome,
  type MemberPickerView, type PickIntent, type PickerMember, type PickerSearchOutcome,
} from './memberPicker';
import { paymentService } from './paymentService';
import { applyAttendanceInTx } from './activePlayerService';
import { formatDateDisplay } from './dateFormat';
import {
  navigateTo, pendingAction, urgentAction,
  type MemberActionContext, type MemberActionItem, type MemberActionSource,
} from './memberActionItem';
import {
  RESULTS_FILE_MAX_BYTES, RESULTS_FILE_MAX_ROWS, placesText, readResultsFile, resultsFileTemplate, rowsText,
  type ResultsPreview,
} from './eventResultsFile';
import {
  CHECKOUT_EXPIRED,
  REGISTRATION_TYPE_LABELS,
  eventDatesPhrase,
  registrationSummary,
  toEntryView,
  notifyNamedPartnersInTx,
  type RegistrationEntryView,
  type RegistrationType,
} from './eventRegistrationSettlement';
import type { CreatedEventState } from '../lib/createdEventMessage';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import {
  onboardingMembershipPrompt, visitorMembershipPrompt, type MembershipPromptView,
} from './membershipPrompt';
import { logger } from '../config/logger';
import { describeError } from '../lib/logRedaction';
import { personHref, type PersonLinkViewer } from './personLink';
import { runSqliteRead } from './sqliteRetry';
import { PageViewModel, type TierBenefitNotice } from '../types/page';
import { buildTierBenefitNotice } from './tierBenefitNotice';
import { loadSitePhotoUrl } from './siteMediaService';
import {
  COVER_PHOTO_TIER_NOTE, coverPhotoImage, eventCoverPhotos, isCoverCandidate, refusedCoverChange, uploadCoverPhoto as uploadEntityCoverPhoto,
  type CoverPhotoChange, type CoverPhotoFile, type CoverPhotoImage, type CoverPhotoSection, type CoverPhotoUploader,
} from './entityCoverPhoto';

const PUBLIC_EVENT_KEY_PATTERN = /^event_\d{4}_[a-z0-9_]+$/;

export interface PublicEventSummary {
  eventId: string;
  eventKey: string;
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  city: string;
  region: string | null;
  country: string;
  hostClub: string | null;
  externalUrl: string | null;
  registrationDeadline: string | null;
  status: string;
  // Pre-shaped status presentation so templates never branch on or print
  // the raw enum: a new status value renders with a readable label and a
  // styled fallback class instead of a bare code and an undefined class.
  statusLabel: string;
  statusCssClass: string;
  registrationStatus: string;
  regOpenedAt: string | null;
  hashtagTagId: string;
  standardTagNormalized: string;
  standardTagDisplay: string;
}

export interface PublicEventDiscipline {
  disciplineId: string;
  eventId: string;
  name: string;
  /** null only on an aggregate standing that spans several disciplines. */
  disciplineCategory: string | null;
  teamType: string;
  teamTypeLabel: string | null;
  sortOrder: number;
  isAggregateStanding: boolean;
  /** "N registered" on an event still taking or past registration; null otherwise. */
  registeredLabel: string | null;
}

export interface PublicEventResultParticipant {
  participantDisplayName: string;
  participantOrder: number;
  participantHref: string | null;
  /** "Amateur" for an entrant who entered this prize-money division as one; null otherwise. */
  amateurLabel: string | null;
}

export interface PublicResultPlacement {
  placement: number;
  /** The placing's medal colour class, or empty. */
  medalClass: string;
  scoreText: string | null;
  participants: PublicEventResultParticipant[];
}

export interface PublicResultSection {
  disciplineId: string | null;
  disciplineName: string | null;
  disciplineCategory: string | null;
  teamType: string | null;
  isAggregateStanding: boolean;
  placements: PublicResultPlacement[];
}

export interface PublicEvent extends PublicEventSummary {
  /** The start and end lines, each null when not given; null when neither was. */
  times: { starts: string | null; ends: string | null } | null;
  isAttendeeRegistrationOpen: boolean;
  isTshirtSizeCollected: boolean;
  sanctionStatus: string;
  /** The event holds an approved IFPA sanction. */
  isSanctioned: boolean;
  paymentEnabled: boolean;
  currency: string;
  competitorFeeCents: number | null;
  attendeeFeeCents: number | null;
  /** Its results are complete, or its last day has ended where it is. */
  isOver: boolean;
  /** Its last day has ended where it is, whether or not results are in. */
  lastDayEnded: boolean;
  /** Its organizer said it did not take place. */
  isNotHeld: boolean;
  /** An unsanctioned event listing no competitions, whose results nobody waits for. */
  owesNoResults: boolean;
}

export interface PublicEventPage {
  event: PublicEvent;
  disciplines: PublicEventDiscipline[];
  hasResults: boolean;
  isSparse: boolean;
  primarySection: 'details' | 'results';
  resultSections: PublicResultSection[];
  // The event's hashtag for the page's media line, linked to its gallery when
  // media carries it, so a visitor sees exactly what to tag their own media with.
  hashtag: EntityHashtag;
  // The newest media carrying the event's hashtag and the button to its whole
  // gallery; null when none does, which hides the block.
  media: EntityMediaBlock | null;
}

export interface FeaturedPromoCard {
  title: string;
  href: string;
  ctaLabel: string;
  description?: string;
  startDate: string;
  endDate: string;
  city: string;
  region?: string | null;
  country: string;
  external?: boolean;
  imageUrl?: string;
  imageAlt?: string;
}

export interface EventsLandingContent {
  featuredPromo?: FeaturedPromoCard;
  /** Upcoming public events, each drawn as every listed event is. */
  upcomingEvents: DatedItemView[];
  /** Every year with a completed public event, the current year included, each a button to its year page. */
  archiveYears: number[];
  /**
   * The first card among the upcoming events, inviting an organizer to create
   * one. Only a member with Tier 1 benefits gets the create button; a member
   * without them gets the Tier 1 notice in its place, and anyone else neither,
   * so no one is offered a button that would refuse them.
   */
  organizerCard: {
    /** Where an organizer arriving cold reads what sanctioning takes and who may apply. */
    guidelinesHref: string;
    createHref: string | null;
    tierNotice: TierBenefitNotice | null;
  };
}

/** What the deadline job's pass closed, recorded on its job-run row. */
export interface CloseDueRegistrationsResult {
  closedEventIds: string[];
}

// The actor stamped on an event row a scheduled job changes.
const SYSTEM_ACTOR = 'system';

export interface EventsYearContent {
  year: number;
  events: DatedItemView[];
}

/** One competition category's divisions on the event page, in their own order. */
export interface PublicDisciplineGroup {
  /** The category's name; null for standings that span several categories. */
  label: string | null;
  disciplines: PublicEventDiscipline[];
}

export interface EventDetailContent {
  event: PublicEvent;
  disciplines: PublicEventDiscipline[];
  /** The divisions grouped by competition category, with each division's count. */
  disciplineGroups?: PublicDisciplineGroup[];
  /** The event's dates as one range. */
  dateRange?: string;
  /** Results belong to an event that has taken place; an upcoming one shows none, nor does one that owes none. */
  showResults?: boolean;
  hasResults: boolean;
  isSparse: boolean;
  primarySection: 'details' | 'results';
  resultSections: PublicResultSection[];
  hashtag: EntityHashtag;
  media: EntityMediaBlock | null;
  organizers: EventOrganizerView[];
  /** Registration, for a signed-in member; on an event that is over, only who was registered. Null for anyone else. */
  registration: EventRegistrationBlock | null;
  /**
   * What a non-member sees where a member would register, on an upcoming
   * event: membership is required and how to get it, or, when no one could
   * register now, that online registration is not open. Null for a member.
   */
  registrationPrompt: MembershipPromptView | null;
  /** The outcome of the member's last registration action. */
  notice: OutcomeNoticeView | null;
  /** The event's cover photo at the top of the page; null when it has none. */
  coverPhoto: CoverPhotoImage | null;
}

/** One division a registration entered, with its partner and Amateur choice. */
export type { RegistrationEntryView };

/** The viewer's own registration on the event page. */
export interface OwnRegistrationView {
  typeLabel: string;
  /** Set while the registration waits for payment. */
  statusLabel: string | null;
  entries: RegistrationEntryView[];
  tshirtSize: string | null;
  /** The withdraw form's action while withdrawal is open; null after the cutoff. */
  withdrawAction: string | null;
  /** Past the cutoff of an event still to come, when only an organizer can withdraw them. */
  askOrganizerToWithdraw: boolean;
  /** The register page, to return to checkout, while the registration waits for payment. */
  completePaymentHref: string | null;
  /** The page choosing or changing the member's own doubles partners, while they can. */
  partnerLink: { href: string; label: string } | null;
}

/** One confirmed registrant on the member-visible list. */
export interface RegistrantViewModel {
  name: string;
  profileHref: string;
  /** The tier with its IFPA name; null for Tier 0, which carries no badge. */
  tierBadge: string | null;
  isActivePlayer: boolean;
  isHof: boolean;
  isBap: boolean;
  isBoard: boolean;
  typeLabel: string;
  entries: RegistrationEntryView[];
}

export interface EventRegistrationBlock {
  /** The register page, while the viewer can register; null otherwise. */
  registerHref: string | null;
  /** Shown when the viewer is not registered and cannot register now. */
  closedNote: string | null;
  mine: OwnRegistrationView | null;
  registrants: RegistrantViewModel[];
  registrantsHeading: string;
}

/** One current organizer on the public event page. */
export interface EventOrganizerView {
  name: string;
  /** Present only for a signed-in member viewer: by role until the event is
   *  over, then by the organizer's own setting. */
  contactEmail?: string;
  /** Present only for a signed-in member viewer, where the organizer shows it. */
  whatsappHref?: string;
  whatsappLabel?: string;
}

/**
 * The page metadata an entry form adds when its entrant or partner search was
 * refused by the member-search limit, so its controller answers 429 with the
 * wait. Shared by the organizer's and the administrator's entry forms.
 */
export function entrySearchRefusal(content: EntryFormContent): { rateLimitRetryAfterSeconds?: number } {
  return searchRefusalMeta(content.entrantPicker, ...content.divisions.map((d) => d.partnerPicker));
}

function assertArchiveYear(year: number): void {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) {
    throw new ValidationError('year must be a four-digit integer.', {
      field: 'year',
      value: year,
    });
  }
}

function normalizePublicEventKeyToStoredTag(eventKey: string): string {
  if (!PUBLIC_EVENT_KEY_PATTERN.test(eventKey)) {
    throw new ValidationError('eventKey must match pattern event_{year}_{event_slug}.', {
      field: 'eventKey',
      value: eventKey,
    });
  }

  return `#${eventKey.toLowerCase()}`;
}


function toPublicEventSummary(row: PublicEventSummaryRow, todayIso: string = new Date().toISOString()): PublicEventSummary {
  const badge = eventStatusBadge(row, todayIso);
  return {
    eventId: row.event_id,
    eventKey: row.tag_normalized.startsWith('#') ? row.tag_normalized.slice(1) : row.tag_normalized,
    title: row.title,
    description: row.description,
    startDate: row.start_date,
    endDate: row.end_date,
    city: row.city,
    region: row.region,
    country: row.country,
    hostClub: row.host_club,
    externalUrl: row.external_url,
    registrationDeadline: row.registration_deadline,
    status: row.status,
    statusLabel: badge.text,
    statusCssClass: badge.cssClass,
    registrationStatus: row.registration_status,
    regOpenedAt: row.reg_opened_at,
    hashtagTagId: row.hashtag_tag_id,
    standardTagNormalized: row.tag_normalized,
    standardTagDisplay: row.tag_display,
  };
}

/** Mixed doubles is the doubles entry size with mixed gender eligibility. */
export function toTeamTypeLabel(teamType: string, genderEligibility: string | null): string | null {
  if (teamType !== 'doubles') return null;
  return genderEligibility === 'mixed' ? 'Mixed Doubles' : 'Doubles';
}

function toPublicEventDiscipline(row: PublicEventDisciplineRow): PublicEventDiscipline {
  return {
    disciplineId: row.discipline_id,
    eventId: row.event_id,
    name: row.name,
    disciplineCategory: row.discipline_category,
    teamType: row.team_type,
    // A structured division's generated name already says its entry size.
    teamTypeLabel: row.is_structured === 1 ? null : toTeamTypeLabel(row.team_type, row.gender_eligibility),
    sortOrder: row.sort_order,
    isAggregateStanding: row.is_aggregate_standing === 1,
    registeredLabel: null,
  };
}

function toPublicEvent(eventRow: PublicEventDetailRow): PublicEvent {
  const times = eventTimePhrases(eventRow);
  return {
    ...toPublicEventSummary(eventRow),
    times: times.starts || times.ends ? times : null,
    isAttendeeRegistrationOpen: eventRow.is_attendee_registration_open === 1,
    isTshirtSizeCollected: eventRow.is_tshirt_size_collected === 1,
    sanctionStatus: eventRow.sanction_status,
    isSanctioned: eventRow.sanction_status === 'approved',
    paymentEnabled: eventRow.payment_enabled === 1,
    currency: eventRow.currency,
    competitorFeeCents: eventRow.competitor_fee_cents,
    attendeeFeeCents: eventRow.attendee_fee_cents,
    isOver: isEventOver(eventRow, new Date().toISOString()),
    lastDayEnded: eventRow.end_date < todayAt(eventRow),
    isNotHeld: eventRow.not_held === 1,
    owesNoResults: eventRow.owes_no_results === 1,
  };
}

const DISCIPLINE_CATEGORY_PRIORITY: Record<string, number> = {
  net: 1,
  freestyle: 2,
  golf: 3,
  sideline: 4,
};

// Priority 1: Open / Pro (word boundary for 'pro' to avoid "impromptu", "program")
// Priority 2: Men unqualified (top-level men's division)
// Priority 3: Women unqualified (top-level women's division)
// Priority 4: Masters
// Priority 5: names containing Advanced / Amateur / Ultra (legacy brackets)
// Priority 6: Intermediate (many spelling variants and abbreviations)
// Priority 7: Novice / Beginner / Junior
// Priority 8: Unmatched (last)
const DIVISION_PRIORITY_RULES: Array<{ patterns: Array<string | RegExp>; priority: number }> = [
  { patterns: ['open', /\bpro\b/], priority: 1 },
  { patterns: ['master'], priority: 4 },
  { patterns: ['advanc', 'amateur', 'ultra'], priority: 5 },
  { patterns: ['interm', 'inter ', 'int '], priority: 6 },
  { patterns: ['novice', 'beginner', 'junior', 'novato'], priority: 7 },
];

// Women must be checked before men: 'wo-MEN' contains the men markers as a substring.
// Gendered names with no division qualifier are the top-level division for that gender.
const WOMEN_MARKERS = ['women', 'woman', 'ladies', 'girl'];
const MEN_MARKERS = ["men's", 'mens', ' men', "man's", 'gents'];

// An aggregate standing ranks competitors over the event's contests, so it follows
// every contested event_disciplines row, including one whose discipline is unrecognised (5).
const AGGREGATE_STANDING_PRIORITY = 6;

function disciplineSortKey(category: string | null, name: string | null, isAggregateStanding: boolean): [number, number, string] {
  const catPriority = isAggregateStanding
    ? AGGREGATE_STANDING_PRIORITY
    : DISCIPLINE_CATEGORY_PRIORITY[category ?? ''] ?? 5;
  const lower = (name ?? '').toLowerCase();
  let divPriority = 8; // unmatched = last
  for (const rule of DIVISION_PRIORITY_RULES) {
    if (rule.patterns.some((p) => (typeof p === 'string' ? lower.includes(p) : p.test(lower)))) {
      divPriority = rule.priority;
      break;
    }
  }
  if (divPriority === 8) {
    if (WOMEN_MARKERS.some((m) => lower.includes(m))) divPriority = 3;
    else if (MEN_MARKERS.some((m) => lower.includes(m))) divPriority = 2;
  }
  return [catPriority, divPriority, name ?? ''];
}

function groupPublicResultRows(viewer: PersonLinkViewer, resultRows: PublicEventResultRow[]): PublicResultSection[] {
  type MutablePlacement = {
    placement: number;
    medalClass: string;
    scoreText: string | null;
    participants: PublicEventResultParticipant[];
  };

  type MutableSection = {
    disciplineId: string | null;
    disciplineName: string | null;
    disciplineCategory: string | null;
    teamType: string | null;
    isAggregateStanding: boolean;
    placements: MutablePlacement[];
    placementsByResultEntryId: Map<string, MutablePlacement>;
  };

  const sections: MutableSection[] = [];
  const sectionsByKey = new Map<string, MutableSection>();

  for (const row of resultRows) {
    const sectionKey = [
      row.discipline_id ?? '',
      row.discipline_name ?? '',
      row.discipline_category ?? '',
      row.team_type ?? '',
    ].join('|');

    let section = sectionsByKey.get(sectionKey);
    if (!section) {
      section = {
        disciplineId: row.discipline_id,
        disciplineName: row.discipline_name,
        disciplineCategory: row.discipline_category,
        teamType: row.team_type,
        isAggregateStanding: row.discipline_is_aggregate_standing === 1,
        placements: [],
        placementsByResultEntryId: new Map<string, MutablePlacement>(),
      };
      sectionsByKey.set(sectionKey, section);
      sections.push(section);
    }

    let placement = section.placementsByResultEntryId.get(row.result_entry_id);
    if (!placement) {
      placement = {
        placement: row.placement,
        medalClass: medalClass(row.placement),
        scoreText: row.score_text,
        participants: [],
      };
      section.placementsByResultEntryId.set(row.result_entry_id, placement);
      section.placements.push(placement);
    }

    const participantHref = personHref(viewer, {
      memberSlug: row.participant_member_slug,
      memberIsHonoree: row.participant_is_honoree,
      personId: row.participant_historical_person_id,
      personHasPublicPage: row.participant_has_public_page,
    });

    placement.participants.push({
      participantDisplayName: row.participant_display_name,
      participantOrder: row.participant_order,
      participantHref,
      amateurLabel: row.participant_is_amateur === 1 ? 'Amateur' : null,
    });
  }

  const mapped = sections.map((section) => ({
    disciplineId: section.disciplineId,
    disciplineName: section.disciplineName,
    disciplineCategory: section.disciplineCategory,
    teamType: section.teamType,
    isAggregateStanding: section.isAggregateStanding,
    placements: section.placements,
  }));

  mapped.sort((a, b) => {
    const [aCat, aDiv, aName] = disciplineSortKey(a.disciplineCategory, a.disciplineName, a.isAggregateStanding);
    const [bCat, bDiv, bName] = disciplineSortKey(b.disciplineCategory, b.disciplineName, b.isAggregateStanding);
    return aCat - bCat || aDiv - bDiv || aName.localeCompare(bName);
  });

  return mapped;
}

/**
 * Whether the featured event card still describes something ahead of, or
 * currently happening on, the given day. Exported for unit testing.
 *
 * The card is hand-authored ahead of its event and reads in the future tense,
 * which stops being true the day after the event ends. Comparing calendar days
 * rather than instants puts the boundary on the end date itself, so an event
 * still features on its final day and stops the following morning.
 */
export function isFeaturedPromoCurrent(endDate: string, nowIso: string): boolean {
  return nowIso.slice(0, 10) <= endDate;
}


function toPublicEventPage(
  viewer: PersonLinkViewer,
  eventRow: PublicEventDetailRow,
  disciplineRows: PublicEventDisciplineRow[],
  resultRows: PublicEventResultRow[],
  media: EntityMediaBlock | null,
): PublicEventPage {
  const resultSections = groupPublicResultRows(viewer, resultRows);
  const hasResults = resultSections.length > 0;
  const placementCount = resultSections.reduce(
    (sum, section) => sum + section.placements.length,
    0,
  );
  // The notice this turns on speaks of imported history, which no upload wrote;
  // results an organizer uploaded are what they published, however few.
  const isImported = resultRows.every((r) => r.results_upload_id === null);
  const isSparse = hasResults && isImported && (disciplineRows.length < 3 || placementCount < 10);

  return {
    event: toPublicEvent(eventRow),
    disciplines: disciplineRows.map(toPublicEventDiscipline).sort((a, b) => {
      const [aCat, aDiv, aName] = disciplineSortKey(a.disciplineCategory, a.name, a.isAggregateStanding);
      const [bCat, bDiv, bName] = disciplineSortKey(b.disciplineCategory, b.name, b.isAggregateStanding);
      return aCat - bCat || aDiv - bDiv || aName.localeCompare(bName);
    }),
    hasResults,
    isSparse,
    primarySection: hasResults ? 'results' : 'details',
    resultSections,
    hashtag: {
      display: eventRow.tag_display,
      galleryHref: media ? media.galleryHref : null,
    },
    media,
  };
}

// ── Organizer surfaces: shapes and rules ────────────────────────────────────

const ORGANIZER_CAP = 5;
const EVENT_TITLE_MAX = 150;
const EVENT_DESCRIPTION_MAX = 5000;

function newId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 24);
}

/** The event form as typed: every field a string, as the browser sends it. */
export interface EventFormValues {
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  /** Local to the event: the first day's start and the last day's end. */
  startTime: string;
  endTime: string;
  timeZone: string;
  city: string;
  region: string;
  country: string;
  registrationDeadline: string;
  tshirtSizeCollected: boolean;
  attendeeRegistrationOpen: boolean;
  /** Creation only: the hashtag's slug, after `#event_{year}_`. */
  slug: string;
  /** Creation only: 'free' or 'sanctioned'. */
  eventType: string;
  /** Creation only: the creator ticked the World Footbag Championships, so the hashtag takes the Worlds form. */
  isWorlds: boolean;
  competitorFee: string;
  spectatorFee: string;
  /** An administrator's correction only: the host club's id, blank for none. */
  hostClubId: string;
}

/** An event's host: the club it names, or the old club record an imported event names. */
export interface EventHostRow {
  host_club_id: string | null;
  host_club_name: string | null;
  host_legacy_club_candidate_id: string | null;
  old_record_name: string | null;
}

/** A club an administrator can name as an event's host. */
export interface HostClubRow { id: string; name: string; city: string; country: string; status: string }

export function emptyEventForm(): EventFormValues {
  return {
    title: '', description: '', startDate: '', endDate: '', startTime: '', endTime: '', timeZone: '', city: '', region: '', country: '',
    registrationDeadline: '', tshirtSizeCollected: false, attendeeRegistrationOpen: false,
    slug: '', eventType: 'free', isWorlds: false,
    competitorFee: '', spectatorFee: '', hostClubId: '',
  };
}

interface SelectOption { value: string; label: string; selected: boolean }

/** Which creation form: free or sanctioned is fixed at creation, so each has its own page. */
export type CreateEventKind = 'free' | 'sanctioned';

/** The page that asks which kind of event to create before any form. */
export interface CreateEventChoiceContent {
  freeHref: string;
  /** Null below Tier 2, where `sanctionedTierNote` says why. */
  sanctionedHref: string | null;
  sanctionedTierNote: string | null;
  guidelinesHref: string;
}

export interface CreateEventContent {
  formAction: string;
  cancelHref: string;
  values: EventFormValues;
  fieldErrors: Record<string, string>;
  errorMessage: string | null;
  errorTone: 'no' | 'info';
  /** The sanctioned form: fees, the Worlds tick, the registration options and the steps to sanction. */
  isSanctionedForm: boolean;
  countryOptions: SelectOption[];
  timeZoneOptions: SelectOption[];
  guidelinesHref: string;
  /** The fixed part of the hashtag, `#event_{year}_`, the year from the first day once given. */
  slugPrefix: string;
  /** The box shown while the creator's email is hidden. */
  contactConsent: ContactConsentView | null;
}

export type CreateEventResult =
  | { branch: 'created'; eventKey: string; state: CreatedEventState }
  /** `state` is what the first submit reported, whatever has become of the event since. */
  | { branch: 'own_repeat'; eventKey: string; state: CreatedEventState }
  | { branch: 'tag_conflict'; tagNormalized: string; suggestion: string | null }
  /** The typed slug folds to a different token; nothing is created. */
  | { branch: 'slug_folded'; slug: string };

export interface DivisionInput {
  /** Set when changing an existing division; its game is kept. */
  divisionId?: string;
  gameId: string;
  customName: string;
  customDiscipline: string;
  teamType: string;
  gender: string;
  divisionClass: string;
  offersPrizeMoney: boolean;
}

interface ChoiceView { value: string; label: string; checked: boolean }

export interface DivisionPartsStep {
  action: string;
  cancelHref: string;
  gameName: string;
  divisionId: string | null;
  gameId: string;
  customName: string;
  customDiscipline: string;
  teamTypes: ChoiceView[];
  genders: ChoiceView[];
  classes: ChoiceView[];
  offersPrizeMoney: boolean;
  submitLabel: string;
}

export interface ManageEventContent {
  notice: OutcomeNoticeView | null;
  eventTitle: string;
  statusLabel: string;
  typeLabel: string;
  hashtag: string;
  publicHref: string | null;
  /** Not public now but still may be; a canceled event never will be. */
  isNotYetPublic: boolean;
  /** False on a canceled event, whose record is fixed; a completed one's details and organizers still change. */
  canEdit: boolean;
  /** Its competitions can change: false on a canceled event, and on a completed one, whose results rest on them. */
  canChange: boolean;
  /** The competitions section, left out where there are none and none can be added. */
  showCompetitions: boolean;
  detailsAction: string;
  detailsMessage: string | null;
  fieldErrors: Record<string, string>;
  values: EventFormValues;
  countryOptions: SelectOption[];
  timeZoneOptions: SelectOption[];
  showFees: boolean;
  canEditFees: boolean;
  divisions: Array<{
    id: string; name: string; prizeLabel: string | null; isLocked: boolean;
    editHref: string; removeAction: string;
  }>;
  gameGroups: Array<{ label: string; options: SelectOption[] }>;
  /** The game chosen is one the list does not carry. */
  isCustomGame: boolean;
  chooseGameAction: string;
  customGameName: string;
  disciplineOptions: SelectOption[];
  partsStep: DivisionPartsStep | null;
  organizers: Array<{
    name: string; memberId: string; profileHref: string; addedOn: string;
    isSelf: boolean; canRemove: boolean; removeAction: string;
  }>;
  organizerCap: number;
  addOrganizerAction: string;
  addOrganizerFormId: string;
  /** The picker whose row button adds the member; null once the event has its most organizers. */
  organizerPicker: MemberPickerView | null;
  stepDownAction: string | null;
  /** The online-registration switch, while the event is open for registration. */
  onlineRegistration: {
    statusLabel: string;
    action: string;
    /** The value the button posts: 'closed' to stop, 'open' to resume. */
    setTo: 'open' | 'closed';
    buttonLabel: string;
  } | null;
  /** The sanction section, on an event created on the sanctioned path. */
  sanction: {
    statusLine: string;
    /** The request form, while the event is a draft whose request is not in. */
    requestHref: string | null;
    /** Said instead of the button to an organizer below Tier 2. */
    tierNote: string | null;
  } | null;
  /** Results and attendance, once the event has opened for registration. */
  results: {
    statusLine: string;
    badge: string | null;
    /** The upload page, from the event's last day. */
    uploadHref: string | null;
    attendanceHref: string | null;
    /** The "Event Not Held" confirm page, for an unsanctioned event that has ended with nothing uploaded. */
    notHeldHref: string | null;
    /** For a sanctioned event that has ended and not yet sent its after-event summary. */
    summaryLine: string | null;
    summaryHref: string | null;
  } | null;
  /**
   * The participant tools, once the event has opened for registration. A
   * canceled event keeps the two that only read its record.
   */
  participants: {
    participantsHref: string;
    summaryHref: string;
    /** The tools for an event going ahead; null once it is canceled. */
    running: { emailHref: string; checkInHref: string } | null;
  } | null;
  /** The emails sent to a canceled event's participants, when there are any. */
  sentEmailsHref: string | null;
  /** The irreversible close, while registration is open. */
  closeRegistrationAction: string | null;
  /** Cancel or delete, offered only where the act is allowed. */
  cancelEventAction: string | null;
  deleteEventAction: string | null;
  /** Why the event takes no further changes, on a canceled or completed event. */
  terminalNote: string | null;
  /** The event's cover photo and its controls. */
  coverPhoto: CoverPhotoSection;
}

/** The sanction request form as typed: every field a string, as the browser sends it. */
export interface SanctionFormValues {
  attest: boolean;
  deviates: string;
  deviations: string;
  prizeMoney: string;
  prizeTotal: string;
  prizeCurrency: string;
  entryFeeIncludes: string;
  frequency: string;
  yearsHeld: string;
  expectedPlayers: string;
  expectedSpectators: string;
  permits: string;
  insurance: string;
  justification: string;
}

export interface SanctionRequestContent {
  eventTitle: string;
  formAction: string;
  cancelHref: string;
  guidelinesHref: string;
  values: SanctionFormValues;
  fieldErrors: Record<string, string>;
  errorMessage: string | null;
  /** The reason the last request was rejected, shown while revising it. */
  rejectionReason: string | null;
  divisions: Array<{ name: string; prizeLabel: string | null }>;
  /** The missing Women's or Intermediate divisions, warned of before submitting. */
  divisionWarning: string | null;
  showJustification: boolean;
  deviatesOptions: ChoiceView[];
  prizeOptions: ChoiceView[];
  frequencyOptions: ChoiceView[];
  permitOptions: ChoiceView[];
  insuranceOptions: ChoiceView[];
}

export type SanctionRequestPageResult =
  | { branch: 'form'; page: PageViewModel<SanctionRequestContent> }
  /** Nothing to request: the event's request is in or decided. */
  | { branch: 'closed'; text: string };

export type SanctionSubmitResult =
  | { branch: 'submitted' }
  /** This organizer's own request, submitted again with the same answers. */
  | { branch: 'own_repeat' }
  /** The request is already in, or the event is already sanctioned. */
  | { branch: 'already_held'; text: string };

/** `memberNotified`: whether the decision queued an email to at least one organizer. */
export type SanctionDecisionResult =
  | { status: 'approved' | 'rejected'; memberNotified: boolean }
  /** This administrator's own decision, submitted again: what the first submit left. */
  | { status: 'own_repeat'; memberNotified: boolean }
  /** Another decision already settled it. */
  | { status: 'item_closed' };

/** The full request as the reviewing administrator reads it on the queue item. */
/** An organizer's request to excuse a division, as the deciding administrator reads it. */
export interface ResultsExceptionEvidence {
  title: string;
  facts: Array<{ label: string; value: string }>;
}

/** `memberNotified`: whether the decision queued an email to at least one organizer. */
export type ResultsExceptionDecisionResult =
  | { status: 'granted' | 'declined'; memberNotified: boolean }
  /** This administrator's own decision, submitted again: what the first submit left. */
  | { status: 'own_repeat'; memberNotified: boolean }
  /** Another decision already settled it. */
  | { status: 'item_closed' };

/** The form asking IFPA to excuse a division with no results. */
export interface ResultsExceptionContent {
  eventTitle: string;
  formAction: string;
  cancelHref: string;
  legend: string;
  divisions: Array<{ id: string; name: string; inputId: string; checked: boolean }>;
  reason: string;
  reasonMaxLength: number;
  errorMessage: string | null;
}

export interface SanctionReviewEvidence {
  eventTitle: string;
  facts: Array<{ label: string; value: string }>;
  organizers: Array<{
    name: string; profileHref: string; email: string | null;
    /** Every other event this organizer runs or ran, newest first. */
    history: Array<{ title: string; dates: string; statusLabel: string; sanctionedLabel: string | null }>;
  }>;
  deviations: string | null;
  divisions: Array<{ name: string; parts: string; prizeLabel: string | null }>;
  hasDivisions: boolean;
  divisionFlag: string | null;
}

export interface SanctionAwardContent {
  events: Array<{
    eventId: string; title: string; dates: string; location: string; action: string;
    /** Why the award just sent from this card was refused, and what was typed. */
    errorMessage: string | null;
    citation: string;
  }>;
  hasEvents: boolean;
  emptyMessage: string;
  notice: OutcomeNoticeView | null;
  /** A refusal for an event no longer in the list. */
  errorMessage: string | null;
}

export interface EventConfirmContent {
  caution: string;
  action: string;
  buttonLabel: string;
  cancelHref: string;
  hiddenMemberId: string | null;
  /** The typed reason an act whose motive the audit trail needs asks for. */
  reasonField: { label: string; value: string; error: string | null } | null;
}

/** Who cancels: one of the event's organizers, or an administrator on any event. */
export type EventActor = { kind: 'organizer' | 'admin'; memberId: string };

export type CancelEventResult =
  | { branch: 'needs_confirmation'; eventTitle: string; registrantCount: number; hasPaid: boolean }
  | { branch: 'canceled' | 'own_repeat' | 'already_held'; eventTitle: string; notified: number };

export type CancelRegistrationResult =
  | { branch: 'needs_confirmation'; eventTitle: string; memberName: string; isPaid: boolean }
  | { branch: 'canceled' | 'own_repeat' | 'already_held'; eventTitle: string; memberName: string };

export type DeleteEventResult =
  | { branch: 'needs_confirmation'; eventTitle: string }
  | { branch: 'deleted' | 'already_held' };

export interface ParticipantEntryView {
  divisionName: string;
  partner: string | null;
  amateurLabel: string | null;
}

export interface ParticipantRowView {
  registrationId: string;
  name: string;
  profileHref: string;
  registeredOn: string;
  statusLabel: string;
  typeLabel: string;
  tierLabel: string;
  activePlayerLabel: string;
  location: string;
  email: string | null;
  paymentLabel: string | null;
  tshirtSize: string | null;
  entries: ParticipantEntryView[];
  cancelAction: string | null;
  /** "Attended" once marked; null until then. */
  attendedLabel: string | null;
  /** True for a confirmed registration the organizers can still mark attended. */
  canMarkAttended: boolean;
}

/** One confirmed entry in a division group of the participant list. */
export interface DivisionEntryRowView {
  registrationId: string;
  entrantName: string;
  entrantHref: string;
  partnerName: string | null;
  /** A doubles entry naming no partner, which the results preview flags. */
  noPartner: boolean;
  /** A doubles entry whose partner has not named it back; the preview flags it too. */
  pairingFlag: string | null;
  /** Which of the two the flag says: the partner has not named it back, or named someone else. */
  pairingKind: 'unconfirmed' | 'named_other' | null;
  paymentLabel: string;
  /** The entry's edit page while any division is open to corrections; null after. */
  editHref: string | null;
}

/** A division's confirmed entries, with their count. */
export interface DivisionGroupView {
  name: string;
  confirmedCount: number;
  isDoubles: boolean;
  /** Doubles entries that can still be corrected, so an unpaired one is flagged. */
  pairsOpen: boolean;
  rows: DivisionEntryRowView[];
}

/** What an Add Entrant or Edit Entry form posts, every field as typed. */
export interface EntryInput {
  /** The entrant chosen from the member search; read on Add Entrant only. */
  memberId: string;
  divisionIds: string[];
  /** The partner chosen for each doubles division, by member id; empty while none is. */
  partners: Array<{ divisionId: string; memberId: string }>;
  /** The divisions ticked as entered as an Amateur; read where prize money is offered. */
  amateurIds: string[];
  paidAtEvent: boolean;
}

export interface EntryDivisionView {
  id: string;
  name: string;
  checked: boolean;
  /** The Amateur box, on an open division that offers prize money; null otherwise. */
  amateur: { checked: boolean } | null;
  /** The partner search, on an open doubles division; null otherwise. */
  partnerPicker: MemberPickerView | null;
  /** Set on a division that has results: the entry it holds is shown and cannot change. */
  closed: { label: string; partnerId: string; partnerText: string | null } | null;
}

/** The Add Entrant and Edit Entry form, for an organizer or an administrator. */
export interface EntryFormContent {
  formId: string;
  formAction: string;
  cancelHref: string;
  eventTitle: string;
  eventDates: string;
  /** The entrant search, on Add Entrant; null on Edit Entry, which names the entrant. */
  entrantPicker: MemberPickerView | null;
  entrantName: string | null;
  divisions: EntryDivisionView[];
  hasDivisions: boolean;
  /** Offered only when the event has fees. */
  paidAtEvent: { checked: boolean } | null;
  /** An administrator's optional reason, carrying what was typed; null for an organizer. */
  reasonField: { value: string } | null;
  errorMessage: string | null;
  /** Where to go next, beside a refusal to add a member already registered. */
  errorLink: { label: string; href: string } | null;
  submitLabel: string;
  /** Removing the entry goes through the registration's cancellation; organizers only, before the event is completed. */
  cancelRegistrationAction: string | null;
}

/** An Add Entrant or Edit Entry form, as the controller hands it back after a refusal or a picker step. */
export interface EntryFormState {
  input: EntryInput;
  message: string | null;
  link?: { label: string; href: string } | null;
  reason?: string;
}

type EntryChanges = Array<{ label: string; before: string; after: string }>;

export type AddEntrantResult =
  | { branch: 'needs_confirmation'; memberName: string; eventTitle: string; changes: EntryChanges }
  | { branch: 'added' | 'own_repeat' | 'already_held'; memberName: string; registrationId: string; divisionNames: string[] }
  | {
    branch: 'already_registered';
    /** Which registration stands: only a confirmed competitor's has an entry to edit. */
    standing: 'competitor' | 'spectator' | 'awaiting_payment';
    message: string;
    /** Where the message sends the reader; null where nothing can be done there. */
    link: { label: string; href: string } | null;
  };

export type CorrectEntryResult =
  | { branch: 'needs_confirmation'; memberName: string; eventTitle: string; changes: EntryChanges }
  | { branch: 'corrected' | 'own_repeat' | 'already_held'; memberName: string; registrationId: string; whatChanged: string };

export interface ParticipantsContent {
  notice: OutcomeNoticeView | null;
  /** The entry the notice reports on, as an Edit Entry link beside it; null otherwise. */
  noticeEditHref: string | null;
  /** Add Entrant, while any division is open to corrections; null after. */
  addEntrantHref: string | null;
  divisionGroups: DivisionGroupView[];
  hasDivisionGroups: boolean;
  eventTitle: string;
  confirmedCount: number;
  pendingCount: number;
  /** The form action marking attendance, once the event's last day has come; null before. */
  attendanceAction: string | null;
  showPayment: boolean;
  showTshirt: boolean;
  sortLinks: Array<{ label: string; href: string; isActive: boolean }>;
  rows: ParticipantRowView[];
  hasRows: boolean;
  csvHref: string;
  checkInByNameHref: string;
  checkInByTypeHref: string;
  summaryHref: string;
  /** Null once the event is canceled, when participant email is closed for good. */
  emailHref: string | null;
  manageHref: string;
}

/** What an event owes after it ends, and whether the badge shows. */
export interface EventObligations {
  /** The day after the event's last day has come. */
  ended: boolean;
  isSanctioned: boolean;
  resultsOwed: boolean;
  summaryOwed: boolean;
  /** The last day of the twenty days after the event's last day. */
  deadline: string;
  /** Past the deadline: the twentieth day after the last day has gone by. */
  overdue: boolean;
  /** "Sanctioning requirements not met", shown to its organizers only: a sanctioned event past its deadline with no results. */
  showBadge: boolean;
}

export interface ResultsPreviewView {
  /** The file's text, carried to the next step so nothing is stored between them. */
  text: string;
  filename: string;
  fileErrors: string[];
  problems: string[];
  hasProblems: boolean;
  groups: Array<{
    name: string;
    /** "Not advertised: Net", for a division the event did not carry. */
    newLabel: string | null;
    rows: Array<{
      place: number;
      tieLabel: string | null;
      competitors: Array<{ name: string; matchLabel: string; isMatched: boolean; isAccepted: boolean }>;
      score: string | null;
    }>;
  }>;
  ties: Array<{ field: string; value: string; label: string; checked: boolean }>;
  contested: Array<{ field: string; value: string; label: string; checked: boolean }>;
  /** One checkbox per competitor matching no confirmed registration, ticked only from a posted decision. */
  unmatched: Array<{ field: string; value: string; label: string; checked: boolean }>;
  unmatchedIntro: string;
  /** One checkbox per doubles pair whose registrations do not name each other, ticked only from a posted decision. */
  unpaired: Array<{ field: string; value: string; label: string; checked: boolean }>;
  unpairedIntro: string;
  /** One checkbox per competitor placed more than once in one competition, ticked only from a posted decision. */
  repeated: Array<{ field: string; value: string; label: string; checked: boolean }>;
  /** One checkbox per run of places nobody holds, ticked only from a posted decision. */
  missingPlaces: Array<{ field: string; value: string; label: string; checked: boolean }>;
  /** The participant list, where a flagged name or pair is corrected before it is accepted; null when none is flagged. */
  correctRegistrationsHref: string | null;
  missingDivisionsText: string | null;
  /** How many placings the file held and its name, the count agreeing with its noun. */
  rowCountText: string;
  committable: boolean;
}

export interface ResultsUploadContent {
  notice: OutcomeNoticeView | null;
  errorMessage: string | null;
  eventTitle: string;
  badge: string | null;
  /** Why results cannot be uploaded yet; null once they can. */
  notYetText: string | null;
  canUpload: boolean;
  /** False where the refusal above already gives the reason the section would. */
  showsUploadSection: boolean;
  hasResults: boolean;
  previewAction: string;
  commitAction: string;
  templateHref: string;
  eventHref: string;
  /** Null on a canceled event, where nobody attended. */
  attendanceHref: string | null;
  maxSizeText: string;
  preview: ResultsPreviewView | null;
  /** A sanctioned event's divisions still owing results, named; null when none is. */
  missingDivisionsNotice: string | null;
  /** The exception request form, while a missing division has no request waiting. */
  exceptionHref: string | null;
}

export interface AttendanceContent {
  notice: OutcomeNoticeView | null;
  eventTitle: string;
  /** False on a canceled event, where nobody is marked. */
  canMark: boolean;
  /** Why nobody can be marked at a canceled event, unless the notice already says it. */
  canceledText: string | null;
  markAction: string;
  /** Confirmed registrations not yet marked attended, to tick. */
  unmarked: Array<{ registrationId: string; name: string; field: string; tierLabel: string }>;
  marked: Array<{ name: string; markedOn: string }>;
  hasUnmarked: boolean;
  hasMarked: boolean;
  participantsHref: string;
}

export interface RegistrationSummaryContent {
  eventTitle: string;
  confirmedCount: number;
  pendingCount: number;
  byType: Array<{ label: string; count: number }>;
  /** Confirmed registrations entering each competition category. */
  byCategory: Array<{ label: string; count: number }>;
  byDivision: Array<{ name: string; count: number }>;
  hasDivisions: boolean;
  payments: Array<{ label: string; count: number; amount: string }>;
  hasPayments: boolean;
  timeline: Array<{ day: string; count: number }>;
  hasTimeline: boolean;
  tshirts: Array<{ size: string; count: number }> | null;
  /** The organizers' participant list; null on the administrator's view. */
  participantsHref: string | null;
}

export interface EmailParticipantsContent {
  notice: OutcomeNoticeView | null;
  eventTitle: string;
  /** The event was canceled: no form, only the reason and the sent emails. */
  isClosed: boolean;
  formAction: string;
  values: { subject: string; bodyText: string; sendToken: string };
  fieldErrors: Record<string, string>;
  errorMessage: string | null;
  recipientCount: number;
  /** Set once the organizer asks to preview: the message as it will go out. */
  preview: { subject: string; bodyText: string } | null;
  /** Why no email can be sent today, in place of the form's send button. */
  sendBlockedText: string | null;
  sent: Array<{ subject: string; bodyText: string; sentOn: string; senderName: string; recipientCount: number }>;
  hasSent: boolean;
  participantsHref: string;
}

export type EmailParticipantsResult =
  | { branch: 'sent' | 'own_repeat'; recipients: number }
  /** Nothing was sent: nobody is confirmed, or none of those confirmed can receive email. */
  | { branch: 'no_recipients'; confirmed: number };

interface EventRow {
  id: string;
  title: string;
  description: string;
  start_date: string;
  end_date: string;
  start_time: string | null;
  end_time: string | null;
  time_zone: string | null;
  city: string;
  region: string | null;
  country: string;
  registration_deadline: string | null;
  is_tshirt_size_collected: number;
  is_attendee_registration_open: number;
  status: string;
  registration_status: string;
  sanction_status: string;
  payment_enabled: number;
  currency: string;
  competitor_fee_cents: number | null;
  attendee_fee_cents: number | null;
  sanction_requested_by_member_id: string | null;
  sanction_decision_reason: string | null;
  sanction_justification: string | null;
  sanction_deviations: string | null;
  sanction_entry_fee_includes: string | null;
  sanction_event_frequency: string | null;
  sanction_years_held: string | null;
  sanction_expected_players: number | null;
  sanction_expected_spectators: number | null;
  sanction_permits: string | null;
  sanction_insurance: string | null;
  prize_money_total_cents: number | null;
  prize_money_currency: string | null;
  cancel_reason: string | null;
  /** When the event first opened for registration, if it has. */
  reg_opened_at: string | null;
  tag_normalized: string;
}

interface DivisionRow {
  id: string;
  name: string;
  discipline_category: string | null;
  game_id: string | null;
  custom_game_name: string | null;
  team_type: string;
  gender_eligibility: string | null;
  division_class: string | null;
  offers_prize_money: number;
  sort_order: number;
  confirmed_count: number;
}

/** What a removed division held, kept on its audit entry. */
const DIVISION_COLUMNS = [
  'name', 'discipline_category', 'game_id', 'custom_game_name', 'team_type',
  'gender_eligibility', 'division_class', 'offers_prize_money', 'sort_order',
] as const;

/** The sanction answers, as the event row stores them. */
const SANCTION_COLUMNS = [
  'sanction_justification', 'sanction_deviations', 'sanction_entry_fee_includes', 'sanction_event_frequency',
  'sanction_years_held', 'sanction_expected_players', 'sanction_expected_spectators', 'sanction_permits',
  'sanction_insurance', 'prize_money_total_cents', 'prize_money_currency',
] as const;

/** What a deleted event held, kept on its audit entry. */
const EVENT_COLUMNS = [
  'title', 'description', 'start_date', 'end_date', 'start_time', 'end_time', 'time_zone', 'city', 'region',
  'country', 'registration_deadline', 'is_tshirt_size_collected', 'is_attendee_registration_open', 'status',
  'registration_status', 'sanction_status', 'payment_enabled', 'currency', 'competitor_fee_cents',
  'attendee_fee_cents', 'sanction_decision_reason', ...SANCTION_COLUMNS, 'cancel_reason', 'reg_opened_at',
] as const;

interface GameRow {
  id: string;
  discipline_category: string;
  name: string;
  allows_singles: number;
  allows_doubles: number;
  allows_open: number;
  allows_women: number;
  allows_mixed: number;
  allows_novice: number;
  allows_intermediate: number;
  allows_open_class: number;
  allows_masters: number;
}

const DISCIPLINE_OPTIONS: Array<{ value: string; label: string }> = sportOptions(CURRENT_SPORTS);

// The event page names every category a division can carry, a past event's
// sideline divisions included, which the division form does not offer.

/**
 * The event's divisions grouped by competition category, each group in the
 * order its first division appears, so a visitor reads how many are entered
 * in each category and division. Standings, which rank over the contests,
 * form one unnamed group after every contest, whatever category they carry.
 */
export function groupDisciplinesByCategory(disciplines: PublicEventDiscipline[]): PublicDisciplineGroup[] {
  const groups = new Map<string, PublicDisciplineGroup>();
  const standings: PublicEventDiscipline[] = [];
  for (const d of disciplines) {
    if (d.isAggregateStanding) { standings.push(d); continue; }
    const key = d.disciplineCategory ?? '';
    let group = groups.get(key);
    if (!group) {
      group = { label: d.disciplineCategory ? sportLabel(d.disciplineCategory) : null, disciplines: [] };
      groups.set(key, group);
    }
    group.disciplines.push(d);
  }
  const ordered = [...groups.values()];
  if (standings.length > 0) ordered.push({ label: null, disciplines: standings });
  return ordered;
}

const TEAM_TYPES = [
  { value: 'singles', label: 'Singles', flag: 'allows_singles' },
  { value: 'doubles', label: 'Doubles', flag: 'allows_doubles' },
] as const;

// The entry size of a historical team contest of more than two players. Only
// the historical load writes it, so no organizer is offered it; an
// administrator correcting a division that already carries it may keep it.
const HISTORICAL_TEAM = { value: 'team', label: 'Team' } as const;

const GENDERS = [
  { value: 'open', label: 'Open', flag: 'allows_open' },
  { value: 'women', label: "Women's", flag: 'allows_women' },
  { value: 'mixed', label: 'Mixed (doubles only)', flag: 'allows_mixed' },
] as const;

const CLASSES = [
  { value: 'open', label: 'Open', flag: 'allows_open_class' },
  { value: 'intermediate', label: 'Intermediate', flag: 'allows_intermediate' },
  { value: 'novice', label: 'Novice', flag: 'allows_novice' },
  { value: 'masters', label: 'Masters', flag: 'allows_masters' },
] as const;

type PartFlag = typeof TEAM_TYPES[number]['flag'] | typeof GENDERS[number]['flag'] | typeof CLASSES[number]['flag'];

/**
 * A division's display name from its parts: class, then gender (left out when
 * open), then entry size, then game, as in "Intermediate Women's Singles Net".
 * The game prints without the word "Footbag" ("Footbag Net" is "Net", "Footbag
 * Golf" is "Golf"), so a new division carries the same name as the historical
 * category of that competition. Exported for unit testing.
 */
export function divisionName(divisionClass: string, gender: string, teamType: string, gameName: string): string {
  const classLabel = CLASSES.find((c) => c.value === divisionClass)?.label ?? divisionClass;
  const genderLabel = gender === 'women' ? "Women's" : gender === 'mixed' ? 'Mixed' : '';
  const sizeLabel = teamType === 'doubles' ? 'Doubles' : teamType === HISTORICAL_TEAM.value ? HISTORICAL_TEAM.label : 'Singles';
  const gameLabel = gameName.replace(/^Footbag\s+/, '');
  return [classLabel, genderLabel, sizeLabel, gameLabel].filter((p) => p !== '').join(' ');
}

/**
 * The hashtag slug suggested from an event's title: folded by the one rule, with
 * a standalone year equal to the event's own dropped, since the hashtag already
 * carries it. An event the creator marks as the World Footbag Championships
 * takes the standard short form instead, worlds and the host country folded by
 * the same rule (worlds_japan), or plain worlds until a country is chosen. A
 * title holding letters with no a to z form suggests nothing, so the creator
 * types a hashtag instead of getting one made from part of the title.
 * Exported for unit testing; the event creation script applies the same rule in
 * the browser.
 */
export function suggestEventSlug(title: string, year: string, country = '', isWorlds = false): string {
  if (isWorlds) return ['worlds', slugifyForTag(country)].filter((p) => p !== '').join('_');
  if (hasUnconvertibleLetters(title)) return '';
  return slugifyForTag(title).split('_').filter((part) => part !== '' && part !== year).join('_');
}

/**
 * The refusal for a typed hashtag that breaks the Worlds standard, or null. A
 * World Footbag Championships' hashtag is worlds and then its place: the host
 * country, or the city, sanctioning body or "online" where the standard says
 * so, so only the leading worlds_ is held. Exported for unit testing.
 */
export function worldsSlugRefusal(isWorlds: boolean, slug: string): string | null {
  if (!isWorlds || /^worlds_[a-z0-9]/.test(slug)) return null;
  return 'A World Footbag Championships hashtag is worlds_ and the host country, such as worlds_japan.';
}

function collisionSuggestion(year: string, slug: string, city: string): string | null {
  const citySlug = slugifyForTag(city);
  if (!citySlug || slug.endsWith(`_${citySlug}`)) return null;
  const candidate = `#event_${year}_${slug}_${citySlug}`;
  return candidate.length <= 100 ? candidate : null;
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function centsToInput(cents: number | null): string {
  if (cents === null) return '';
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

/**
 * A free event never has a sanction; it opened when it was created. So a
 * canceled event with no sanction that never opened was a sanctioned one's draft.
 */
function isFreeEvent(event: { status: string; sanction_status: string; reg_opened_at: string | null }): boolean {
  if (event.status === 'canceled' && event.reg_opened_at === null) return false;
  return event.sanction_status === 'none' && event.status !== 'draft' && event.status !== 'pending_approval';
}

// Completed and canceled are terminal: the status, the competitions and the
// registrations no longer change here.
function isTerminal(event: { status: string }): boolean {
  return event.status === 'completed' || event.status === 'canceled';
}

// An event's organizers go on correcting its details and sharing the work after
// its results are published; only a canceled event takes neither.
function assertNotCanceled(event: { status: string }): void {
  if (event.status === 'canceled') assertManageable(event);
}

function assertManageable(event: { status: string }): void {
  if (isTerminal(event)) {
    throw new ValidationError(`This event is ${event.status === 'completed' ? 'completed' : 'canceled'}, so it can no longer be changed.`);
  }
}

// An administrator may still cancel a registration once the event is completed,
// where an organizer may not. An attendance mark comes off first there: it can
// be removed only from a confirmed registration, so canceling would strand it.
function assertRegistrationCancelable(
  actor: EventActor, event: { status: string }, reg: { display_name: string; attended_at: string | null },
): void {
  if (actor.kind !== 'admin' || event.status !== 'completed') assertManageable(event);
  else if (reg.attended_at !== null) {
    throw new ValidationError(
      `This registration was not canceled, because ${reg.display_name} is marked as attended. `
      + 'Choose Remove the Attendance Mark beside their name first, then cancel the registration.',
    );
  }
}

function eventRowToForm(event: EventRow): EventFormValues {
  return {
    title: event.title,
    description: event.description,
    startDate: event.start_date,
    endDate: event.end_date,
    startTime: event.start_time ?? '',
    endTime: event.end_time ?? '',
    timeZone: event.time_zone ?? '',
    city: event.city,
    region: event.region ?? '',
    country: event.country,
    registrationDeadline: event.registration_deadline ?? '',
    tshirtSizeCollected: event.is_tshirt_size_collected === 1,
    attendeeRegistrationOpen: event.is_attendee_registration_open === 1,
    slug: '',
    eventType: isFreeEvent(event) ? 'free' : 'sanctioned',
    isWorlds: false,
    competitorFee: centsToInput(event.competitor_fee_cents),
    spectatorFee: centsToInput(event.attendee_fee_cents),
    hostClubId: '',
  };
}

interface EventDetails {
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  startTime: string | null;
  endTime: string | null;
  timeZone: string | null;
  city: string;
  region: string | null;
  country: string;
  registrationDeadline: string | null;
  tshirtSizeCollected: boolean;
  attendeeRegistrationOpen: boolean;
  competitorFeeCents: number | null;
  attendeeFeeCents: number | null;
}

function cleanText(raw: string, shape: 'single_line' | 'multi_line', field: string, fieldErrors: Record<string, string>): string {
  const result = sanitizeUserText(raw, shape);
  if (result.status === 'invalid_encoding') {
    fieldErrors[field] = INVALID_TEXT_ENCODING_MESSAGE;
    return '';
  }
  return result.text;
}

const FEE_MAX = 999999.99;
const FEES_FIXED_MESSAGE = 'Nothing was saved, because fees are fixed once the sanction request is submitted. '
  + 'The form now shows the fixed fee: save again to keep your other changes. '
  + 'To have a fee corrected, use Contact IFPA Admin on your profile.';

// Whether a fee posted while fees are fixed asks for another than the stored
// one. The same amount written another way (20 and 20.00) is no change.
function asksForAnotherFee(raw: string, storedCents: number | null): boolean {
  const refusals: Record<string, string> = {};
  return readFee(raw, 'fee', refusals) !== storedCents || refusals.fee !== undefined;
}

// A fee is typed in the event's currency, whole or with cents; blank is none.
function readFee(raw: string, field: string, fieldErrors: Record<string, string>): number | null {
  const typed = raw.trim();
  if (typed === '') return null;
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(typed)) {
    fieldErrors[field] = /^\d+(\.\d{1,2})?$/.test(typed) && Number(typed) > FEE_MAX
      ? `Enter an amount of ${FEE_MAX} or less, or leave it blank.`
      : 'Enter an amount such as 25 or 25.50, or leave it blank.';
    return null;
  }
  const cents = Math.round(Number(typed) * 100);
  if (cents <= 0) {
    fieldErrors[field] = 'Leave the fee blank when there is none.';
    return null;
  }
  return cents;
}

/**
 * Clean and check the shared event fields, recording each refusal by field.
 * An administrator's correction passes the stored row: an imported event can
 * hold a blank city, a city or state longer than the form takes, a country the
 * list lacks or a year in place of each day, and leaving that as it is must not
 * block the correction of another field.
 */
function readEventDetails(
  values: EventFormValues, isSanctioned: boolean, fieldErrors: Record<string, string>,
  stored: { city: string; region: string | null; country: string; start_date: string; end_date: string } | null = null,
): EventDetails {
  const title = cleanText(values.title, 'single_line', 'title', fieldErrors);
  const description = cleanText(values.description, 'multi_line', 'description', fieldErrors);
  const city = cleanText(values.city, 'single_line', 'city', fieldErrors);
  const region = cleanText(values.region, 'single_line', 'region', fieldErrors);
  const submittedCountry = values.country.trim();
  const country = canonicalCountryName(submittedCountry)
    ?? (submittedCountry === stored?.country ? submittedCountry : '');

  if (!fieldErrors.title) {
    if (!title) fieldErrors.title = 'Event title is required.';
    else if (title.length > EVENT_TITLE_MAX) fieldErrors.title = `Event title must be ${EVENT_TITLE_MAX} characters or fewer.`;
  }
  if (!fieldErrors.description && description.length > EVENT_DESCRIPTION_MAX) {
    fieldErrors.description = `Description must be ${EVENT_DESCRIPTION_MAX} characters or fewer.`;
  }
  if (!fieldErrors.city && !city && stored?.city !== '') fieldErrors.city = 'City is required.';
  if (city.length > PLACE_NAME_MAX && city !== stored?.city) fieldErrors.city = CITY_TOO_LONG_MESSAGE;
  if (region.length > PLACE_NAME_MAX && region !== stored?.region) fieldErrors.region = REGION_TOO_LONG_MESSAGE;
  if (!submittedCountry) fieldErrors.country = 'Country is required.';
  else if (!country) fieldErrors.country = COUNTRY_CHOICE_MESSAGE;

  const startDate = values.startDate.trim();
  const endDate = values.endDate.trim() || startDate;
  const deadline = values.registrationDeadline.trim();
  const keepsYear = stored !== null && !isIsoDate(stored.start_date)
    && startDate === stored.start_date && endDate === stored.end_date;
  if (!keepsYear && !isIsoDate(startDate)) fieldErrors.start_date = 'Enter the first day of the event.';
  if (!keepsYear && !isIsoDate(endDate)) fieldErrors.end_date = 'Enter the last day of the event.';
  else if (isIsoDate(startDate) && endDate < startDate) fieldErrors.end_date = 'The last day cannot be before the first day.';
  if (deadline && !isIsoDate(deadline)) fieldErrors.registration_deadline = 'Enter a date, or leave it blank.';
  else if (deadline && isIsoDate(endDate) && deadline > endDate) {
    fieldErrors.registration_deadline = 'Registration has to close by the last day of the event.';
  }

  const startTime = values.startTime.trim();
  const endTime = values.endTime.trim();
  if (startTime && !isClockTime(startTime)) fieldErrors.start_time = CLOCK_TIME_MESSAGE;
  if (endTime && !isClockTime(endTime)) fieldErrors.end_time = CLOCK_TIME_MESSAGE;
  else if (startTime && endTime && startDate === endDate && endTime <= startTime) {
    fieldErrors.end_time = 'The end time must be after the start time.';
  }
  if (values.timeZone ? !isTimeZone(values.timeZone) : startTime !== '' || endTime !== '') {
    fieldErrors.time_zone = 'Choose the time zone for these times.';
  }

  // Taking any fee through the platform is what sanctioning is for, so a free
  // event carries none.
  const competitorFeeCents = isSanctioned ? readFee(values.competitorFee, 'competitor_fee', fieldErrors) : null;
  const attendeeFeeCents = isSanctioned ? readFee(values.spectatorFee, 'spectator_fee', fieldErrors) : null;

  return {
    title, description, startDate, endDate,
    startTime: startTime || null,
    endTime: endTime || null,
    timeZone: values.timeZone || null,
    city,
    region: region || null,
    country,
    registrationDeadline: deadline || null,
    tshirtSizeCollected: values.tshirtSizeCollected,
    attendeeRegistrationOpen: values.attendeeRegistrationOpen,
    competitorFeeCents,
    attendeeFeeCents,
  };
}

function gameOptionGroups(games: GameRow[], selected: string | null): Array<{ label: string; options: SelectOption[] }> {
  return DISCIPLINE_OPTIONS.map((d) => ({
    label: d.label,
    options: games
      .filter((g) => g.discipline_category === d.value)
      .map((g) => ({ value: g.id, label: g.name, selected: g.id === selected })),
  })).filter((group) => group.options.length > 0);
}

interface ResolvedGame {
  gameId: string | null;
  customName: string | null;
  discipline: string;
  gameName: string;
  /** null for a game the list does not carry, which admits every standard part. */
  game: GameRow | null;
}

function resolveDivisionGame(source: { gameId: string | null; customName: string | null; customDiscipline: string | null }): ResolvedGame {
  if (source.gameId) {
    const game = eventWrites.findGame.get(source.gameId) as GameRow | undefined;
    if (!game) throw new ValidationError('Choose a game from the list.');
    return { gameId: game.id, customName: null, discipline: game.discipline_category, gameName: game.name, game };
  }
  const result = sanitizeUserText(source.customName ?? '', 'single_line');
  const customName = result.status === 'ok' ? result.text : '';
  if (!customName) throw new ValidationError('Name the game, or choose one from the list.');
  if (customName.length > 60) throw new ValidationError('The game name must be 60 characters or fewer.');
  const discipline = DISCIPLINE_OPTIONS.find((d) => d.value === source.customDiscipline)?.value;
  if (!discipline) throw new ValidationError('Choose the sport the game belongs to.');
  return { gameId: null, customName, discipline, gameName: customName, game: null };
}

/**
 * The game of a stored competition being corrected, taken as recorded: an
 * imported one may be filed under a sport no new competition is offered, or
 * name no game, and then goes by its own name.
 */
function storedDivisionGame(division: DivisionRow): Pick<ResolvedGame, 'gameName' | 'game'> {
  return division.game_id
    ? resolveDivisionGame({ gameId: division.game_id, customName: null, customDiscipline: null })
    : { gameName: division.custom_game_name ?? division.name, game: null };
}

/** Whether a competition names a game, listed or its own, so its name is made from its parts. */
function hasGame(division: DivisionRow): boolean {
  return division.game_id !== null || division.custom_game_name !== null;
}

/** The game a new competition's form names, on the list or typed with its sport. */
function gameSourceOf(input: DivisionInput): { gameId: string | null; customName: string | null; customDiscipline: string | null } {
  return input.gameId
    ? { gameId: input.gameId, customName: null, customDiscipline: null }
    : { gameId: null, customName: input.customName, customDiscipline: input.customDiscipline };
}

/** Whether a new competition's form names a game its parts can be chosen for. */
function namesAGame(input: DivisionInput): boolean {
  try {
    resolveDivisionGame(gameSourceOf(input));
    return true;
  } catch (err) {
    if (err instanceof ValidationError) return false;
    throw err;
  }
}

function admits(game: GameRow | null, flag: PartFlag): boolean {
  return game === null || game[flag] === 1;
}

interface DivisionParts { teamType: string; gender: string; divisionClass: string; offersPrizeMoney: boolean }

/** A corrected competition's parts: a class or gender its source never gave may stay empty. */
type CorrectedDivisionParts = Omit<DivisionParts, 'gender' | 'divisionClass'> & { gender: string | null; divisionClass: string | null };

function validateDivisionParts(resolved: ResolvedGame, input: DivisionInput): DivisionParts;
function validateDivisionParts(
  resolved: Pick<ResolvedGame, 'gameName' | 'game'>, input: DivisionInput, correcting: DivisionRow,
): CorrectedDivisionParts;
function validateDivisionParts(
  resolved: Pick<ResolvedGame, 'gameName' | 'game'>, input: DivisionInput, correcting: DivisionRow | null = null,
): CorrectedDivisionParts {
  const keepsTeam = correcting?.team_type === HISTORICAL_TEAM.value && input.teamType === HISTORICAL_TEAM.value;
  const teamType = keepsTeam ? HISTORICAL_TEAM : TEAM_TYPES.find((t) => t.value === input.teamType);
  const gender = GENDERS.find((g) => g.value === input.gender);
  const divisionClass = CLASSES.find((c) => c.value === input.divisionClass);
  const keepsNoGender = correcting?.gender_eligibility === null && input.gender === '';
  const keepsNoClass = correcting?.division_class === null && input.divisionClass === '';
  if (!teamType || ('flag' in teamType && !admits(resolved.game, teamType.flag))) {
    throw new ValidationError(`Choose singles or doubles, as ${resolved.gameName} is played.`);
  }
  if (!keepsNoGender && (!gender || !admits(resolved.game, gender.flag))) {
    throw new ValidationError(`Choose who may enter, from what ${resolved.gameName} offers.`);
  }
  if (gender?.value === 'mixed' && teamType.value === 'singles') {
    throw new ValidationError('A mixed competition is played in doubles.');
  }
  if (!keepsNoClass && (!divisionClass || !admits(resolved.game, divisionClass.flag))) {
    throw new ValidationError(`Choose a player class ${resolved.gameName} offers.`);
  }
  return {
    teamType: teamType.value, gender: gender?.value ?? null, divisionClass: divisionClass?.value ?? null,
    offersPrizeMoney: input.offersPrizeMoney,
  };
}

// The division form's second step: the parts the chosen game admits, preset to
// an existing division's own when it is being changed. Only an administrator's
// correction offers a historical division what its record holds and a new one
// never does: the team entry size, or no class or gender.
function divisionPartsStep(
  base: string,
  games: GameRow[],
  source: { gameId: string | null; customName: string | null; customDiscipline: string | null },
  existing: DivisionRow | null,
  correcting = false,
  /** The choices of a refused submit, drawn in place of the stored ones. */
  typed: DivisionInput | null = null,
): DivisionPartsStep | null {
  const game = source.gameId ? games.find((g) => g.id === source.gameId) ?? null : null;
  if (source.gameId && !game) return null;
  const gameName = game ? game.name : (source.customName ?? '');
  if (!game && !gameName) return null;
  const unrecorded = (stored: string | null | undefined) =>
    correcting && stored === null ? { value: '', label: 'Not recorded' } : null;
  const choose = <T extends { value: string; label: string; flag: PartFlag }>(
    list: readonly T[], current: string | null, historical: { value: string; label: string } | null = null,
  ): ChoiceView[] => {
    const allowed: Array<{ value: string; label: string }> = [
      ...(historical ? [historical] : []), ...list.filter((p) => admits(game, p.flag)),
    ];
    // A refused choice the game does not offer has no button to check, so the
    // form falls back on the first, as a new one does.
    const start = typed && !allowed.some((p) => p.value === current) ? null : current;
    return allowed.map((p, i) => ({
      value: p.value,
      label: p.label,
      checked: start !== null ? p.value === start : i === 0,
    }));
  };
  return {
    action: `${base}/divisions`,
    cancelHref: `${base}/manage`,
    gameName,
    divisionId: existing?.id ?? null,
    gameId: game?.id ?? '',
    customName: game ? '' : gameName,
    customDiscipline: game ? '' : (source.customDiscipline ?? ''),
    teamTypes: choose(
      TEAM_TYPES, typed?.teamType ?? existing?.team_type ?? null,
      correcting && existing?.team_type === HISTORICAL_TEAM.value ? HISTORICAL_TEAM : null,
    ),
    genders: choose(GENDERS, typed?.gender ?? existing?.gender_eligibility ?? null, unrecorded(existing?.gender_eligibility)),
    classes: choose(CLASSES, typed?.divisionClass ?? existing?.division_class ?? null, unrecorded(existing?.division_class)),
    offersPrizeMoney: typed ? typed.offersPrizeMoney : existing?.offers_prize_money === 1,
    submitLabel: existing ? 'Save Competition' : 'Add Competition',
  };
}

// ── Registration: shapes and rules ──────────────────────────────────────────

const REGISTRATION_NOT_OPEN = 'Online registration is not open for this event.';
const REGISTER_NEEDS_MEMBERSHIP = 'You must be an IFPA member to register for this event. Membership is free.';
const REGISTER_NEEDS_ONBOARDING = 'Finish setting up your membership to register for this event.';
// Stored on a registration the member withdrew themselves, which is how a second
// submit of the withdrawal knows the first one landed.
const WITHDRAWN_BY_MEMBER = 'Withdrawn by the member';
const EVENT_CHECKOUT_UNSETTLED =
  'We are still confirming your last registration payment. Please try again in a few minutes.';
const REGISTRATION_AWAITS_PAYMENT =
  'Your registration is awaiting payment. Submit it again to return to checkout, or change it to start a new checkout.';
const TSHIRT_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
// The registration form's id, which its partner pickers' buttons submit.
const REGISTER_FORM_ID = 'event-register-form';
// The partner page's form, which its partner pickers' buttons submit.
const PARTNER_FORM_ID = 'event-partner-form';
const PARTNER_CHANGE_CLOSED = "Registration has closed. The event's organizers can change your partner at the event.";
// The manage page's add-organizer form, which its organizer picker submits.
const ADD_ORGANIZER_FORM_ID = 'add-organizer-form';

interface MemberRow {
  id: string; display_name: string; slug: string; gender: string | null;
  city: string | null; region: string | null; country: string | null;
}

interface OwnRegistrationRow {
  id: string;
  status: string;
  registration_type: RegistrationType;
  tshirt_size: string | null;
  registered_at: string;
  canceled_at: string | null;
  cancel_reason: string | null;
  payment_id: string | null;
  payment_status: string | null;
  paid_at_event_at: string | null;
}

/** The fee a registration type carries on this event, or null when it is free. */
function registrationFeeCents(
  event: { competitor_fee_cents: number | null; attendee_fee_cents: number | null },
  type: RegistrationType,
): number | null {
  return type === 'competitor' ? event.competitor_fee_cents : event.attendee_fee_cents;
}

/** A registration fee of the member's at one event, settled or still able to settle. */
interface RegistrationFeeRow { id: string; status: 'succeeded' | 'pending'; registration_type: RegistrationType }

/**
 * The member's registration fees at the event for one type. A payment counts
 * for the type it was for, whatever the member registered as since, and toward
 * no other type.
 */
function feesHeldFor(eventId: string, memberId: string, type: RegistrationType): RegistrationFeeRow[] {
  return (eventRegistrations.listFeesForMember.all(memberId, eventId) as RegistrationFeeRow[])
    .filter((fee) => fee.registration_type === type);
}

/**
 * The payment a registration of this type confirmed with no checkout links:
 * the settled one, or else one that may still settle, so the registration
 * reads as paid once it does.
 */
function paymentToLink(eventId: string, memberId: string, type: RegistrationType): string | null {
  const fees = feesHeldFor(eventId, memberId, type);
  return (fees.find((fee) => fee.status === 'succeeded') ?? fees[0])?.id ?? null;
}

/**
 * Whether the registration is waiting on a checkout the member may still
 * complete. A pending registration holding a payment is always waiting on that
 * payment's open checkout: every settlement or close moves the two together.
 */
function awaitsCheckout(own: OwnRegistrationRow | undefined): own is OwnRegistrationRow & { payment_id: string } {
  return own !== undefined && own.status === 'pending' && own.payment_id !== null;
}

function formatFee(cents: number, currency: string): string {
  return `$${(cents / 100).toFixed(2)} ${currency}`;
}

/**
 * Whether a submitted registration asks for exactly what the held one says:
 * the same type, t-shirt size and entries, each with the same partner and
 * Amateur choice. Only then is it a repeat of the submit that made the held
 * one, and does it return to that one's open checkout.
 */
function sameRegistration(
  own: OwnRegistrationRow,
  type: string,
  entries: Array<{ division: { id: string }; partnerMemberId: string | null; amateur: boolean }>,
  tshirtSize: string | null,
): boolean {
  if (own.registration_type !== type || own.tshirt_size !== tshirtSize) return false;
  const held = eventRegistrations.listSelectionsForRegistration.all(own.id) as SelectionRow[];
  if (held.length !== entries.length) return false;
  return entries.every((e) => held.some((s) => s.discipline_id === e.division.id
    && s.partner_member_id === e.partnerMemberId
    && (s.enters_as_amateur === 1) === e.amateur));
}

// Whether a member already registered posted the form that registered them,
// each field read as registering reads it: a partner only in a doubles
// division entered and not ticked as looking, the Amateur choice only where
// prize money is offered, the t-shirt size only where it is collected. The
// partner is compared, never checked, because the save has already happened.
function submittedAsHeld(event: EventRow, own: OwnRegistrationRow, type: string, input: RegistrationInput): boolean {
  const divisionIds = new Set(type === 'competitor' ? input.divisionIds : []);
  const entries = (eventWrites.listDivisions.all(event.id) as DivisionRow[])
    .filter((d) => divisionIds.has(d.id))
    .map((d) => ({
      division: d,
      partnerMemberId: d.team_type === 'doubles' && !input.lookingDivisionIds.includes(d.id)
        ? input.partners.find((p) => p.divisionId === d.id)?.memberId.trim() || null
        : null,
      amateur: d.offers_prize_money === 1 && input.amateurIds.includes(d.id),
    }));
  const tshirtSize = event.is_tshirt_size_collected === 1 ? input.tshirtSize || null : own.tshirt_size;
  return entries.length === divisionIds.size && sameRegistration(own, type, entries, tshirtSize);
}

// The entries a member's registration holds while it stands; a canceled one holds none.
function standingSelections(own: OwnRegistrationRow | undefined): SelectionRow[] {
  return own && own.status !== 'canceled'
    ? eventRegistrations.listSelectionsForRegistration.all(own.id) as SelectionRow[]
    : [];
}

// The registration form as the member submitted the registration they hold.
function heldRegistrationInput(own: OwnRegistrationRow): RegistrationInput {
  const held = eventRegistrations.listSelectionsForRegistration.all(own.id) as SelectionRow[];
  return {
    type: own.registration_type,
    divisionIds: held.map((s) => s.discipline_id),
    amateurIds: held.filter((s) => s.enters_as_amateur === 1).map((s) => s.discipline_id),
    partners: held
      .filter((s) => s.partner_member_id !== null)
      .map((s) => ({ divisionId: s.discipline_id, memberId: s.partner_member_id ?? '' })),
    lookingDivisionIds: held.filter((s) => s.team_type === 'doubles' && s.partner_member_id === null).map((s) => s.discipline_id),
    tshirtSize: own.tshirt_size ?? '',
  };
}

// A doubles division's partner picker on a form where the member chooses
// their own partner: the member a Choose just named, else the one the form
// carried, else, on a fresh form, the first member whose entry names them
// there. A form ticked as looking for a partner carries none, whatever it
// posted, as the save reads it. An id the save would refuse is dropped, so
// the form never shows or posts back such a partner.
function ownPartnerPicker(
  formId: string, formAction: string, d: { id: string; name: string }, memberId: string,
  carried: RegistrationInput['partners'] | undefined, looking: boolean, help: DoublesHelp, picker: PickerRequest | undefined,
  findPartner: PartnerFinder,
): MemberPickerView {
  const key = `partner-${d.id}`;
  const intent = picker?.intent ?? null;
  const chosenId = intent?.kind === 'choose' && intent.key === key
    ? intent.memberId
    : looking ? '' : carried
      ? carried.find((p) => p.divisionId === d.id)?.memberId ?? ''
      : help.namedBy.get(d.id)?.[0]?.memberId ?? '';
  const partner = findPartner(d.id, chosenId);
  return buildMemberPicker({
    formId,
    formAction,
    fieldName: 'partner',
    fieldKey: key,
    label: 'Partner',
    searchLabel: "Partner's name",
    openLabel: 'Choose Partner',
    rowAction: { label: 'Choose', completes: false, ariaLabel: (name) => `Choose ${name} as partner for ${d.name}` },
    chosen: partner && partner.id !== memberId ? toPickerMember(partner) : null,
    intent,
    openOnLoad: false,
    query: picker?.query ?? '',
    search: runPickerSearch(picker, key, memberId, [memberId]),
    notFoundHint: 'Your partner needs a footbag.org account and must appear in member search.',
  });
}

// The doubles help beside one division of a form, for a member choosing their
// own partner there.
function doublesChoiceView(
  d: { id: string; name: string; team_type: string }, help: DoublesHelp, lookingChecked: boolean,
): DoublesChoiceView {
  if (d.team_type !== 'doubles') return { lookingForPartner: null, namedByNotices: [], lookingList: null };
  const names = help.looking.get(d.id) ?? [];
  return {
    lookingForPartner: { checked: lookingChecked },
    namedByNotices: (help.namedBy.get(d.id) ?? []).map((n) => `${n.name} has entered you as their partner in ${d.name}.`),
    lookingList: names.length > 0 ? `Looking for a partner in ${d.name}: ${names.join(', ')}` : null,
  };
}

interface SelectionRow {
  discipline_id: string;
  division_name: string;
  team_type: string;
  partner_member_id: string | null;
  enters_as_amateur: number;
  offers_prize_money: number;
  partner_member_name: string | null;
  partner_member_slug: string | null;
}

/** What the registration form posts, every field as typed. */
export interface RegistrationInput {
  type: string;
  divisionIds: string[];
  amateurIds: string[];
  /**
   * The member chosen as partner for each doubles division, by member id; a
   * division with no partner chosen yet carries an empty id.
   */
  partners: Array<{ divisionId: string; memberId: string }>;
  /** The doubles divisions ticked as looking for a partner. */
  lookingDivisionIds: string[];
  tshirtSize: string;
}

/** A doubles division's partner choice, on the register and partner forms. */
export interface DoublesChoiceView {
  /** The looking-for-a-partner tick; null for a singles division. */
  lookingForPartner: { checked: boolean } | null;
  /** One line for each member whose entry names the viewer as partner here. */
  namedByNotices: string[];
  /** The registrants looking for a partner in this division; null when none is. */
  lookingList: string | null;
}

export interface RegisterDivisionView extends DoublesChoiceView {
  id: string;
  name: string;
  checked: boolean;
  /** The partner picker of a doubles division; null for a singles one. */
  partnerPicker: MemberPickerView | null;
  offersPrizeMoney: boolean;
  amateur: boolean;
  /** Shown beside a gender-gated division when the viewer has not declared a gender. */
  genderWarning: string | null;
  profileHref: string | null;
}

export interface RegisterEventContent {
  formId: string;
  formAction: string;
  cancelHref: string;
  eventDates: string;
  /** Null when only one type is offered; `impliedTypeLabel` names it then. */
  typeChoices: ChoiceView[] | null;
  impliedTypeLabel: string | null;
  impliedType: string | null;
  showDivisions: boolean;
  divisions: RegisterDivisionView[];
  tshirtOptions: SelectOption[] | null;
  errorMessage: string | null;
  /** Set while the member's registration waits for payment at an open checkout. */
  pendingNote: string | null;
  submitLabel: string;
}

export type RegisterResult =
  | { branch: 'registered' | 'own_repeat'; eventTitle: string }
  | { branch: 'checkout'; redirectUrl: string; eventTitle: string };

/** What the partner page posts: a partner or the looking tick per doubles division. */
export interface PartnerInput {
  partners: Array<{ divisionId: string; memberId: string }>;
  lookingDivisionIds: string[];
}

export interface PartnerDivisionView extends DoublesChoiceView {
  id: string;
  name: string;
  partnerPicker: MemberPickerView;
}

/** A member choosing or changing the partners on their own doubles entries. */
export interface PartnerPageContent {
  formId: string;
  formAction: string;
  cancelHref: string;
  eventDates: string;
  divisions: PartnerDivisionView[];
  errorMessage: string | null;
}

export type PartnerPageResult =
  | { branch: 'form'; page: PageViewModel<PartnerPageContent> }
  | { branch: 'closed'; message: string };

export type ChangePartnersResult = { branch: 'saved' | 'own_repeat'; message: string };

export type RegisterPageResult =
  | { branch: 'form'; page: PageViewModel<RegisterEventContent> }
  | { branch: 'already_registered' | 'not_open'; message: string };

// The cutoff, the open check and the offered types live with the event listing
// shaping, which the member profile shares, so every badge and the register
// button follow one rule; re-exported here for the registration code and its tests.
export { registrationCutoff, isRegistrationOpen, offeredRegistrationTypes };

type DeclaredGender = 'male' | 'female' | null;
function declaredGender(gender: string | null): DeclaredGender {
  return gender === 'male' || gender === 'female' ? gender : null;
}

const GENDER_NEEDED = 'To enter this competition, set your gender on your profile.';
// What a member refused over their partner's gender can do. It does not say
// what the partner's profile holds, which is the partner's to tell.
const ANOTHER_PARTNER = 'Press Change to choose another partner, or ask your partner to check the gender on their profile.';

/**
 * Whether an entry may play a division, by the division's gender part, checked
 * between the registrant's profile and the partner member's (null for a
 * singles entry). Returns the refusal, or null when the entry is eligible.
 * `entrantName` is given when an organizer or administrator enters someone
 * else, so the refusal names that member instead of addressing the reader
 * as the one whose profile needs changing. Exported for unit testing.
 */
export function checkDivisionEligibility(
  division: { name: string; gender_eligibility: string | null },
  selfGender: string | null,
  partner: { gender: string | null } | null,
  entrantName: string | null = null,
): string | null {
  const rule = division.gender_eligibility;
  if (rule !== 'women' && rule !== 'mixed') return null;
  const self = declaredGender(selfGender);
  if (self === null) {
    return entrantName === null
      ? `To enter ${division.name}, set your gender on your profile.`
      : `To enter ${division.name}, ${entrantName} needs to set their gender on their profile.`;
  }
  if (rule === 'women' && self !== 'female') {
    return entrantName === null
      ? `Nothing was saved. ${division.name} is for women. Untick it to enter your other competitions.`
      : `${division.name} is for women.`;
  }
  if (partner) {
    const other = declaredGender(partner.gender);
    if (rule === 'women' && other !== 'female') {
      return entrantName === null
        ? `Nothing was saved. ${division.name} is for women, so your partner's profile must say female. ${ANOTHER_PARTNER}`
        : `${division.name} is for women, so the partner's profile must say female.`;
    }
    if (rule === 'mixed' && (other === null || other === self)) {
      return entrantName === null
        ? `Nothing was saved. ${division.name} is for one man and one woman, going by the gender on your profiles. ${ANOTHER_PARTNER}`
        : `${division.name} is for one man and one woman, going by the gender on their profiles.`;
    }
  }
  return null;
}

// A member the member search can offer, by id, as a picker's Choose posts it:
// a doubles partner or a co-organizer. A member search does not list is
// refused, so nobody is chosen whom the form could not have offered.
function findSearchableMember(memberId: string): MemberRow | null {
  const id = memberId.trim();
  if (!id) return null;
  return (eventRegistrations.findSearchableMemberById.get(id) as MemberRow | undefined) ?? null;
}

// A live, onboarded member by id, member search or not: whom an administrator
// may enter, and the wider read behind a partner already known to an entry.
function findLiveMember(memberId: string): MemberRow | null {
  const id = memberId.trim();
  if (!id) return null;
  return (eventRegistrations.findMemberById.get(id) as MemberRow | undefined) ?? null;
}

/** The partner a posted id may name in one division, or null for one the form refuses. */
type PartnerFinder = (divisionId: string, chosenId: string) => MemberRow | null;

/**
 * Who a member or an organizer may name as an entrant's partner: a member the
 * search offers, and in one division also a member whose own confirmed entry
 * there names the entrant or whom the entrant's stored entry there already
 * holds. Those two are known to the entry already, so turning search off never
 * breaks a pair.
 */
function partnerFinder(eventId: string, entrantId: string | null, held: readonly SelectionRow[]): PartnerFinder {
  const known = new Set(held.filter((s) => s.partner_member_id !== null).map((s) => `${s.discipline_id}|${s.partner_member_id}`));
  if (entrantId !== null) {
    for (const r of eventRegistrations.listConfirmedEntriesNamingMember.all(eventId, entrantId) as Array<{
      discipline_id: string; member_id: string;
    }>) known.add(`${r.discipline_id}|${r.member_id}`);
  }
  return (divisionId, chosenId) => findSearchableMember(chosenId)
    ?? (known.has(`${divisionId}|${chosenId.trim()}`) ? findLiveMember(chosenId) : null);
}

/**
 * How a doubles entry stands against its partner's own entry: naming nobody
 * (looking for a partner), a pair (the partner's confirmed entry in the same
 * division names the entrant back), the partner's confirmed entry naming
 * someone else, or neither (the partner has not entered that division, or
 * entered it looking for a partner).
 */
type Pairing = 'looking' | 'matched' | 'named_other' | 'unconfirmed';

// A standing doubles entry that names some member as its partner.
interface NamingEntryRow {
  registration_id: string; discipline_id: string; member_id: string; division_name: string; attended_at: string | null;
}

interface PairingRow {
  registration_id: string; discipline_id: string; member_id: string; status: string;
  partner_member_id: string | null; partner_entered: number; partner_names_member_id: string | null;
}

function pairingOf(r: PairingRow): Pairing {
  if (r.partner_member_id === null) return 'looking';
  if (r.partner_names_member_id === r.member_id) return 'matched';
  if (r.partner_entered === 1 && r.partner_names_member_id !== null) return 'named_other';
  return 'unconfirmed';
}

// Every doubles entry of the event's standing registrations, keyed by
// registration and division.
function pairingsForEvent(eventId: string): Map<string, Pairing> {
  const map = new Map<string, Pairing>();
  for (const r of eventRegistrations.listDoublesPairingForEvent.all(eventId) as PairingRow[]) {
    map.set(`${r.registration_id}|${r.discipline_id}`, pairingOf(r));
  }
  return map;
}

// What the entrant reads beside a partner who has not named them back.
function pairingNoteFor(pairing: Pairing | undefined, partnerName: string | null): string | null {
  if (!partnerName) return null;
  if (pairing === 'unconfirmed') return `${partnerName} hasn't named you as their partner yet`;
  if (pairing === 'named_other') return `${partnerName} has named someone else`;
  return null;
}

/**
 * The partner a member's own doubles entry names, from the picker's choice or
 * the looking-for-a-partner tick: null when ticked. Choosing a partner clears
 * the tick, so a form posting both was ticked after the choice, and the tick
 * wins. Refuses an entry with neither, the member themselves, and anyone
 * `findPartner` does not take.
 */
function resolveOwnPartner(
  division: { id: string; name: string }, memberId: string, chosenId: string, looking: boolean, findPartner: PartnerFinder,
): MemberRow | null {
  if (looking) return null;
  if (chosenId.trim() === '') {
    throw new ValidationError(`Choose a partner for ${division.name}, or tick I'm looking for a partner.`);
  }
  if (chosenId.trim() === memberId) throw new ValidationError(`Your ${division.name} partner has to be someone else.`);
  // Any other id the form carries is refused as if no member had been chosen.
  const partner = findPartner(division.id, chosenId);
  if (!partner) {
    throw new ValidationError(`Your ${division.name} partner must be a footbag.org member. Search for them by name and choose them.`);
  }
  return partner;
}

// What the register and partner forms show beside each doubles division: who
// has entered this member as their partner there, and who is looking for one.
interface DoublesHelp {
  namedBy: Map<string, Array<{ memberId: string; name: string }>>;
  looking: Map<string, string[]>;
}

function doublesHelpFor(eventId: string, memberId: string): DoublesHelp {
  const namedBy = new Map<string, Array<{ memberId: string; name: string }>>();
  for (const r of eventRegistrations.listConfirmedEntriesNamingMember.all(eventId, memberId) as Array<{
    discipline_id: string; member_id: string; display_name: string;
  }>) {
    namedBy.set(r.discipline_id, [...(namedBy.get(r.discipline_id) ?? []), { memberId: r.member_id, name: r.display_name }]);
  }
  const looking = new Map<string, string[]>();
  for (const r of eventRegistrations.listConfirmedEntriesByDivision.all(eventId) as Array<{
    discipline_id: string; team_type: string; partner_member_id: string | null; member_id: string; display_name: string;
  }>) {
    if (r.team_type !== 'doubles' || r.partner_member_id !== null || r.member_id === memberId) continue;
    looking.set(r.discipline_id, [...(looking.get(r.discipline_id) ?? []), r.display_name]);
  }
  return { namedBy, looking };
}

function toPickerMember(m: MemberRow): PickerMember {
  return { memberId: m.id, displayName: m.display_name, location: personLocation(m.city, m.region, m.country)?.text ?? null };
}

/** What a picker control of a form asked for, with its search text and the caller's address. */
export interface PickerRequest {
  intent: PickIntent | null;
  query: string;
  ip: string;
}

// The member search a picker runs, only when its intent is that picker's search.
// `includeUnlisted` is for an administrator's own form alone.
function runPickerSearch(
  picker: PickerRequest | undefined, key: string, actorMemberId: string, excludeMemberIds: readonly string[],
  includeUnlisted = false,
): PickerSearchOutcome | null {
  if (!picker || picker.intent?.kind !== 'search' || picker.intent.key !== key) return null;
  return pickerSearchOutcome(memberService.searchMembers(
    picker.query, { actorMemberId, ip: picker.ip },
    { limit: PICKER_LIMIT, includeHistorical: false, excludeMemberIds, fullLocation: true, includeUnlisted },
  ));
}

// ── Sanction request and decision ─────────────────────────────────────────

const SANCTION_TASK_TYPE = 'sanction_request';
const RESULTS_EXCEPTION_TASK_TYPE = 'results_exception_request';
const MEMBER_POST_REVIEW_TASK_TYPE = 'member_post_review';
const RESULTS_EXCEPTION_REFUSAL = 'Choose a division and give the reason it has no results.';
const RESULTS_EXCEPTION_SENT = 'Your request was sent to the Sanctioning Director.';
const RESULTS_EXCEPTION_REASON_MAX = 500;
const RESULTS_EXCEPTION_SELF_DECIDE =
  'You organize this event, so you cannot decide its results exception. Another administrator must decide.';
const SANCTION_GUIDELINES_PATH = '/ifpa/sanctioning-guidelines';
const SANCTION_LONG_TEXT_MAX = 2000;
const SANCTION_SHORT_TEXT_MAX = 500;
const SANCTION_DECISION_TEXT_MAX = 500;
const SANCTION_TIER_NOTE = `Requesting sanction takes ${TIER_NAMES.tier2} or ${TIER_NAMES.tier3}.`;
const SANCTION_SELF_DECIDE =
  'You organize this event, so you cannot decide its sanction request. Another administrator must decide.';
export const SANCTION_SELF_CORRECT =
  'You organize this event, so you cannot grant or revoke its sanction. Another administrator must do it. Every other correction is open to you.';
const SANCTION_HAS_PAYMENTS =
  'Nothing was saved, because members have paid or are paying to enter this event. Cancel the event instead, or have their payments refunded first.';
const SANCTION_TIER_LAPSED =
  'The organizer who sent this request no longer holds Tier 2 or Tier 3, so it cannot be approved. Reject it with a reason.';
const SANCTION_ALREADY_IN = 'This event\'s sanction request is already waiting for review.';
const SANCTION_ALREADY_GRANTED = 'This event is already sanctioned.';

const YES_NO = [
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
] as const;
const FREQUENCIES = [
  { value: 'first_time', label: 'First time' },
  { value: 'annual', label: 'Annually' },
  { value: 'occasional', label: 'Occasionally' },
] as const;
const IN_PLACE = [
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
  { value: 'not_needed', label: 'Not needed' },
] as const;

function choices(options: ReadonlyArray<{ value: string; label: string }>, selected: string): ChoiceView[] {
  return options.map((o) => ({ value: o.value, label: o.label, checked: o.value === selected }));
}

function labelOf(options: ReadonlyArray<{ value: string; label: string }>, value: string | null): string {
  return options.find((o) => o.value === value)?.label ?? 'Not answered';
}

export function emptySanctionForm(): SanctionFormValues {
  return {
    attest: false, deviates: '', deviations: '', prizeMoney: '', prizeTotal: '', prizeCurrency: 'USD',
    entryFeeIncludes: '', frequency: '', yearsHeld: '', expectedPlayers: '', expectedSpectators: '',
    permits: '', insurance: '', justification: '',
  };
}

// A revised request starts from what the organizer sent last time.
function sanctionRowToForm(event: EventRow): SanctionFormValues {
  if (event.sanction_status !== 'rejected') return emptySanctionForm();
  return {
    attest: false,
    deviates: event.sanction_deviations ? 'yes' : 'no',
    deviations: event.sanction_deviations ?? '',
    prizeMoney: event.prize_money_total_cents !== null ? 'yes' : 'no',
    prizeTotal: centsToInput(event.prize_money_total_cents),
    prizeCurrency: event.prize_money_currency ?? 'USD',
    entryFeeIncludes: event.sanction_entry_fee_includes ?? '',
    frequency: event.sanction_event_frequency ?? '',
    yearsHeld: event.sanction_years_held ?? '',
    expectedPlayers: event.sanction_expected_players === null ? '' : String(event.sanction_expected_players),
    expectedSpectators: event.sanction_expected_spectators === null ? '' : String(event.sanction_expected_spectators),
    permits: event.sanction_permits ?? '',
    insurance: event.sanction_insurance ?? '',
    justification: event.sanction_justification ?? '',
  };
}

interface SanctionAnswers {
  justification: string | null;
  deviations: string | null;
  entryFeeIncludes: string | null;
  frequency: string;
  yearsHeld: string | null;
  expectedPlayers: number;
  expectedSpectators: number | null;
  permits: string;
  insurance: string;
  prizeTotalCents: number | null;
  prizeCurrency: string | null;
}

function hasFees(event: { competitor_fee_cents: number | null; attendee_fee_cents: number | null }): boolean {
  return event.competitor_fee_cents !== null || event.attendee_fee_cents !== null;
}

function readCount(raw: string, field: string, required: boolean, fieldErrors: Record<string, string>): number | null {
  const typed = raw.trim();
  if (typed === '') {
    if (required) fieldErrors[field] = 'Enter a whole number, such as 40.';
    return null;
  }
  if (!/^\d{1,6}$/.test(typed)) {
    fieldErrors[field] = 'Enter a whole number, such as 40.';
    return null;
  }
  return Number(typed);
}

function boundedText(
  raw: string, shape: 'single_line' | 'multi_line', field: string, max: number,
  fieldErrors: Record<string, string>,
): string {
  const text = cleanText(raw, shape, field, fieldErrors);
  if (text.length > max) fieldErrors[field] = `Keep this under ${max} characters.`;
  return text;
}

/**
 * Check the request form against the event and its divisions, recording each
 * refusal by field. Prize money is consistent with the divisions: a yes needs a
 * division that offers it, and a no is refused while one does.
 */
function readSanctionForm(
  values: SanctionFormValues,
  event: EventRow,
  divisions: DivisionRow[],
  fieldErrors: Record<string, string>,
): SanctionAnswers {
  if (!values.attest) fieldErrors.attest = 'Tick the box to agree to the sanctioning attestation.';

  let deviations: string | null = null;
  if (values.deviates !== 'yes' && values.deviates !== 'no') {
    fieldErrors.deviates = 'Say whether the event differs from the official formats and judging systems.';
  } else if (values.deviates === 'yes') {
    deviations = boundedText(values.deviations, 'multi_line', 'deviations', SANCTION_LONG_TEXT_MAX, fieldErrors);
    if (!deviations && !fieldErrors.deviations) fieldErrors.deviations = 'Say where the event differs.';
  }

  const prizeDivisions = divisions.filter((d) => d.offers_prize_money === 1).length;
  let prizeTotalCents: number | null = null;
  let prizeCurrency: string | null = null;
  if (values.prizeMoney !== 'yes' && values.prizeMoney !== 'no') {
    fieldErrors.prize_money = 'Say whether the event offers prize money.';
  } else if (values.prizeMoney === 'yes') {
    prizeTotalCents = readFee(values.prizeTotal, 'prize_total', fieldErrors);
    if (prizeTotalCents === null && !fieldErrors.prize_total) fieldErrors.prize_total = 'Enter the total prize money.';
    const currency = values.prizeCurrency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) fieldErrors.prize_currency = 'Enter a three-letter currency code, such as USD.';
    else prizeCurrency = currency;
    if (prizeDivisions === 0) {
      fieldErrors.prize_money = 'Mark at least one competition as offering prize money on the manage page.';
    }
  } else if (prizeDivisions > 0) {
    fieldErrors.prize_money = 'A competition offers prize money. Choose yes, or change that competition on the manage page.';
  }

  const entryFeeIncludes = boundedText(values.entryFeeIncludes, 'single_line', 'entry_fee_includes', SANCTION_SHORT_TEXT_MAX, fieldErrors);

  let yearsHeld: string | null = null;
  if (!FREQUENCIES.some((f) => f.value === values.frequency)) {
    fieldErrors.frequency = 'Say how often the event is held.';
  } else if (values.frequency === 'annual') {
    yearsHeld = boundedText(values.yearsHeld, 'single_line', 'years_held', SANCTION_SHORT_TEXT_MAX, fieldErrors);
    if (!yearsHeld && !fieldErrors.years_held) fieldErrors.years_held = 'List the years the event has been held.';
  }

  const expectedPlayers = readCount(values.expectedPlayers, 'expected_players', true, fieldErrors);
  const expectedSpectators = readCount(values.expectedSpectators, 'expected_spectators', false, fieldErrors);

  if (!IN_PLACE.some((o) => o.value === values.permits)) fieldErrors.permits = 'Say whether permits are in place.';
  if (!IN_PLACE.some((o) => o.value === values.insurance)) fieldErrors.insurance = 'Say whether insurance is in place.';

  let justification: string | null = null;
  if (hasFees(event)) {
    justification = boundedText(values.justification, 'multi_line', 'justification', SANCTION_LONG_TEXT_MAX, fieldErrors);
    if (!justification && !fieldErrors.justification) {
      fieldErrors.justification = 'Explain the registration fees you have set.';
    }
  }

  return {
    justification: justification || null,
    deviations: deviations || null,
    entryFeeIncludes: entryFeeIncludes || null,
    frequency: values.frequency,
    yearsHeld: yearsHeld || null,
    expectedPlayers: expectedPlayers ?? 0,
    expectedSpectators,
    permits: values.permits,
    insurance: values.insurance,
    prizeTotalCents,
    prizeCurrency,
  };
}

function sameSanctionAnswers(event: EventRow, a: SanctionAnswers): boolean {
  return event.sanction_justification === a.justification
    && event.sanction_deviations === a.deviations
    && event.sanction_entry_fee_includes === a.entryFeeIncludes
    && event.sanction_event_frequency === a.frequency
    && event.sanction_years_held === a.yearsHeld
    && event.sanction_expected_players === a.expectedPlayers
    && event.sanction_expected_spectators === a.expectedSpectators
    && event.sanction_permits === a.permits
    && event.sanction_insurance === a.insurance
    && event.prize_money_total_cents === a.prizeTotalCents
    && event.prize_money_currency === a.prizeCurrency;
}

function divisionGameName(d: DivisionRow, games: GameRow[]): string {
  return d.game_id ? games.find((g) => g.id === d.game_id)?.name ?? d.name : d.custom_game_name ?? d.name;
}

/**
 * Each competition category (a game at one entry size) that lacks a Women's or
 * an Intermediate division, worded as the organizer and the administrator read
 * it, or an empty list. A historical division with no stated parts belongs to no
 * category. Exported for unit testing.
 */
export function missingSanctionDivisions(
  divisions: Array<Pick<DivisionRow, 'game_id' | 'custom_game_name' | 'discipline_category' | 'team_type' | 'gender_eligibility' | 'division_class' | 'name'>>,
  gameName: (d: Pick<DivisionRow, 'game_id' | 'custom_game_name' | 'name'>) => string,
): string[] {
  const categories = new Map<string, { label: string; women: boolean; intermediate: boolean }>();
  for (const d of divisions) {
    if (!d.gender_eligibility || !d.division_class) continue;
    const key = `${d.game_id ?? `custom:${d.discipline_category}:${(d.custom_game_name ?? '').toLowerCase()}`}|${d.team_type}`;
    const label = `${d.team_type === 'doubles' ? 'Doubles' : 'Singles'} ${gameName(d)}`;
    const entry = categories.get(key) ?? { label, women: false, intermediate: false };
    if (d.gender_eligibility === 'women') entry.women = true;
    if (d.division_class === 'intermediate') entry.intermediate = true;
    categories.set(key, entry);
  }
  const missing: string[] = [];
  for (const c of categories.values()) {
    if (!c.women) missing.push(`Women's in ${c.label}`);
    if (!c.intermediate) missing.push(`Intermediate in ${c.label}`);
  }
  return missing;
}

function sanctionDivisionWarning(missing: string[]): string | null {
  if (missing.length === 0) return null;
  return `Sanctioned tournaments must offer a Women's and an Intermediate division in each competition category, such as Singles Net and Doubles Net. Add these before you request sanction: ${missing.join('; ')}.`;
}

/**
 * The categories an event's divisions leave without a Women's or an
 * Intermediate division. IFPA's sanctioning guidelines require both in every
 * category, so a sanction is refused while this is not empty: when the
 * organizer requests it, when an administrator approves it, and when a
 * Board-awarded World Championships is recorded. Division editing itself stays
 * free.
 */
function sanctionDivisionGaps(divisions: DivisionRow[]): string[] {
  const games = eventWrites.listGames.all() as GameRow[];
  return missingSanctionDivisions(divisions, (d) => divisionGameName(d as DivisionRow, games));
}

// A reason is shown inside a sentence that supplies its own full stop.
function withoutClosingStop(text: string): string {
  return text.replace(/[.\s]+$/, '');
}

function sanctionStatusLine(event: EventRow): string {
  switch (event.sanction_status) {
    case 'pending': return 'Pending review by IFPA.';
    case 'approved': return 'Approved.';
    case 'rejected':
      return `Rejected: ${withoutClosingStop(event.sanction_decision_reason ?? '')}. Revise and resubmit when ready.`;
    default: return 'Not requested yet.';
  }
}

function decisionText(raw: string, required: boolean, missingMessage: string): string {
  const cleaned = sanitizeUserText(raw ?? '', 'multi_line');
  if (cleaned.status === 'invalid_encoding') throw new ValidationError(INVALID_TEXT_ENCODING_MESSAGE);
  const text = cleaned.text;
  if (required && text.length < 3) throw new ValidationError(missingMessage);
  if (text.length > SANCTION_DECISION_TEXT_MAX) {
    throw new ValidationError(`Keep it under ${SANCTION_DECISION_TEXT_MAX} characters.`);
  }
  return text;
}

function absoluteUrl(path: string): string {
  return `${config.publicBaseUrl.replace(/\/+$/, '')}${path}`;
}

// ── Organizer management helpers ──────────────────────────────────────────────

/** Stored on a pending registration the event's cancellation ends. */
const EVENT_CANCELED = 'Event canceled';
const REASON_MAX = 500;
const DELETE_HAS_REGISTRATIONS =
  'This event has taken registrations, so it is kept as a record and cannot be deleted. You can cancel it instead.';
const PARTICIPANT_EMAIL_DAILY =
  'An email already went to this event\'s participants in the last 24 hours. The next one can go 24 hours after it.';
const PARTICIPANT_SUBJECT_MAX = 200;
const PARTICIPANT_BODY_MAX = 10000;

interface StandingRegistrationRow {
  id: string;
  member_id: string;
  status: 'pending' | 'confirmed';
  payment_id: string | null;
  payment_status: string | null;
  display_name: string;
}

interface EventRegistrationRow {
  id: string;
  member_id: string;
  status: string;
  registration_type: RegistrationType;
  cancel_reason: string | null;
  payment_id: string | null;
  payment_status: string | null;
  paid_at_event_at: string | null;
  tshirt_size: string | null;
  attended_at: string | null;
  display_name: string;
}

interface ParticipantRow {
  id: string;
  member_id: string;
  status: 'pending' | 'confirmed';
  registration_type: RegistrationType;
  registered_at: string;
  tshirt_size: string | null;
  attended_at: string | null;
  display_name: string;
  slug: string;
  city: string | null;
  region: string | null;
  country: string | null;
  email_visibility: string;
  login_email: string | null;
  tier_status: string | null;
  is_active_player: number | null;
  payment_status: string | null;
  paid_at_event_at: string | null;
  entries: ParticipantEntryView[];
}

/** A typed reason, cleaned; empty when nothing usable was typed. */
function cleanReason(raw: string): string {
  const cleaned = sanitizeUserText(raw ?? '', 'single_line');
  return cleaned.status === 'ok' ? cleaned.text : '';
}

/** The reason given for an act that may go without one, or null when there is none. */
function reasonIfGiven(raw: string): string | null {
  const cleaned = sanitizeUserText(raw ?? '', 'single_line');
  if (cleaned.status !== 'ok') {
    throw new ValidationError(INVALID_TEXT_ENCODING_MESSAGE, { fieldErrors: { reason: INVALID_TEXT_ENCODING_MESSAGE } });
  }
  if (cleaned.text.length > REASON_MAX) {
    const message = `The reason can be at most ${REASON_MAX} characters.`;
    throw new ValidationError(message, { fieldErrors: { reason: message } });
  }
  return cleaned.text || null;
}

/** The reason an act that takes something from someone must carry. */
function requireReason(raw: string): string {
  const reason = reasonIfGiven(raw);
  if (!reason) throw new ValidationError('Enter a reason.', { fieldErrors: { reason: 'Enter a reason.' } });
  return reason;
}

/**
 * The reason for a correction of an event's details. Revoking the sanction or
 * emptying the description takes something from the organizers, who are owed
 * the reason; any other correction may go without one.
 */
function detailsCorrectionReason(
  raw: string,
  before: { sanction_status: string; description: string },
  after: { sanctionStatus: string; description: string },
): string | null {
  const revokesSanction = before.sanction_status === 'approved' && after.sanctionStatus !== 'approved';
  const clearsDescription = before.description !== '' && after.description === '';
  return revokesSanction || clearsDescription ? requireReason(raw) : reasonIfGiven(raw);
}

/**
 * The reason for removing a division: owed while a member stands to lose an
 * entry in it. A canceled registration keeps its entries on record, but its
 * member loses nothing and is told nothing.
 */
function divisionRemovalReason(raw: string, entries: Array<{ status: string }>): string | null {
  return entries.some((e) => e.status !== 'canceled') ? requireReason(raw) : reasonIfGiven(raw);
}

interface RemovedEntryRow {
  registration_id: string; member_id: string; status: string;
  partner_member_id: string | null; enters_as_amateur: number;
}

/** One entry a removed division took with it, whole, so the audit row alone can put it back. */
function removedEntryForAudit(e: RemovedEntryRow): RemovedEntryRow {
  return {
    registration_id: e.registration_id, member_id: e.member_id, status: e.status,
    partner_member_id: e.partner_member_id, enters_as_amateur: e.enters_as_amateur,
  };
}

const PAID_AT_EVENT = 'Paid at the event';

const NOT_PAID = 'Not paid';

/**
 * How a registration's payment reads to its organizers. A fee collected at
 * the event's table reads as such unless an online payment also succeeded. A
 * confirmed registration whose type carries a fee, with no payment and no
 * such mark, has not paid; "No fee" is only for a type that charges none.
 */
function feeOwed(
  event: { competitor_fee_cents: number | null; attendee_fee_cents: number | null },
  r: { status: string; registration_type: RegistrationType },
): boolean {
  return r.status === 'confirmed' && registrationFeeCents(event, r.registration_type) !== null;
}

function paymentLabel(status: string | null, paidAtEventAt: string | null = null, feeOwed = false): string {
  if (paidAtEventAt !== null && status !== 'succeeded') return PAID_AT_EVENT;
  if (status === null && feeOwed) return NOT_PAID;
  switch (status) {
    case null: return 'No fee';
    case 'succeeded': return 'Paid';
    case 'pending': return 'Awaiting payment';
    case 'failed': return 'Failed';
    case 'canceled': return 'Canceled';
    case 'refunded': return 'Refunded';
    default: return status;
  }
}

interface SummaryRegistrationRow {
  status: string;
  registration_type: RegistrationType;
  tshirt_size: string | null;
  paid_at_event_at: string | null;
  payment_status: string | null;
  amount_cents: number | null;
}

/**
 * Every entry fee of the event under the label its registration reads as, each
 * counted once: what the standing registrations paid, are paying or owe, then,
 * apart from them, what was taken for registrations since canceled. A fee with
 * no online payment is the one the event sets for the type. An event that
 * charges always lists its usual four, so a zero reads as none rather than as
 * missing; any other line shows only when it occurs.
 */
function summarizeFees(
  event: { currency: string; competitor_fee_cents: number | null; attendee_fee_cents: number | null },
  registrations: readonly SummaryRegistrationRow[],
  canceledFees: ReadonlyArray<{ status: string; amount_cents: number }>,
): Array<{ label: string; count: number; amount: string }> {
  const lines = new Map<string, { count: number; cents: number }>();
  const add = (label: string, cents: number): void => {
    const line = lines.get(label) ?? { count: 0, cents: 0 };
    lines.set(label, { count: line.count + 1, cents: line.cents + cents });
  };
  if (hasFees(event)) {
    for (const label of [paymentLabel('succeeded'), paymentLabel('pending'), PAID_AT_EVENT, NOT_PAID]) {
      lines.set(label, { count: 0, cents: 0 });
    }
  }
  const setFee = (r: SummaryRegistrationRow): number => registrationFeeCents(event, r.registration_type) ?? 0;
  for (const r of registrations.filter((x) => x.status !== 'canceled')) {
    const label = paymentLabel(r.payment_status, r.paid_at_event_at, feeOwed(event, r));
    if (r.payment_status === null && label !== PAID_AT_EVENT && label !== NOT_PAID) continue;
    add(label, label === PAID_AT_EVENT ? setFee(r) : r.amount_cents ?? setFee(r));
  }
  const ofCanceled = (status: string): string => `${paymentLabel(status)}, registration canceled`;
  for (const p of canceledFees.filter((x) => x.status === 'succeeded')) add(ofCanceled(p.status), p.amount_cents);
  for (const r of registrations) {
    if (r.status === 'canceled' && r.paid_at_event_at !== null && r.payment_status !== 'succeeded') add(ofCanceled('succeeded'), setFee(r));
  }
  for (const p of canceledFees.filter((x) => x.status === 'refunded')) add(ofCanceled(p.status), p.amount_cents);
  return [...lines].map(([label, { count, cents }]) => ({ label, count, amount: formatFee(cents, event.currency) }));
}

/**
 * Confirmed registrations for every day from registration opening to today,
 * a day without one shown as zero. With no opening date on record the first
 * registration's day starts it; with neither there is nothing to show.
 * Exported for unit testing.
 */
export function registrationTimeline(
  days: Array<{ day: string; registered: number }>, regOpenedAt: string | null, now: Date,
): Array<{ day: string; count: number }> {
  const start = regOpenedAt?.slice(0, 10) ?? days[0]?.day;
  if (!start) return [];
  const today = now.toISOString().slice(0, 10);
  const last = days.length > 0 && days[days.length - 1].day > today ? days[days.length - 1].day : today;
  const counts = new Map(days.map((d) => [d.day, d.registered]));
  const out: Array<{ day: string; count: number }> = [];
  for (let d = new Date(`${start}T00:00:00.000Z`); d.toISOString().slice(0, 10) <= last; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10);
    out.push({ day, count: counts.get(day) ?? 0 });
  }
  return out;
}

function eventBasePath(event: { tag_normalized: string }): string {
  return `/events/${encodeURIComponent(event.tag_normalized.slice(1))}`;
}

// ── Corrections at the event: Add Entrant and Edit Entry ───────────────────

const PARTICIPANT_ADD_FORM_ID = 'participant-add-form';
const PARTICIPANT_EDIT_FORM_ID = 'participant-edit-form';
const CORRECTIONS_CLOSED = 'Corrections to a competition close once its results are uploaded.';
const DIVISION_CLOSED_LABEL = 'Results uploaded';
const ENTRANT_NEEDED = 'Search for the entrant by name and choose them.';
const WALK_UP_HINT = 'A walk-up creates a free account on their phone and finishes signing up, then appears here.';

/**
 * An entry as its audit row records it: the divisions entered, the partner
 * each doubles division names (member ids), the divisions entered as an
 * Amateur, and whether a fee was collected at the event. Ids only, so the
 * trail names nobody.
 */
interface EntrySnapshot {
  division_ids: string[];
  partners: Record<string, string | null>;
  /** Missing on a row that did not record the choice, which reads as none. */
  amateur_division_ids?: string[];
  paid_at_event: boolean;
}

interface ResolvedEntry {
  division: DivisionRow;
  partner: { id: string; display_name: string } | null;
  /** The answer to store, which outlasts the competition's prize money. */
  amateur: boolean;
}

// Whether an entry reads as an Amateur's: the answer means nothing in a
// competition that offers no prize money.
function readsAsAmateur(e: ResolvedEntry): boolean {
  return e.amateur && e.division.offers_prize_money === 1;
}

function snapshotOf(
  entries: ReadonlyArray<{ divisionId: string; partnerId: string | null; amateur: boolean }>, paidAtEvent: boolean,
): EntrySnapshot {
  const sorted = [...entries].sort((a, b) => a.divisionId.localeCompare(b.divisionId));
  return {
    division_ids: sorted.map((e) => e.divisionId),
    partners: Object.fromEntries(sorted.map((e) => [e.divisionId, e.partnerId])),
    amateur_division_ids: sorted.filter((e) => e.amateur).map((e) => e.divisionId),
    paid_at_event: paidAtEvent,
  };
}

function heldSnapshot(held: readonly SelectionRow[], paidAtEventAt: string | null): EntrySnapshot {
  return snapshotOf(held.map((s) => ({
    divisionId: s.discipline_id, partnerId: s.partner_member_id, amateur: s.enters_as_amateur === 1,
  })), paidAtEventAt !== null);
}

function resolvedSnapshot(entries: readonly ResolvedEntry[], paidAtEvent: boolean): EntrySnapshot {
  return snapshotOf(entries.map((e) => ({
    divisionId: e.division.id, partnerId: e.partner?.id ?? null, amateur: e.amateur,
  })), paidAtEvent);
}

function amateurIn(s: EntrySnapshot | null, divisionId: string): boolean {
  return s?.amateur_division_ids?.includes(divisionId) ?? false;
}

// Whether an entry reads the same in one division: entered or not, with whom,
// and whether as an Amateur.
function sameInDivision(a: EntrySnapshot | null, b: EntrySnapshot, divisionId: string): boolean {
  return (a?.division_ids.includes(divisionId) ?? false) === b.division_ids.includes(divisionId)
    && (a?.partners[divisionId] ?? null) === (b.partners[divisionId] ?? null)
    && amateurIn(a, divisionId) === amateurIn(b, divisionId);
}

function sameSnapshot(a: EntrySnapshot, b: EntrySnapshot): boolean {
  return a.paid_at_event === b.paid_at_event
    && [...a.division_ids, ...b.division_ids].every((id) => sameInDivision(a, b, id));
}

// The entry as the member's own registration summary reads it, for the
// confirm page's before and after.
function entriesText(
  s: EntrySnapshot, divisionName: (id: string) => string, memberName: (id: string) => string, forPrize: (id: string) => boolean,
): string {
  if (s.division_ids.length === 0) return '(none)';
  return s.division_ids.map((id) => {
    const partner = s.partners[id];
    return `${divisionName(id)}${partner ? ` with ${memberName(partner)}` : ''}${forPrize(id) && amateurIn(s, id) ? ', as an Amateur' : ''}`;
  }).join(', ');
}

/** What a correction changed, in words, for the outcome line and the member's email. */
function entryChangePhrase(
  before: EntrySnapshot, after: EntrySnapshot, divisionName: (id: string) => string, memberName: (id: string) => string,
): string {
  const parts: string[] = [];
  for (const id of after.division_ids) {
    if (!before.division_ids.includes(id)) parts.push(`${divisionName(id)} added${amateurIn(after, id) ? ' as an Amateur' : ''}`);
  }
  for (const id of before.division_ids) {
    if (!after.division_ids.includes(id)) parts.push(`${divisionName(id)} removed`);
  }
  for (const id of after.division_ids) {
    if (!before.division_ids.includes(id)) continue;
    const was = before.partners[id] ?? null;
    const now = after.partners[id] ?? null;
    if (was !== now) parts.push(now ? `${divisionName(id)} partner ${memberName(now)}` : `${divisionName(id)} partner removed`);
    if (amateurIn(before, id) !== amateurIn(after, id)) {
      parts.push(`${divisionName(id)} ${amateurIn(after, id) ? 'now' : 'no longer'} as an Amateur`);
    }
  }
  if (!before.paid_at_event && after.paid_at_event) parts.push('paid at the event');
  if (before.paid_at_event && !after.paid_at_event) parts.push('paid at the event taken back');
  return parts.join(', ');
}

// ── Results and attendance helpers ─────────────────────────────────────────

const SANCTION_BADGE_TEXT = 'Sanctioning requirements not met';

/** Today's date where an event is, or the UTC date when it names no time zone. */
function todayAt(event: { time_zone: string | null }): string {
  return dateInZone(new Date(), event.time_zone);
}

/**
 * What a creator is told their event is at the moment they created it: a
 * private draft, open, already under way, or already over. A first day that is
 * that day still counts as open, since registration closes after it.
 */
function createdEventState(
  event: { status: string; start_date: string; end_date: string; time_zone: string | null }, at: Date,
): CreatedEventState {
  if (event.status === 'draft') return 'draft';
  const today = dateInZone(at, event.time_zone);
  if (event.end_date < today) return 'over';
  return event.start_date < today ? 'under_way' : 'open';
}

/**
 * Whether a create form asks for exactly the event its creator already made.
 * The free form leaves out the deadline, the t-shirt question, spectator
 * registration and fees, so those are compared only on the sanctioned form:
 * the creator may since have set them on the manage page of a free event.
 */
function isSameCreation(
  event: EventRow, wasSanctioned: boolean, details: EventDetails, isSanctioned: boolean,
): boolean {
  return event.status !== 'canceled'
    && wasSanctioned === isSanctioned
    && event.title === details.title
    && event.description === details.description
    && event.start_date === details.startDate
    && event.end_date === details.endDate
    && event.start_time === details.startTime
    && event.end_time === details.endTime
    && event.time_zone === details.timeZone
    && event.city === details.city
    && event.region === details.region
    && event.country === details.country
    && (!isSanctioned || (
      event.registration_deadline === details.registrationDeadline
      && (event.is_tshirt_size_collected === 1) === details.tshirtSizeCollected
      && (event.is_attendee_registration_open === 1) === details.attendeeRegistrationOpen
      && event.competitor_fee_cents === details.competitorFeeCents
      && event.attendee_fee_cents === details.attendeeFeeCents
    ));
}

/**
 * What an event owes once it has ended. Every event that has ended owes its
 * results until the shared results test (resultsObligationMet) says they are
 * done; a sanctioned event also owes its after-event summary. Both are due
 * within twenty days of the event's last day, and a sanctioned event whose
 * results are still owed by then shows the badge until they are done; a
 * summary not yet sent keeps the work item open without the badge. Exported
 * for unit testing.
 */
export function eventObligations(
  event: { end_date: string; sanction_status: string },
  results: EventResultsState,
  summarySent: boolean,
  today: string,
): EventObligations {
  const ended = event.end_date < today;
  const isSanctioned = event.sanction_status === 'approved';
  const deadline = resultsDeadline(event.end_date);
  const overdue = today > deadline;
  const resultsDone = resultsObligationMet(isSanctioned, results);
  return {
    ended,
    isSanctioned,
    resultsOwed: ended && !resultsDone,
    summaryOwed: ended && isSanctioned && !summarySent,
    deadline,
    overdue,
    showBadge: isSanctioned && !resultsDone && overdue,
  };
}

const EVENT_NOT_HELD_LABEL = 'Event Not Held';
const EVENT_NOT_HELD_TEXT = 'This tells IFPA no results exist because the event did not take place. You will stop being asked for its results.';

/**
 * Whether an organizer may say the event did not take place: an unsanctioned
 * event that ran its course to its last day, past it, with no results and no
 * such statement yet. A sanctioned event owes every division's results, so it
 * has no such way out.
 */
function canMarkNotHeld(
  event: { sanction_status: string; end_date: string; time_zone: string | null; status: string },
  results: EventResultsState,
): boolean {
  return event.sanction_status !== 'approved'
    && (event.status === 'reg_open' || event.status === 'closed')
    && event.end_date < todayAt(event)
    && !results.hasResults
    && !results.notHeld;
}

/** The ids of an event's divisions that carry results. */
function divisionIdsWithResults(eventId: string): Set<string> {
  return new Set((eventResults.listDivisionsWithResults.all(eventId) as Array<{ discipline_id: string }>).map((r) => r.discipline_id));
}

/**
 * A sanctioned event's divisions with no results, each with whether an
 * exception for it is waiting or granted. A granted one is excused and not
 * owed; a waiting one is owed but cannot be asked for again.
 */
function divisionsWithoutResults(eventId: string): Array<{ id: string; name: string; exception: 'requested' | 'granted' | null }> {
  const withResults = divisionIdsWithResults(eventId);
  const live = new Map((eventResultsExceptions.listLiveForEvent.all(eventId) as Array<{ discipline_id: string; status: 'requested' | 'granted' }>)
    .map((r) => [r.discipline_id, r.status]));
  return (eventWrites.listDivisions.all(eventId) as DivisionRow[])
    .filter((d) => !withResults.has(d.id))
    .map((d) => ({ id: d.id, name: d.name, exception: live.get(d.id) ?? null }));
}

/** What the shared results test reads for one event, from the database now. */
function readResultsState(eventId: string): EventResultsState {
  const row = eventResults.resultsState.get(eventId) as
    { has_results: number; missing_divisions: number; excused_divisions: number; not_held: number };
  return {
    hasResults: row.has_results === 1,
    missingDivisionCount: row.missing_divisions,
    excusedDivisionCount: row.excused_divisions,
    notHeld: row.not_held === 1,
  };
}

/** True once an event's last day has come there, from when results and attendance can be recorded. */
function lastDayHasCome(event: { end_date: string; time_zone: string | null }): boolean {
  return event.end_date <= todayAt(event);
}

const ATTENDANCE_CANCELED = 'Attendance cannot be marked, because this event was canceled.';

/** Why nobody can be marked attended now, or null while they can. */
function attendanceClosedText(event: { status: string; end_date: string; time_zone: string | null }): string | null {
  if (event.status === 'canceled') return ATTENDANCE_CANCELED;
  if (!ATTENDANCE_STATUSES.includes(event.status) || !lastDayHasCome(event)) {
    return 'Attendance can be marked from the event\'s last day.';
  }
  return null;
}

/**
 * An event with results took place, so its last day is not moved past today,
 * by the time zone the edit leaves it in. A last day left as stored is not
 * judged, so any other field can still be put right.
 */
function checkLastDayAgainstResults(
  event: { id: string; end_date: string }, details: { endDate: string; timeZone: string | null },
  fieldErrors: Record<string, string>,
): void {
  if (fieldErrors.end_date || fieldErrors.time_zone || details.endDate === event.end_date) return;
  if (details.endDate <= todayAt({ time_zone: details.timeZone })) return;
  if ((eventResults.countEntries.get(event.id) as { n: number }).n === 0) return;
  fieldErrors.end_date = 'This event\'s results are published, so its last day cannot be after today.';
}

interface AttendanceCandidateRow {
  id: string;
  member_id: string;
  registration_type: RegistrationType;
  attended_at: string | null;
  attended_marked_by_member_id: string | null;
  display_name: string;
  historical_person_id: string | null;
  tier_status: string | null;
}

/** The organizer's preview decisions, as the form sends them. */
export interface ResultsUploadInput {
  text: string;
  filename: string;
  ties: string[];
  contested: string[];
  /** Keys of everything ticked to publish as it is: names only, doubles pairs, repeated competitors, missing places. */
  accepted: string[];
}

export type CommitResultsResult = {
  branch: 'committed' | 'own_repeat';
  rowCount: number;
  attendedCount: number;
};

export type MarkAttendedResult = { branch: 'marked' | 'own_repeat' | 'already_held'; marked: number };

/** Statuses of an event that ran: results and attendance can be recorded once its last day comes. */
const ATTENDANCE_STATUSES = ['reg_open', 'closed', 'completed'];

const CONTEST_FIELD = 'contested';
const TIE_FIELD = 'tie';
const ACCEPT_FIELD = 'accept';

/** The preview as the page shows it, with the form fields its decisions post back as. */
function toResultsPreviewView(
  input: ResultsUploadInput, result: ResultsPreview, isSanctioned: boolean, base: string,
): ResultsPreviewView {
  const ties: ResultsPreviewView['ties'] = [];
  const contested: ResultsPreviewView['contested'] = [];
  const unmatched: ResultsPreviewView['unmatched'] = result.unmatched.map((u, i) => ({
    field: `${ACCEPT_FIELD}:${i}`, value: u.key, checked: u.accepted,
    label: `${u.name}, row ${u.line}: publish as a name only`,
  }));
  const unpaired: ResultsPreviewView['unpaired'] = result.unpaired.map((u, i) => ({
    field: `${ACCEPT_FIELD}:pair-${i}`, value: u.key, checked: u.accepted,
    label: `${u.names.join(' and ')}, row ${u.line}: publish as a pair`,
  }));
  const repeated: ResultsPreviewView['repeated'] = result.repeatedCompetitors.map((r, i) => ({
    field: `${ACCEPT_FIELD}:repeat-${i}`, value: r.key, checked: r.accepted,
    label: `${r.name}, ${r.division}, ${rowsText(r.lines)}: publish ${r.lines.length === 2 ? 'both' : `all ${r.lines.length}`}`,
  }));
  const missingPlaces: ResultsPreviewView['missingPlaces'] = result.missingPlaces.map((m, i) => ({
    field: `${ACCEPT_FIELD}:gap-${i}`, value: m.key, checked: m.accepted,
    label: `${m.division}: publish without ${placesText(m)}`,
  }));
  for (const g of result.groups) {
    for (const r of g.repeatedPlaces) {
      ties.push({
        field: `${TIE_FIELD}:${ties.length}`, value: r.tieKey, checked: r.declared,
        label: `${g.name}: place ${r.place} is a tie`,
      });
    }
  }
  for (const u of result.unknownDivisions) {
    contested.push({
      field: `${CONTEST_FIELD}:${contested.length}`, value: u.key, checked: u.confirmed,
      label: `${u.name} was contested at this event`,
    });
  }
  return {
    text: input.text,
    filename: input.filename,
    fileErrors: result.fileErrors,
    problems: result.problems,
    hasProblems: result.fileErrors.length + result.problems.length > 0,
    groups: result.groups.map((g) => ({
      name: g.name,
      newLabel: g.divisionId === null ? `Not advertised${g.categoryLabel ? `: ${g.categoryLabel}` : ''}` : null,
      rows: g.placements.map((p) => ({
        place: p.place,
        tieLabel: p.isTie ? 'Tie' : null,
        competitors: p.competitors.map((c) => ({
          name: c.name,
          isMatched: c.match !== null,
          isAccepted: c.accepted,
          matchLabel: c.match ? 'Registered'
            : c.accepted ? 'Name only'
              : result.sharedNames.includes(c.name) ?'More than one registration found' : 'No registration found',
        })),
        score: p.score,
      })),
    })),
    ties,
    contested,
    unmatched,
    unmatchedIntro: 'A ticked name is published as written, with no link to a member profile, and gives no attendance or Active Player credit. Nothing is ticked for you.',
    unpaired,
    unpairedIntro: 'A ticked pair is published as a pair, and each player\'s result still links to their member profile. Nothing is ticked for you.',
    repeated,
    missingPlaces,
    correctRegistrationsHref: unmatched.length + unpaired.length > 0 ? `${base}/participants` : null,
    // Only sanctioning makes every division's results owed, so only a
    // sanctioned event is told so.
    missingDivisionsText: result.missingDivisions.length > 0
      ? `No results for: ${result.missingDivisions.join(', ')}. `
        + (isSanctioned
          ? 'A sanctioned event owes results for every competition it lists. For one that did not run, publish these results first, then come back to this page and press Request Exception.'
          : 'Leave out only a competition that did not run.')
      : null,
    rowCountText: `${result.rowCount} placing${result.rowCount === 1 ? '' : 's'} read from ${input.filename}. Check them, then publish.`,
    committable: result.committable,
  };
}

/**
 * The form's decision fields back into the organizer's decisions: each tie,
 * each contested division, and each accepted name, pair, repeated competitor
 * or run of missing places posts under its own numbered field, because the upload form is multipart and
 * keeps one value per field name.
 */
export function resultsDecisionsFromFields(
  fields: Record<string, string>,
): { ties: string[]; contested: string[]; accepted: string[] } {
  const ties: string[] = [];
  const contested: string[] = [];
  const accepted: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    if (name.startsWith(`${TIE_FIELD}:`)) ties.push(value);
    if (name.startsWith(`${CONTEST_FIELD}:`)) contested.push(value);
    if (name.startsWith(`${ACCEPT_FIELD}:`)) accepted.push(value);
  }
  return { ties, contested, accepted };
}

/** Statuses whose sanction an administrator may grant or revoke by correction. */
const SANCTION_CORRECTABLE_STATUSES = ['reg_open', 'closed', 'completed'];

/** What an administrator's correction changed, or would change. */
export interface EventCorrection {
  /** 'preview' before confirming; 'unchanged' when the submission changes nothing. */
  outcome: 'preview' | 'corrected' | 'unchanged';
  changes: Array<{ label: string; before: string; after: string }>;
}

// Each stored field's name in words, as a sentence names it: field, label.
const CORRECTION_LABELS: Record<string, string> = Object.fromEntries([
  ['title', 'title'],
  ['description', 'description'],
  ['start_date', 'first day'],
  ['end_date', 'last day'],
  ['start_time', 'start time'],
  ['end_time', 'end time'],
  ['time_zone', 'time zone'],
  ['city', 'city'],
  ['region', 'region'],
  ['country', 'country'],
  ['registration_deadline', 'registration deadline'],
  ['is_tshirt_size_collected', 'collecting t-shirt sizes'],
  ['is_attendee_registration_open', 'letting spectators register'],
  ['competitor_fee_cents', 'competitor fee'],
  ['attendee_fee_cents', 'spectator fee'],
  ['sanction_status', 'IFPA sanction'],
  ['payment_enabled', 'online payment'],
  ['division_name', 'competition name'],
  ['team_type', 'singles or doubles'],
  ['gender_eligibility', 'who may enter'],
  ['division_class', 'player class'],
  ['offers_prize_money', 'prize money'],
  ['division', 'competition'],
  ['division_entries', 'entries in the competition'],
  ['division_partners', 'partners named in entries'],
  ['host_club_id', 'host club'],
]);

const FLAG_FIELDS = new Set(['is_tshirt_size_collected', 'is_attendee_registration_open', 'payment_enabled', 'offers_prize_money']);
const FEE_FIELDS = new Set(['competitor_fee_cents', 'attendee_fee_cents']);

// Collects the fields a correction changes, with their stored values for the
// audit row and readable values for the preview.
class CorrectionChanges {
  private readonly stored: Record<string, { before: unknown; after: unknown }> = {};
  private readonly named: Record<string, { before: unknown; after: unknown }> = {};
  constructor(private readonly currency: string) {}

  /** `named` is what the preview shows of a field stored as an id. */
  note(field: string, before: unknown, after: unknown, named?: { before: unknown; after: unknown }): void {
    if (before === after) { delete this.stored[field]; return; }
    this.stored[field] = { before, after };
    if (named) this.named[field] = named;
  }

  isEmpty(): boolean {
    return Object.keys(this.stored).length === 0;
  }

  forAudit(): Record<string, { before: unknown; after: unknown }> {
    return this.stored;
  }

  /** "title, city and competitor fee": the changed fields in words, for the organizers' notice. */
  phrase(): string {
    const labels = Object.keys(this.stored).map((f) => CORRECTION_LABELS[f] ?? f);
    return labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
  }

  result(preview: boolean): EventCorrection {
    return {
      outcome: preview ? 'preview' : this.isEmpty() ? 'unchanged' : 'corrected',
      changes: Object.entries(this.stored).map(([field, v]) => {
        const label = CORRECTION_LABELS[field] ?? field;
        const shown = this.named[field] ?? v;
        return {
          label: label.charAt(0).toUpperCase() + label.slice(1),
          before: this.show(field, shown.before),
          after: this.show(field, shown.after),
        };
      }),
    };
  }

  private show(field: string, value: unknown): string {
    if (value === null || value === undefined || value === '') return '(none)';
    if (FLAG_FIELDS.has(field)) return value === 1 ? 'Yes' : 'No';
    if (FEE_FIELDS.has(field)) return formatFee(value as number, this.currency);
    if (field === 'sanction_status') return value === 'approved' ? 'Sanctioned' : value === 'none' ? 'Not sanctioned' : String(value);
    return String(value);
  }
}

/** The participant email as typed, checked and cleaned. */
function readParticipantEmail(input: { subject: string; bodyText: string; sendToken: string }): {
  subject: string; bodyText: string; sendToken: string;
} {
  const subject = sanitizeUserText(input.subject ?? '', 'single_line');
  // Sent as plain text, so a word in angle brackets is the organizer's own and stays.
  const body = sanitizeUserText(input.bodyText ?? '', 'markdown');
  const fieldErrors: Record<string, string> = {};
  if (subject.status !== 'ok') fieldErrors.subject = INVALID_TEXT_ENCODING_MESSAGE;
  else if (subject.text === '') fieldErrors.subject = 'Enter a subject.';
  else if (subject.text.length > PARTICIPANT_SUBJECT_MAX) fieldErrors.subject = `The subject can be at most ${PARTICIPANT_SUBJECT_MAX} characters.`;
  if (body.status !== 'ok') fieldErrors.bodyText = INVALID_TEXT_ENCODING_MESSAGE;
  else if (body.text === '') fieldErrors.bodyText = 'Enter a message.';
  else if (body.text.length > PARTICIPANT_BODY_MAX) fieldErrors.bodyText = `The message can be at most ${PARTICIPANT_BODY_MAX} characters.`;
  const sendToken = (input.sendToken ?? '').trim();
  // Without it the send has no key, and the same form submitted twice would
  // mail every participant twice.
  if (!sendToken) fieldErrors.bodyText = 'This form has expired. Open the email page again and resend.';
  if (Object.keys(fieldErrors).length > 0) {
    throw new ValidationError('Please fix the errors below.', { fieldErrors });
  }
  return {
    subject: subject.status === 'ok' ? subject.text : '',
    bodyText: body.status === 'ok' ? body.text : '',
    sendToken,
  };
}

/** The outbox key of one send: the form's token and what it says. */
function participantEmailKey(eventId: string, senderId: string, compose: { subject: string; bodyText: string; sendToken: string }): string {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([senderId, compose.subject, compose.bodyText]))
    .digest('hex')
    .slice(0, 16);
  return `event-email:${eventId}:${compose.sendToken}:${fingerprint}`;
}

/** The message as participants receive it: the organizer's words, then who sent it and why. */
function participantEmailBody(body: string, eventTitle: string, senderName?: string): string {
  const sender = senderName ? `${senderName}, an organizer of ${eventTitle},` : `An organizer of ${eventTitle}`;
  return `${body}\n\n--\n${sender} sent this to the event's confirmed participants through footbag.org. You received it because you registered for the event. To manage your registration, log in to footbag.org and open the event's page.`;
}

export class EventService {
  listPublicUpcomingEvents(nowIso: string): PublicEventSummary[] {
    return runSqliteRead('listPublicUpcomingEvents', () => {
      const rows = publicEvents.listUpcoming.all(nowIso) as PublicEventSummaryRow[];
      return rows.filter((row) => !isEventOver(row, nowIso)).map((row) => toPublicEventSummary(row, nowIso));
    });
  }

  /** Upcoming public events as listed items, sorted by start date. */
  listUpcomingEventItems(nowIso: string): DatedItemView[] {
    return runSqliteRead('listUpcomingEventItems', () => {
      const rows = (publicEvents.listUpcoming.all(nowIso) as PublicEventSummaryRow[])
        .filter((row) => !isEventOver(row, nowIso));
      const covers = eventCoverPhotos(rows.map((row) => row.event_id));
      return rows.map((row) => toEventDatedItem(row, {
        todayIso: nowIso,
        galleryHref: mediaService.getEntityGalleryHref(row.tag_normalized),
        thumbUrl: covers.get(row.event_id)?.thumbUrl ?? null,
      }));
    });
  }

  /** One year's past public events as listed items, sorted by start date. */
  listPastEventItemsByYear(year: number, nowIso: string): DatedItemView[] {
    assertArchiveYear(year);
    return runSqliteRead('listPastEventItemsByYear', () => {
      const rows = (publicEvents.listPastByYear.all(nowIso, year) as PublicPastEventRow[])
        .filter((row) => isEventOver(row, nowIso));
      const covers = eventCoverPhotos(rows.map((row) => row.event_id));
      return rows.map((row) => toEventDatedItem(row, {
        todayIso: nowIso,
        galleryHref: mediaService.getEntityGalleryHref(row.tag_normalized),
        thumbUrl: covers.get(row.event_id)?.thumbUrl ?? null,
      }));
    });
  }

  /** The years that have past public events, newest first. */
  listPublicArchiveYears(nowIso: string): number[] {
    return runSqliteRead('listPublicArchiveYears', () => {
      const rows = (publicEvents.listArchiveYears.all(nowIso) as PublicArchiveYearRow[])
        .filter((row) => isEventOver(row, nowIso));
      return [...new Set(rows.map((row) => row.archive_year))];
    });
  }

  getPublicEventDetail(eventKey: string, viewer: PersonLinkViewer): PublicEventPage {
    const normalizedStoredTag = normalizePublicEventKeyToStoredTag(eventKey);
    const rows = runSqliteRead('getPublicEventDetail', () => {
      const eventRow = publicEvents.getByStandardTag.get(normalizedStoredTag) as PublicEventDetailRow | undefined;

      if (!eventRow) {
        throw new NotFoundError('Public event not found.', {
          field: 'eventKey',
          value: eventKey,
        });
      }

      const disciplineRows = publicEvents.listDisciplinesByEventId.all(eventRow.event_id) as PublicEventDisciplineRow[];
      const resultRows = publicEvents.listPublicResultRowsByEventId.all(eventRow.event_id) as PublicEventResultRow[];
      return { eventRow, disciplineRows, resultRows };
    });

    // The media block shows only when media carries the event's hashtag.
    const galleryHref = mediaService.getEntityGalleryHref(normalizedStoredTag);
    const media = galleryHref ? { galleryHref, buttonLabel: 'View Event Gallery' } : null;
    return toPublicEventPage(viewer, rows.eventRow, rows.disciplineRows, rows.resultRows, media);
  }

  /** The hand-authored featured card, or null once its event has finished.
   *
   *  The card's copy is written ahead of the event and reads in the future
   *  tense, so it is only true up to the day the event ends. Nothing about the
   *  card knows that on its own: it is a literal, and a literal cannot age. The
   *  dates it already carries are what decide, compared against the request's
   *  own day, so the card stops featuring the morning after the event without
   *  anyone editing this file. An event still running features on its last day.
   *
   *  This is only about when the card renders. Retiring a finished event from
   *  the page is not the same as archiving it: an event reaches the year
   *  archive by being an ordinary event row, which a promo for an external
   *  event is not. */
  private getFeaturedPromo(nowIso: string): FeaturedPromoCard | null {
    const promo = this.featuredPromoCard();
    return isFeaturedPromoCurrent(promo.endDate, nowIso) ? promo : null;
  }

  private featuredPromoCard(): FeaturedPromoCard {
    return {
      title: '45th IFPA World Footbag Championships 2026',
      href: 'https://www.footbag.jp/FootbagWorlds2026',
      ctaLabel: 'Official Website',
      description: "Asia's first World Footbag Championship will be in Japan in August!",
      startDate: '2026-08-10',
      endDate: '2026-08-15',
      city: 'Tsukuba',
      region: 'Ibaraki',
      country: 'Japan',
      external: true,
      imageUrl: loadSitePhotoUrl('japan_worlds_promo'),
      imageAlt: '45th IFPA World Footbag Championships 2026, Tsukuba, Japan official poster',
    };
  }

  getPublicEventsLandingPage(
    nowIso: string,
    viewer: { memberId?: string; slug?: string } = {},
  ): PageViewModel<EventsLandingContent> {
    // Only a member holding Tier 1 benefits may create an event, so only they
    // see the button; a member without them sees what unlocks it instead.
    const mayCreate = viewer.memberId ? hasTier1Benefits(viewer.memberId) : false;
    const tierNotice = viewer.memberId && viewer.slug && !mayCreate
      ? buildTierBenefitNotice(viewer.slug, 'event')
      : null;
    return {
      seo: { title: 'Events' },
      page: {
        sectionKey: 'events',
        pageKey: 'events_index',
        title: 'Footbag Events',
        intro: 'Tournaments, competitions, and gatherings from around the world.',
      },
      content: {
        featuredPromo: this.getFeaturedPromo(nowIso) ?? undefined,
        upcomingEvents: this.listUpcomingEventItems(nowIso),
        archiveYears: this.listPublicArchiveYears(nowIso),
        organizerCard: {
          guidelinesHref: SANCTION_GUIDELINES_PATH,
          createHref: mayCreate ? '/events/create' : null,
          tierNotice,
        },
      },
    };
  }

  getPublicEventsYearPage(year: number): PageViewModel<EventsYearContent> {
    const nowIso = new Date().toISOString();
    const archiveYears = this.listPublicArchiveYears(nowIso);
    const { previousYear, nextYear } = getAdjacentArchiveYears(archiveYears, year);

    const intro = 'Footbag events that have already taken place.';
    return {
      seo: { title: `${year} Events`, description: intro },
      page: {
        sectionKey: 'events',
        pageKey: 'events_year_archive',
        title: `Past Events From ${year}`,
        intro,
      },
      navigation: {
        siblings: {
          previous: previousYear !== null ? { label: String(previousYear), href: `/events/year/${previousYear}` } : undefined,
          next: nextYear !== null ? { label: String(nextYear), href: `/events/year/${nextYear}` } : undefined,
        },
        contextLinks: [{ label: 'Back to Footbag Events', href: '/events' }],
      },
      content: {
        year,
        events: this.listPastEventItemsByYear(year, nowIso),
      },
    };
  }

  /**
   * The canonical event page. `viewer` is who is looking: a signed-in member also
   * sees each organizer's email, who is registered, and their own registration.
   * A visitor, or a signed-in registrant still onboarding (`onboardingMemberId`),
   * sees instead what registering takes: membership, then log-in or onboarding.
   */
  getPublicEventPage(
    eventKey: string,
    viewer: { isMember: boolean; memberId?: string; onboardingMemberId?: string } = { isMember: false },
    opts: { notice?: OutcomeNoticeView | null } = {},
  ): PageViewModel<EventDetailContent> {
    const detail = this.getPublicEventDetail(eventKey, viewer);
    const { isOver, isNotHeld } = detail.event;
    const isUpcoming = !isOver;
    if (isUpcoming) {
      const counts = new Map(
        (runSqliteRead('countEventRegistrations', () =>
          eventRegistrations.countConfirmedByDivision.all(detail.event.eventId)) as Array<{ discipline_id: string; registered: number }>)
          .map((r) => [r.discipline_id, r.registered]),
      );
      for (const d of detail.disciplines) {
        if (!d.isAggregateStanding) d.registeredLabel = `${counts.get(d.disciplineId) ?? 0} registered`;
      }
    }
    const registration = viewer.isMember && viewer.memberId
      ? this.registrationBlock(eventKey, viewer.memberId, isOver)
      : null;
    const registrationPrompt = isUpcoming && !viewer.isMember
      ? this.registrationPromptFor(eventKey, viewer.onboardingMemberId)
      : null;
    const organizerRows = runSqliteRead('listEventPageOrganizers', () =>
      eventOrganizers.listForEventPage.all(detail.event.eventId) as Array<{
        member_id: string; display_name: string; login_email: string | null;
        email_visibility: string; whatsapp: string | null; whatsapp_visible: number;
      }>);
    const organizers: EventOrganizerView[] = organizerRows.map((r) => {
      const organizer: EventOrganizerView = { name: r.display_name };
      if (!viewer.isMember) return organizer;
      if (r.login_email && (!detail.event.lastDayEnded || r.email_visibility === 'members')) organizer.contactEmail = r.login_email;
      const digits = r.whatsapp_visible === 1 && r.whatsapp ? whatsappDigits(r.whatsapp) : null;
      if (digits) {
        organizer.whatsappHref = `https://wa.me/${digits}`;
        organizer.whatsappLabel = r.whatsapp!;
      }
      return organizer;
    });
    const year = detail.event.startDate.slice(0, 4);
    // The back link names the page that lists this event: a year page lists
    // past events that took place, so any other belongs to the events landing.
    const backLink = isOver && !isNotHeld
      ? { label: `Back to Past Events From ${year}`, href: `/events/year/${year}` }
      : { label: 'Back to Footbag Events', href: '/events' };
    // The cover is the page's share image too, absolute because a social
    // preview is fetched from outside the site.
    const cover = runSqliteRead('eventCoverPhoto', () => eventCoverPhotos([detail.event.eventId]))
      .get(detail.event.eventId) ?? null;
    return {
      seo: {
        title: detail.event.standardTagDisplay,
        // Composed from the event's own facts, so a search result names what,
        // when and where whether or not the organizer wrote a description.
        description: `${detail.event.title}, ${eventDatesPhrase(detail.event.startDate, detail.event.endDate)}, `
          + `${[detail.event.city, detail.event.region, detail.event.country].filter((p) => p).join(', ')}.`,
        ...(cover ? { imageUrl: cover.absoluteDisplayUrl } : {}),
      },
      page: { sectionKey: 'events', pageKey: 'event_detail', title: detail.event.title },
      navigation: {
        contextLinks: [backLink],
      },
      content: {
        ...detail,
        disciplineGroups: groupDisciplinesByCategory(detail.disciplines),
        dateRange: eventDateRange(detail.event.startDate, detail.event.endDate),
        // An event that owes no results has none to wait for.
        showResults: isOver && (detail.hasResults || isNotHeld || !detail.event.owesNoResults),
        organizers,
        registration,
        registrationPrompt,
        notice: opts.notice ?? null,
        coverPhoto: cover ? coverPhotoImage(cover, detail.event.title) : null,
      },
    };
  }

  // What a non-member sees where a member would register. The register form is
  // member-only, so log-in returns a visitor straight to it.
  private registrationPromptFor(eventKey: string, onboardingMemberId: string | undefined): MembershipPromptView {
    const event = this.findEventByKey(eventKey) as EventRow;
    const offered = isRegistrationOffered(
      { ...event, has_enterable_division: this.hasEnterableDivision(event.id) ? 1 : 0 },
      new Date().toISOString(),
    );
    if (!offered) return { text: REGISTRATION_NOT_OPEN, actions: [] };
    if (onboardingMemberId) {
      return onboardingMembershipPrompt(REGISTER_NEEDS_ONBOARDING, onboardingMemberId);
    }
    return visitorMembershipPrompt(
      REGISTER_NEEDS_MEMBERSHIP, 'Log In to Register', `/events/${encodeURIComponent(eventKey)}/register`,
    );
  }

  // The event page's registration section for a signed-in member. Once the event
  // is over it shows who was registered and offers nothing.
  private registrationBlock(eventKey: string, memberId: string, isOver: boolean): EventRegistrationBlock {
    const event = this.findEventByKey(eventKey) as EventRow;
    const base = `/events/${encodeURIComponent(eventKey)}`;
    const today = new Date().toISOString();
    const own = eventRegistrations.findForMember.get(event.id, memberId) as OwnRegistrationRow | undefined;
    const holds = own && own.status !== 'canceled';
    const open = !isOver && isRegistrationOpen(event, today) && this.typesFor(event).length > 0;
    const canRegister = !holds && open;

    const registrants = eventRegistrations.listConfirmedForEvent.all(event.id) as Array<{
      id: string; registration_type: RegistrationType; display_name: string; slug: string;
      is_hof: number; is_bap: number; is_board: number; tier_status: string | null; is_active_player: number | null;
    }>;
    const entriesByRegistration = new Map<string, RegistrationEntryView[]>();
    for (const row of eventRegistrations.listConfirmedSelectionsForEvent.all(event.id) as Array<
      SelectionRow & { registration_id: string }
    >) {
      const list = entriesByRegistration.get(row.registration_id) ?? [];
      list.push(toEntryView({ ...row, enters_as_amateur: 0, offers_prize_money: 0 }));
      entriesByRegistration.set(row.registration_id, list);
    }

    let mine: OwnRegistrationView | null = null;
    if (own && holds) {
      const selections = eventRegistrations.listSelectionsForRegistration.all(own.id) as SelectionRow[];
      const pairings = pairingsForEvent(event.id);
      const entries = selections.map((s) => ({
        ...toEntryView(s),
        pairingNote: pairingNoteFor(pairings.get(`${own.id}|${s.discipline_id}`), s.partner_member_name),
      }));
      // A confirmed competitor chooses or changes their own doubles partners
      // while registration is open; the organizers do it after.
      const doubles = selections.some((s) => s.team_type === 'doubles');
      const canChangePartner = !isOver && doubles && own.status === 'confirmed' && isRegistrationOpen(event, today);
      const canWithdraw = !isOver && todayAt(event) <= registrationCutoff(event);
      mine = {
        typeLabel: REGISTRATION_TYPE_LABELS[own.registration_type],
        statusLabel: own.status === 'pending' ? 'Awaiting payment' : null,
        entries,
        tshirtSize: own.tshirt_size,
        withdrawAction: canWithdraw ? `${base}/withdraw` : null,
        askOrganizerToWithdraw: !isOver && !canWithdraw,
        completePaymentHref: awaitsCheckout(own) && open ? `${base}/register` : null,
        partnerLink: canChangePartner
          ? { href: `${base}/registration/partner`, label: entries.some((e) => e.lookingForPartner) ? 'Choose Partner' : 'Change Partner' }
          : null,
      };
    }

    return {
      registerHref: canRegister ? `${base}/register` : null,
      closedNote: !isOver && !holds && !canRegister ? REGISTRATION_NOT_OPEN : null,
      mine,
      registrants: registrants.map((r) => ({
        name: r.display_name,
        profileHref: `/members/${encodeURIComponent(r.slug)}`,
        tierBadge: tierBadgeShort(r.tier_status),
        isActivePlayer: r.is_active_player === 1,
        isHof: r.is_hof === 1,
        isBap: r.is_bap === 1,
        isBoard: r.is_board === 1,
        typeLabel: REGISTRATION_TYPE_LABELS[r.registration_type],
        entries: entriesByRegistration.get(r.id) ?? [],
      })),
      registrantsHeading: `Registered Members (${registrants.length})`,
    };
  }

  /**
   * The registration form for a signed-in member, or why it is not on offer:
   * they already hold a registration, or the event is not taking them now.
   * `form` is what the member submitted, shown again with the refusal, or
   * with no message when a partner picker control asked for the form again;
   * `picker` is that control's request. Nothing is written, though a search
   * spends a member-search slot.
   */
  getRegisterPage(
    eventKey: string,
    memberId: string,
    form?: { input: RegistrationInput; message: string | null },
    picker?: PickerRequest,
  ): RegisterPageResult {
    const event = this.requirePublicEvent(eventKey);
    const own = eventRegistrations.findForMember.get(event.id, memberId) as OwnRegistrationRow | undefined;
    const pending = awaitsCheckout(own);
    if (own && own.status !== 'canceled' && !pending) {
      return { branch: 'already_registered', message: `You are already registered for ${event.title}.` };
    }
    const types = this.typesFor(event);
    if (!isRegistrationOpen(event, new Date().toISOString()) || types.length === 0) {
      return { branch: 'not_open', message: REGISTRATION_NOT_OPEN };
    }
    const self = eventRegistrations.findMemberById.get(memberId) as MemberRow | undefined;
    const base = `/events/${encodeURIComponent(eventKey)}`;
    // A registration waiting at checkout comes back as it was submitted, so
    // submitting it unchanged returns to that checkout.
    const input = form?.input ?? (pending ? heldRegistrationInput(own) : undefined);
    const charged = types.filter((t) => this.chargeFor(event, memberId, own, t) !== null);
    const typeLabel = (t: RegistrationType): string => {
      const fee = this.chargeFor(event, memberId, own, t);
      return fee === null ? REGISTRATION_TYPE_LABELS[t] : `${REGISTRATION_TYPE_LABELS[t]} (${formatFee(fee, event.currency)})`;
    };
    const divisions = (eventWrites.listDivisions.all(event.id) as DivisionRow[]);
    const chosenType = input?.type ?? types[0];
    const tshirt = input?.tshirtSize ?? '';
    const formAction = `${base}/register`;
    const help = doublesHelpFor(event.id, memberId);
    const findPartner = partnerFinder(event.id, memberId, standingSelections(own));
    const tickedLooking = (d: DivisionRow): boolean => input?.lookingDivisionIds.includes(d.id) ?? false;
    const partnerPicker = (d: DivisionRow): MemberPickerView =>
      ownPartnerPicker(REGISTER_FORM_ID, formAction, d, memberId, input?.partners, tickedLooking(d), help, picker, findPartner);
    const page: PageViewModel<RegisterEventContent> = {
      seo: { title: `Register for ${event.title}`, noindex: true },
      page: { sectionKey: 'events', pageKey: 'event_register', title: `Register for ${event.title}` },
      navigation: { contextLinks: [{ label: `Back to ${event.title}`, href: base }] },
      content: {
        formId: REGISTER_FORM_ID,
        formAction,
        cancelHref: base,
        eventDates: eventDatesPhrase(event.start_date, event.end_date),
        typeChoices: types.length > 1
          ? types.map((t) => ({ value: t, label: typeLabel(t), checked: t === chosenType }))
          : null,
        impliedTypeLabel: types.length === 1 ? typeLabel(types[0]) : null,
        impliedType: types.length === 1 ? types[0] : null,
        showDivisions: types.includes('competitor') && divisions.length > 0,
        divisions: divisions.map((d) => {
          const gated = d.gender_eligibility === 'women' || d.gender_eligibility === 'mixed';
          const doublesPicker = d.team_type === 'doubles' ? partnerPicker(d) : null;
          // A chosen partner is the answer, so the looking tick clears.
          const looking = tickedLooking(d) && !doublesPicker?.chosenId;
          return {
            id: d.id,
            name: d.name,
            checked: input?.divisionIds.includes(d.id) ?? false,
            partnerPicker: doublesPicker,
            ...doublesChoiceView(d, help, looking),
            offersPrizeMoney: d.offers_prize_money === 1,
            amateur: input?.amateurIds.includes(d.id) ?? false,
            genderWarning: gated && declaredGender(self?.gender ?? null) === null ? GENDER_NEEDED : null,
            profileHref: gated && self ? `/members/${encodeURIComponent(self.slug)}` : null,
          };
        }),
        tshirtOptions: event.is_tshirt_size_collected === 1
          ? [{ value: '', label: 'Choose a size', selected: tshirt === '' },
            ...TSHIRT_SIZES.map((s) => ({ value: s, label: s, selected: s === tshirt }))]
          : null,
        errorMessage: form?.message ?? null,
        pendingNote: pending ? REGISTRATION_AWAITS_PAYMENT : null,
        // Every offered type is paid at checkout, so the button says where it goes.
        submitLabel: charged.length === types.length ? 'Continue to Payment' : 'Register',
      },
    };
    Object.assign(page.page, searchRefusalMeta(...page.content.divisions.map((d) => d.partnerPicker)));
    return { branch: 'form', page };
  }

  // The types a member may register as: all the event offers, whatever they
  // paid for before. The type already paid for charges nothing again, and any
  // other charges its whole fee.
  // A competitor is offered only when the event has a division to enter, so
  // an event with none says registration is not open rather than offering a
  // form that refuses every competitor.
  private typesFor(event: EventRow): RegistrationType[] {
    const enterable = this.hasEnterableDivision(event.id);
    return offeredRegistrationTypes(event)
      .filter((t) => t !== 'competitor' || enterable);
  }

  private hasEnterableDivision(eventId: string): boolean {
    const rows = publicEvents.listDisciplinesByEventId.all(eventId) as Array<{ is_aggregate_standing: number }>;
    return rows.some((d) => d.is_aggregate_standing !== 1);
  }

  // What registering as this type charges now: its fee, unless the member
  // already paid it, online and not refunded, or to an organizer at the event.
  private chargeFor(
    event: EventRow, memberId: string, own: OwnRegistrationRow | undefined, type: RegistrationType,
  ): number | null {
    const paidAtEvent = own?.status === 'canceled' && own.paid_at_event_at !== null && own.registration_type === type;
    const paid = paidAtEvent || feesHeldFor(event.id, memberId, type).some((fee) => fee.status === 'succeeded');
    return paid ? null : registrationFeeCents(event, type);
  }

  /**
   * Register the member for the event, or register them again after a
   * withdrawal. A free registration is confirmed at once and the member is
   * emailed its details. A paid one is written pending and the member is sent
   * to checkout; its payment's webhook confirms it.
   */
  async register(memberId: string, eventKey: string, input: RegistrationInput): Promise<RegisterResult> {
    const event = this.requirePublicEvent(eventKey);
    const own = eventRegistrations.findForMember.get(event.id, memberId) as OwnRegistrationRow | undefined;
    const types = this.typesFor(event);
    const pending = awaitsCheckout(own);
    if (own && own.status !== 'canceled' && !pending) {
      // Only the member registers themselves, so a held registration is their own
      // first submit when it says what this one says.
      const submittedType = types.length === 1 ? types[0] : input.type;
      if (submittedAsHeld(event, own, submittedType, input)) return { branch: 'own_repeat', eventTitle: event.title };
      throw new ValidationError(`You are already registered for ${event.title}. To change your entries, withdraw and register again.`);
    }
    const now = new Date().toISOString();
    if (!isRegistrationOpen(event, now) || types.length === 0) throw new ValidationError(REGISTRATION_NOT_OPEN);

    const type = (types.length === 1 ? types[0] : types.find((t) => t === input.type)) as RegistrationType | undefined;
    if (!type) throw new ValidationError('Choose how you are registering.');
    let tshirtSize: string | null = null;
    if (event.is_tshirt_size_collected === 1 && input.tshirtSize !== '') {
      if (!TSHIRT_SIZES.includes(input.tshirtSize)) throw new ValidationError('Choose a t-shirt size from the list.');
      tshirtSize = input.tshirtSize;
    }

    const self = eventRegistrations.findMemberById.get(memberId) as MemberRow | undefined;
    if (!self) throw new NotFoundError('Member not found.');
    const entries: Array<{ division: DivisionRow; partnerMemberId: string | null; amateur: boolean; view: RegistrationEntryView }> = [];
    if (type === 'competitor') {
      const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
      const chosen = divisions.filter((d) => input.divisionIds.includes(d.id));
      if (chosen.length === 0) throw new ValidationError('Choose at least one competition to enter.');
      const findPartner = partnerFinder(event.id, memberId, standingSelections(own));
      for (const division of chosen) {
        let partnerMember: MemberRow | null = null;
        if (division.team_type === 'doubles') {
          const chosenId = input.partners.find((p) => p.divisionId === division.id)?.memberId ?? '';
          partnerMember = resolveOwnPartner(division, memberId, chosenId, input.lookingDivisionIds.includes(division.id), findPartner);
        }
        const refusal = checkDivisionEligibility(division, self.gender, partnerMember && { gender: partnerMember.gender });
        if (refusal) throw new ValidationError(refusal);
        const amateur = division.offers_prize_money === 1 && input.amateurIds.includes(division.id);
        entries.push({
          division,
          partnerMemberId: partnerMember?.id ?? null,
          amateur,
          view: {
            divisionName: division.name,
            partnerName: partnerMember?.display_name ?? null,
            partnerHref: null,
            isAmateur: amateur,
            lookingForPartner: division.team_type === 'doubles' && partnerMember === null,
            pairingNote: null,
          },
        });
      }
    }

    const partnersAfter = new Map(entries.map((e) => [e.division.id, e.partnerMemberId]));
    const fee = this.chargeFor(event, memberId, own, type);
    if (fee !== null) {
      const writeEntries = (registrationId: string, at: string): void => {
        for (const e of entries) {
          eventRegistrations.insertSelection.run(
            `rsel_${newId()}`, at, memberId, at, memberId,
            registrationId, e.division.id, e.partnerMemberId, e.amateur ? 1 : 0,
          );
        }
      };
      const checkout = await paymentService.startEventRegistrationPayment({
        memberId,
        eventId: event.id,
        registrationType: type,
        // A payment for this type the member left unsettled, by withdrawing or
        // being canceled as they paid.
        leftPaymentIds: feesHeldFor(event.id, memberId, type)
          .filter((held) => held.status === 'pending' && !(pending && held.id === own.payment_id))
          .map((held) => held.id),
        amountCents: fee,
        currency: event.currency,
        descriptor: `Event Registration: ${event.title} (${REGISTRATION_TYPE_LABELS[type]})`,
        returnTo: `/events/${encodeURIComponent(eventKey)}`,
        openPaymentId: pending ? own.payment_id : null,
        samePurchase: pending && sameRegistration(own, type, entries, tshirtSize),
        writeRegistration: (paymentId, at) => {
          // The event may have been canceled while the checkout was opening.
          this.requirePublicEvent(eventKey);
          // Read again inside the transaction: the release of an earlier
          // checkout, or an overlapping submit, may have moved the row.
          const row = eventRegistrations.findForMember.get(event.id, memberId) as OwnRegistrationRow | undefined;
          if (row) {
            // The entries this submit replaces, whose partners it may leave. A
            // registration waiting at checkout was canceled just now, by the
            // release of that checkout; a withdrawn one released its partners
            // when it was withdrawn.
            const before = pending || row.status !== 'canceled'
              ? eventRegistrations.listSelectionsForRegistration.all(row.id) as SelectionRow[]
              : [];
            if (eventRegistrations.reactivateWithPayment.run(type, tshirtSize, at, paymentId, at, memberId, row.id).changes === 0) {
              return false;
            }
            eventRegistrations.deleteSelections.run(row.id);
            writeEntries(row.id, at);
            this.releaseLeftPartnersInTx(event, memberId, before, partnersAfter, at);
          } else {
            const registrationId = `reg_${newId()}`;
            eventRegistrations.insertWithPayment.run(
              registrationId, at, memberId, at, memberId,
              event.id, memberId, at, type, tshirtSize, paymentId,
            );
            writeEntries(registrationId, at);
          }
          return true;
        },
        findOpenPaymentId: () => {
          const row = eventRegistrations.findForMember.get(event.id, memberId) as OwnRegistrationRow | undefined;
          return awaitsCheckout(row) ? row.payment_id : null;
        },
      });
      return { branch: 'checkout', redirectUrl: checkout.redirectUrl, eventTitle: event.title };
    }

    // A free type chosen in place of a registration waiting at checkout
    // releases that checkout first, as any changed registration does.
    if (pending) {
      if (!await paymentService.closeEventRegistrationCheckout(own.payment_id)) {
        throw new ConflictError(EVENT_CHECKOUT_UNSETTLED);
      }
    }

    const registrationId = own?.id ?? `reg_${newId()}`;
    transaction(() => {
      // The event may have been canceled while the open checkout was closing.
      this.requirePublicEvent(eventKey);
      if (pending) {
        paymentService.releaseEventRegistrationCheckoutInTx(own.payment_id, memberId);
      }
      let before: SelectionRow[] = [];
      if (own) {
        // A withdrawn registration already released its partners.
        if (own.status !== 'canceled') before = eventRegistrations.listSelectionsForRegistration.all(own.id) as SelectionRow[];
        eventRegistrations.reactivate.run(
          type, 'confirmed', tshirtSize, now, paymentToLink(event.id, memberId, type), now, memberId, own.id,
        );
        eventRegistrations.deleteSelections.run(own.id);
      } else {
        eventRegistrations.insert.run(
          registrationId, now, memberId, now, memberId,
          event.id, memberId, now, type, 'confirmed', tshirtSize,
        );
      }
      for (const e of entries) {
        eventRegistrations.insertSelection.run(
          `rsel_${newId()}`, now, memberId, now, memberId,
          registrationId, e.division.id, e.partnerMemberId, e.amateur ? 1 : 0,
        );
      }
      emailService.sendToMember({
        template: 'event_registration_confirmed',
        params: {
          eventTitle: event.title,
          eventDates: eventDatesPhrase(event.start_date, event.end_date),
          registrationSummary: registrationSummary(event, type, entries.map((e) => e.view), tshirtSize),
        },
        memberId,
        idempotencyKey: `event-registration:${registrationId}:${now}`,
      });
      this.releaseLeftPartnersInTx(event, memberId, before, partnersAfter, now);
      notifyNamedPartnersInTx(registrationId);
    });
    return { branch: 'registered', eventTitle: event.title };
  }

  /**
   * Withdraw the member's own registration, after confirmation, up to the
   * registration cutoff and never once the event is completed. Every current
   * organizer is told.
   */
  async withdrawRegistration(
    memberId: string, eventKey: string, confirmed: boolean,
  ): Promise<{ branch: 'needs_confirmation'; eventTitle: string; isPaid: boolean }
    | { branch: 'withdrawn' | 'own_repeat' | 'not_registered'; eventTitle: string }> {
    const event = this.requirePublicEvent(eventKey);
    const own = eventRegistrations.findForMember.get(event.id, memberId) as OwnRegistrationRow | undefined;
    if (!own || own.status === 'canceled') {
      // The row itself says whether the member's own withdrawal is what left it canceled.
      const repeat = own?.cancel_reason === WITHDRAWN_BY_MEMBER;
      return { branch: repeat ? 'own_repeat' : 'not_registered', eventTitle: event.title };
    }
    // Published results name who competed, so nobody leaves them, even where
    // the cutoff day has not ended.
    assertManageable(event);
    const now = new Date().toISOString();
    if (todayAt(event) > registrationCutoff(event)) {
      throw new ValidationError('Registration has closed. To withdraw now, contact an organizer.');
    }
    if (!confirmed) {
      return { branch: 'needs_confirmation', eventTitle: event.title, isPaid: own.payment_status === 'succeeded' };
    }

    // A registration waiting at checkout ends that checkout first. Once the
    // provider holds it expired, its payment closes with the withdrawal; a
    // checkout the member paid meanwhile stands and settles by its webhook,
    // leaving this registration withdrawn.
    const releasePayment = awaitsCheckout(own) && await paymentService.closeEventRegistrationCheckout(own.payment_id);

    const self = eventRegistrations.findMemberById.get(memberId) as MemberRow | undefined;
    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string }>;
    transaction(() => {
      // The results may have been published, or the event canceled, while the
      // checkout was closing. The closed checkout then settles by its webhook.
      assertManageable(this.requirePublicEvent(eventKey));
      eventRegistrations.cancel.run(WITHDRAWN_BY_MEMBER, now, now, memberId, own.id);
      // The canceled row keeps its entries; everyone whose own entry named
      // this member is left looking for a partner, and told.
      this.releaseEntriesNamingInTx(event, memberId, now, { memberId, type: 'member' });
      if (releasePayment && own.payment_id) {
        paymentService.releaseEventRegistrationCheckoutInTx(own.payment_id, memberId);
      }
      appendAuditEntry({
        actionType: 'event.registration_withdrawn',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { registration_id: own.id },
      });
      for (const o of organizers) {
        emailService.sendToMember({
          template: 'event_registration_withdrawn',
          params: {
            memberName: self?.display_name ?? 'A member',
            eventTitle: event.title,
            eventDates: eventDatesPhrase(event.start_date, event.end_date),
          },
          memberId: o.member_id,
          idempotencyKey: `event-withdrawal:${own.id}:${now}:${o.member_id}`,
        });
      }
    });
    return { branch: 'withdrawn', eventTitle: event.title };
  }

  // The member's own confirmed competitor registration holding a doubles
  // entry, which the partner page changes; not-found for anyone else, and the
  // closed message once registration is not open.
  private requireOwnDoublesRegistration(eventKey: string, memberId: string): {
    event: EventRow; own: OwnRegistrationRow; doubles: SelectionRow[];
  } | { closed: string } {
    const event = this.requirePublicEvent(eventKey);
    const own = eventRegistrations.findForMember.get(event.id, memberId) as OwnRegistrationRow | undefined;
    if (!own || own.status !== 'confirmed') throw new NotFoundError('Registration not found.');
    const doubles = (eventRegistrations.listSelectionsForRegistration.all(own.id) as SelectionRow[])
      .filter((s) => s.team_type === 'doubles');
    if (doubles.length === 0) throw new NotFoundError('Registration not found.');
    if (!isRegistrationOpen(event, new Date().toISOString())) return { closed: PARTNER_CHANGE_CLOSED };
    return { event, own, doubles };
  }

  /**
   * The page where a member chooses or changes the partner on each of their
   * own doubles entries, while registration is open. `form` carries what they
   * submitted, shown again with a refusal or a picker control's request.
   */
  getPartnerPage(
    eventKey: string, memberId: string,
    form?: { input: PartnerInput; message: string | null }, picker?: PickerRequest,
  ): PartnerPageResult {
    const held = this.requireOwnDoublesRegistration(eventKey, memberId);
    if ('closed' in held) return { branch: 'closed', message: held.closed };
    const { event, doubles } = held;
    const base = `/events/${encodeURIComponent(eventKey)}`;
    const formAction = `${base}/registration/partner`;
    const help = doublesHelpFor(event.id, memberId);
    const findPartner = partnerFinder(event.id, memberId, doubles);
    const carried = form?.input.partners ?? doubles
      .filter((s) => s.partner_member_id !== null)
      .map((s) => ({ divisionId: s.discipline_id, memberId: s.partner_member_id ?? '' }));
    const looking = form?.input.lookingDivisionIds
      ?? doubles.filter((s) => s.partner_member_id === null).map((s) => s.discipline_id);
    const divisions = doubles.map((s) => {
      const d = { id: s.discipline_id, name: s.division_name, team_type: s.team_type };
      const partnerPicker = ownPartnerPicker(PARTNER_FORM_ID, formAction, d, memberId, carried, looking.includes(d.id), help, picker, findPartner);
      // A chosen partner is the answer, so the looking tick clears.
      return {
        id: d.id,
        name: d.name,
        partnerPicker,
        ...doublesChoiceView(d, help, looking.includes(d.id) && !partnerPicker.chosenId),
      };
    });
    return {
      branch: 'form',
      page: {
        seo: { title: `Choose Your Partner for ${event.title}`, noindex: true },
        page: {
          sectionKey: 'events', pageKey: 'event_partner', title: 'Choose Your Partner',
          ...searchRefusalMeta(...divisions.map((d) => d.partnerPicker)),
        },
        navigation: { contextLinks: [{ label: `Back to ${event.title}`, href: base }] },
        content: {
          formId: PARTNER_FORM_ID,
          formAction,
          cancelHref: base,
          eventDates: eventDatesPhrase(event.start_date, event.end_date),
          divisions,
          errorMessage: form?.message ?? null,
        },
      },
    };
  }

  /**
   * Save the partner a member chose, or the looking tick, for each of their
   * own doubles entries. A partner left behind is released and told; a newly
   * named one is told once. Submitting what is already held is the member's
   * own repeat: only the member chooses their own partner while registration
   * is open.
   */
  changePartners(memberId: string, eventKey: string, input: PartnerInput): ChangePartnersResult {
    const held = this.requireOwnDoublesRegistration(eventKey, memberId);
    if ('closed' in held) throw new ValidationError(held.closed);
    const { event, own, doubles } = held;
    const self = eventRegistrations.findMemberById.get(memberId) as MemberRow | undefined;
    if (!self) throw new NotFoundError('Member not found.');
    const after = new Map<string, string | null>();
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const findPartner = partnerFinder(event.id, memberId, doubles);
    for (const s of doubles) {
      const division = divisions.find((d) => d.id === s.discipline_id);
      if (!division) continue;
      const chosenId = input.partners.find((p) => p.divisionId === s.discipline_id)?.memberId ?? '';
      const partner = resolveOwnPartner(division, memberId, chosenId, input.lookingDivisionIds.includes(s.discipline_id), findPartner);
      const refusal = checkDivisionEligibility(division, self.gender, partner && { gender: partner.gender });
      if (refusal) throw new ValidationError(refusal);
      after.set(s.discipline_id, partner?.id ?? null);
    }
    const changed = doubles.filter((s) => (after.get(s.discipline_id) ?? null) !== s.partner_member_id);
    const saved = (rows: readonly SelectionRow[]): string => `Your partner for ${rows.map((s) => s.division_name).join(' and ')} is saved.`;
    if (changed.length === 0) return { branch: 'own_repeat', message: saved(doubles) };
    const now = new Date().toISOString();
    transaction(() => {
      for (const s of changed) {
        eventRegistrations.setSelectionPartner.run(after.get(s.discipline_id) ?? null, now, memberId, own.id, s.discipline_id);
      }
      eventRegistrations.touch.run(now, memberId, own.id);
      this.releaseLeftPartnersInTx(event, memberId, changed, after, now);
      notifyNamedPartnersInTx(own.id);
      // The member's own act on their own entry, so the field is named and the
      // partners are not: each partner's entry says who it names now.
      appendAuditEntry({
        actionType: 'event.registration_partner_changed',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { registration_id: own.id, fields: ['partner'] },
      });
    });
    return { branch: 'saved', message: saved(changed) };
  }

  /**
   * A member still entered stopped naming a partner (they registered again
   * with someone else, or changed partner): each such partner whose standing
   * entry named this member there is left looking for a partner, and is told.
   * Call inside the transaction that made the change, after it. `after` maps
   * each division to the partner it now names.
   */
  private releaseLeftPartnersInTx(
    event: EventRow, memberId: string, before: readonly SelectionRow[],
    after: ReadonlyMap<string, string | null>, now: string,
  ): void {
    const left = before.filter((s) => s.partner_member_id !== null && (after.get(s.discipline_id) ?? null) !== s.partner_member_id);
    this.releaseEntriesNamingInTx(event, memberId, now, { memberId, type: 'member' },
      (entry) => left.some((s) => s.discipline_id === entry.discipline_id && s.partner_member_id === entry.member_id));
  }

  /**
   * Clear the standing entries that name this member as doubles partner,
   * leaving each looking for a partner, and tell its entrant. All of them when
   * the member leaves the event, named back or not, since nobody can play with
   * a member who is not entered; `only` narrows them for a member who stays.
   * Call inside the transaction that made the change. `actor` is whoever made
   * it: it is recorded on the entries and in the audit row.
   */
  private releaseEntriesNamingInTx(
    event: EventRow, memberId: string, now: string,
    actor: { memberId: string; type: 'member' | 'admin' },
    only: (entry: NamingEntryRow) => boolean = () => true,
  ): void {
    let entrantName: string | null = null;
    const cleared: Array<{ registration_id: string; division_id: string; member_id: string }> = [];
    const naming = eventRegistrations.listStandingEntriesNamingMember.all(event.id, memberId) as NamingEntryRow[];
    for (const s of naming.filter(only)) {
      eventRegistrations.clearPartnerOnEntry.run(now, actor.memberId, s.registration_id, s.discipline_id, memberId);
      cleared.push({ registration_id: s.registration_id, division_id: s.discipline_id, member_id: s.member_id });
      const partner = eventRegistrations.findMemberById.get(s.member_id) as MemberRow | undefined;
      if (!partner) continue;
      entrantName ??= (eventRegistrations.findMemberById.get(memberId) as MemberRow | undefined)?.display_name ?? 'Your partner';
      emailService.sendToMember({
        template: 'event_partner_left',
        params: {
          memberName: partner.display_name,
          entrantName,
          divisionName: s.division_name,
          eventTitle: event.title,
          eventDates: eventDatesPhrase(event.start_date, event.end_date),
        },
        memberId: partner.id,
        idempotencyKey: `event-partner-left:${s.registration_id}:${s.discipline_id}:${memberId}:${now}`,
      });
    }
    // These entries are other members' own, so what each one said is kept.
    if (cleared.length > 0) {
      appendAuditEntry({
        actionType: 'event.registration_partner_changed',
        actorType: actor.type,
        actorMemberId: actor.memberId,
        entityType: 'event',
        entityId: event.id,
        metadata: {
          fields: ['partner'],
          entries: cleared.map((c) => ({
            ...c, changes: { partner_member_id: { before: memberId, after: null } },
          })),
        },
      });
    }
  }

  /**
   * A member's account is ending: every partner who entered a coming event with
   * them is left looking for a partner and told, as when the member withdraws.
   * A partner already marked attended has played, so their entry stands. Call inside the transaction that ends the account, before the account
   * changes, so the notice can still name them.
   */
  releasePartnersOfEndingAccountInTx(memberId: string, now: string, actor: { memberId: string; type: 'member' | 'admin' }): void {
    const events = eventRegistrations.listUpcomingEventIdsNamingMember.all(memberId, now.slice(0, 10)) as Array<{ event_id: string }>;
    for (const { event_id } of events) {
      const event = eventWrites.findById.get(event_id) as EventRow;
      const underway = lastDayHasCome(event);
      this.releaseEntriesNamingInTx(event, memberId, now, actor, (entry) => !(underway && entry.attended_at));
    }
  }

  /** Stop or resume online registration, without moving the event's status. */
  setRegistrationStatus(actorMemberId: string, eventKey: string, open: boolean): { branch: 'changed' | 'own_repeat' | 'already_held'; isOpen: boolean } {
    const event = this.requireOrganizedEvent(eventKey, actorMemberId);
    if (event.status !== 'reg_open') {
      throw new ValidationError('Online registration can be stopped or resumed only while the event is open for registration.');
    }
    const after = open ? 'open' : 'closed';
    if (event.registration_status === after) {
      const own = findStandingOwnAct(
        actorMemberId, 'event.registration_status_changed', 'event.registration_status_changed', 'event', event.id,
      );
      return { branch: own ? 'own_repeat' : 'already_held', isOpen: open };
    }
    const now = new Date().toISOString();
    transaction(() => {
      eventWrites.setRegistrationStatus.run(after, now, actorMemberId, event.id);
      appendAuditEntry({
        actionType: 'event.registration_status_changed',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { before: event.registration_status, after },
      });
    });
    return { branch: 'changed', isOpen: open };
  }

  // ── Organizer surfaces ─────────────────────────────────────────────────────

  /**
   * The first step of creating an event: free or sanctioned, which cannot be
   * changed after. Below Tier 2 the sanctioned choice is shown closed, saying why.
   */
  getCreateEventChoicePage(actorMemberId: string): PageViewModel<CreateEventChoiceContent> {
    const maySanction = isTier2Plus(actorMemberId);
    return {
      seo: { title: 'Create an Event', noindex: true },
      page: { sectionKey: 'events', pageKey: 'events_create', title: 'Create an Event' },
      content: {
        freeHref: '/events/create/free',
        sanctionedHref: maySanction ? '/events/create/sanctioned' : null,
        sanctionedTierNote: maySanction ? null : `A sanctioned event takes ${TIER_NAMES.tier2} or ${TIER_NAMES.tier3}.`,
        guidelinesHref: SANCTION_GUIDELINES_PATH,
      },
    };
  }

  /** The free or the sanctioned creation form, empty or carrying what was typed. */
  getCreateEventPage(
    actor: { userId: string; slug: string },
    kind: CreateEventKind,
    form?: {
      values: EventFormValues; consent: ContactConsent;
      fieldErrors?: Record<string, string>; message?: string; tone?: 'no' | 'info';
    },
  ): PageViewModel<CreateEventContent> {
    const values = form?.values ?? emptyEventForm();
    const isSanctionedForm = kind === 'sanctioned';
    const title = isSanctionedForm ? 'Create a Sanctioned Event' : 'Create a Free Event';
    return {
      seo: { title, noindex: true },
      page: {
        sectionKey: 'events',
        pageKey: isSanctionedForm ? 'events_create_sanctioned' : 'events_create_free',
        title,
      },
      content: {
        formAction: isSanctionedForm ? '/events/create/sanctioned' : '/events/create/free',
        cancelHref: `/members/${encodeURIComponent(actor.slug)}`,
        values,
        fieldErrors: form?.fieldErrors ?? {},
        errorMessage: form?.message ?? null,
        errorTone: form?.tone ?? 'no',
        isSanctionedForm,
        countryOptions: locationPickers(values.country, '').countryOptions,
        timeZoneOptions: timeZoneOptions(values.timeZone),
        guidelinesHref: SANCTION_GUIDELINES_PATH,
        slugPrefix: `#event_${/^\d{4}-/.test(values.startDate) ? values.startDate.slice(0, 4) : 'YYYY'}_`,
        contactConsent: contactConsentView(
          actor.userId, 'event organizer', form?.consent, form?.fieldErrors?.show_email ?? null,
        ),
      },
    };
  }

  /**
   * Create an event, its permanent hashtag and the creator's organizer row in
   * one transaction. A free event opens for registration at once and emails its
   * organizers; a sanctioned one waits in draft for its sanction request.
   */
  createEvent(
    actorMemberId: string, submitted: EventFormValues, consent: ContactConsent = NO_CONTACT_CONSENT,
  ): CreateEventResult {
    if (!hasTier1Benefits(actorMemberId)) {
      throw new ForbiddenError(`Creating an event is a ${TIER_NAMES.tier1} benefit.`);
    }
    // The free form asks only the basics: a free event is never a Worlds, and
    // its registration options are set later on the manage page.
    const values: EventFormValues = submitted.eventType === 'sanctioned' ? submitted : {
      ...submitted,
      isWorlds: false, registrationDeadline: '', tshirtSizeCollected: false, attendeeRegistrationOpen: false,
    };
    const fieldErrors: Record<string, string> = {};
    const isSanctioned = values.eventType === 'sanctioned';
    if (values.eventType !== 'free' && values.eventType !== 'sanctioned') {
      fieldErrors.event_type = 'Choose a free event or a sanctioned event.';
    } else if (isSanctioned && !isTier2Plus(actorMemberId)) {
      fieldErrors.event_type = `A sanctioned event, and any registration fee, takes ${TIER_NAMES.tier2} or ${TIER_NAMES.tier3}.`;
    }
    const details = readEventDetails(values, isSanctioned, fieldErrors);

    // A typed hashtag folds by the one rule; left blank, it is made from the
    // title, without the event's own year, which the hashtag already carries,
    // and a Worlds takes its standard form from the host country.
    const year = details.startDate.slice(0, 4);
    // The field holds only the part after the year; a whole hashtag pasted into
    // it loses its `#event_{year}_` rather than repeating it, and the fold notice
    // below shows the creator the result before anything is saved.
    const typedSlug = stripStandardPrefix(values.slug, 'event');
    const typedCheck = typedSlug ? checkTypedSlug(typedSlug, 'event') : null;
    let slug = '';
    if (typedCheck) {
      if (typedCheck.ok) {
        slug = typedCheck.slug;
        const worldsRefusal = worldsSlugRefusal(values.isWorlds, slug);
        if (worldsRefusal) fieldErrors.slug = worldsRefusal;
      } else {
        fieldErrors.slug = typedCheck.message;
      }
    } else {
      slug = suggestEventSlug(details.title, year, details.country, values.isWorlds);
      const madeCheck = slug ? checkTypedSlug(slug, 'event') : null;
      if (!madeCheck || !madeCheck.ok) {
        slug = '';
        if (!fieldErrors.title) fieldErrors.slug = 'We could not make a hashtag from the title. Please enter one.';
      }
    }

    if (!consent.email && !contactEmailShown(actorMemberId)) fieldErrors.show_email = CONTACT_CONSENT_REFUSAL.createEvent;

    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Please fix the errors below.', { fieldErrors });
    }

    const tagNormalized = `#event_${year}_${slug}`;
    const eventKey = tagNormalized.slice(1);

    const existing = mediaTags.findTagByNormalized.get(tagNormalized) as { id: string } | undefined;
    if (existing) {
      // The creator's own first submit made this event: report it rather than a
      // collision. Any field that differs makes it a different event.
      const own = eventWrites.findByStandardTag.get(tagNormalized) as EventRow | undefined;
      const creation = own && eventOrganizers.isCurrentOrganizer.get(own.id, actorMemberId)
        ? findOwnLatestAudit(actorMemberId, 'event.created', 'event', own.id)
        : null;
      if (own && creation) {
        // What the first submit made, read from its own record: the event may
        // have opened, started or ended since.
        const first = JSON.parse(creation.metadata_json) as { status: string; sanctioned_path: boolean };
        if (isSameCreation(own, first.sanctioned_path, details, isSanctioned)) {
          const state = createdEventState({
            status: first.status, start_date: details.startDate, end_date: details.endDate, time_zone: details.timeZone,
          }, new Date(creation.occurred_at));
          return { branch: 'own_repeat', eventKey, state };
        }
      }
      return { branch: 'tag_conflict', tagNormalized, suggestion: collisionSuggestion(year, slug, details.city) };
    }

    // Last before creating, so the creator is never asked to confirm a hashtag
    // the next submit would refuse. Capitals alone are lowered silently.
    if (typedSlug && slug !== values.slug.trim().toLowerCase()) {
      return { branch: 'slug_folded', slug };
    }

    const createdAt = new Date();
    const now = createdAt.toISOString();
    const tagId = `tag_${newId()}`;
    const eventId = `evt_${newId()}`;
    const status = isSanctioned ? 'draft' : 'reg_open';
    const state = createdEventState({
      status, start_date: details.startDate, end_date: details.endDate, time_zone: details.timeZone,
    }, createdAt);
    try {
      transaction(() => {
        mediaTags.insertStandardTag.run(
          tagId, now, actorMemberId, now, actorMemberId,
          tagNormalized, tagNormalized, 'event',
        );
        eventWrites.insertEvent.run(
          eventId, now, actorMemberId, now, actorMemberId,
          details.title, details.description, details.startDate, details.endDate,
          details.startTime, details.endTime, details.timeZone,
          details.city, details.region, details.country,
          details.registrationDeadline, details.tshirtSizeCollected ? 1 : 0,
          details.attendeeRegistrationOpen ? 1 : 0,
          status, isSanctioned ? null : now, 'USD',
          details.competitorFeeCents, details.attendeeFeeCents,
          tagId,
        );
        if (!agreeToContactInTx(actorMemberId, consent)) {
          throw new ValidationError('Please fix the errors below.', { fieldErrors: { show_email: CONTACT_CONSENT_REFUSAL.createEvent } });
        }
        eventOrganizers.insertRow.run(
          `eorg_${newId()}`, now, actorMemberId, now, actorMemberId,
          eventId, actorMemberId, 'organizer', now,
        );
        appendAuditEntry({
          actionType: 'event.created',
          actorType: 'member',
          actorMemberId,
          entityType: 'event',
          entityId: eventId,
          metadata: { tag_normalized: tagNormalized, status, sanctioned_path: isSanctioned },
        });
        // A free event is open the moment it exists, so its organizers are told
        // now, one already over that it is not listed as upcoming; a sanctioned
        // one is announced when its sanction is approved.
        if (!isSanctioned) {
          emailService.sendToMember({
            template: 'event_created_confirmation',
            params: {
              eventTitle: details.title, eventDates: eventDatesPhrase(details.startDate, details.endDate),
              isOver: state === 'over',
            },
            memberId: actorMemberId,
            idempotencyKey: `event-created:${eventId}:${actorMemberId}`,
          });
        }
        // An event already over is not opening for registration, so the feed
        // first hears of it when its results are published.
        if (state === 'open' || state === 'under_way') {
          newsService.emitAutomaticItem({
            newsType: 'event_published',
            entityType: 'event',
            entityId: eventId,
            ...eventItemText('opened', {
              title: details.title, start_date: details.startDate, end_date: details.endDate,
              city: details.city, region: details.region, country: details.country,
            }),
            publishedAt: now,
            actorId: actorMemberId,
            nowIso: now,
          });
        }
      });
    } catch (err) {
      if ((err as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE'
        && mediaTags.findTagByNormalized.get(tagNormalized)) {
        return { branch: 'tag_conflict', tagNormalized, suggestion: collisionSuggestion(year, slug, details.city) };
      }
      throw err;
    }
    return { branch: 'created', eventKey, state };
  }

  /**
   * The organizers' page for one event: its details form, its divisions with the
   * division form, and its organizers. `query` carries the division form's
   * chosen game, or the division being edited, since choosing a game is what
   * decides which parts the form offers.
   */
  getManageEventPage(
    eventKey: string,
    viewerMemberId: string,
    query: { game?: string; customName?: string; customDiscipline?: string; editDivision?: string } = {},
    opts: {
      notice?: OutcomeNoticeView | null;
      detailsForm?: { values: EventFormValues; fieldErrors: Record<string, string>; message: string };
      /** A refused competition form, drawn again with what was chosen on it. */
      divisionForm?: DivisionInput;
      /** A control of the organizer picker, drawing the page again with nothing saved. */
      organizerPicker?: PickerRequest;
    } = {},
  ): PageViewModel<ManageEventContent> {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    const base = `/events/${encodeURIComponent(event.tag_normalized.slice(1))}`;
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const games = eventWrites.listGames.all() as GameRow[];
    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{
      member_id: string; added_at: string; display_name: string; slug: string;
    }>;
    const isSole = organizers.length <= 1;
    const isDraft = event.status === 'draft';
    const isPublic = event.status === 'reg_open' || event.status === 'closed' || event.status === 'completed';
    const canChange = !isTerminal(event);
    const canEdit = event.status !== 'canceled';

    // A refused competition comes back on the step that was refused: an existing
    // one on its own form, a new one on its parts, or on the choice of game when
    // that is what was refused. One no longer there to change gets no form.
    const typed = opts.divisionForm ?? null;
    const editingId = typed ? typed.divisionId : query.editDivision;
    const editing = editingId
      ? divisions.find((d) => d.id === editingId && (!typed || d.confirmed_count === 0)) ?? null
      : null;
    const choice = !typed
      ? { game: query.game, customName: query.customName, customDiscipline: query.customDiscipline }
      : typed.divisionId ? {}
        : { game: typed.gameId || 'custom', customName: typed.customName, customDiscipline: typed.customDiscipline };
    const isCustomGame = choice.game === 'custom';
    const partsStep = editing
      ? divisionPartsStep(base, games, { gameId: editing.game_id, customName: editing.custom_game_name, customDiscipline: editing.discipline_category }, editing, false, typed)
      : choice.game && (!typed || namesAGame(typed))
        ? divisionPartsStep(base, games, {
          gameId: isCustomGame ? null : choice.game,
          customName: isCustomGame ? (choice.customName ?? '').trim() : null,
          customDiscipline: isCustomGame ? (choice.customDiscipline ?? '') : null,
        }, null, false, typed)
        : null;

    const stored = eventRowToForm(event);
    const showFees = !isFreeEvent(event);
    const canEditFees = showFees && isDraft;
    // Fixed fees show as stored, whatever a refused form carried, so the form
    // as it comes back can be saved.
    const values = {
      ...(opts.detailsForm?.values ?? stored),
      ...(showFees && !canEditFees ? { competitorFee: stored.competitorFee, spectatorFee: stored.spectatorFee } : {}),
    };
    const nowIso = new Date().toISOString();
    const resultsState = readResultsState(event.id);
    const listingState = {
      ...event,
      not_held: resultsState.notHeld ? 1 : 0,
      // As the public lists read it, so both show one badge.
      owes_no_results: event.sanction_status !== 'approved' && event.status !== 'completed'
        && divisions.length === 0 && !resultsState.hasResults ? 1 : 0,
      has_enterable_division: this.hasEnterableDivision(event.id) ? 1 : 0,
    };
    const organizerPicker = canEdit && organizers.length < ORGANIZER_CAP
      ? buildMemberPicker({
        formId: ADD_ORGANIZER_FORM_ID,
        formAction: `${base}/organizers`,
        fieldName: 'member_id',
        fieldKey: 'organizer',
        label: 'Organizer',
        searchLabel: "New organizer's name",
        openLabel: 'Add Organizer',
        rowAction: { label: 'Add Organizer', completes: true, ariaLabel: (name) => `Add Organizer: ${name}` },
        chosen: null,
        intent: opts.organizerPicker?.intent ?? null,
        openOnLoad: true,
        query: opts.organizerPicker?.query ?? '',
        search: runPickerSearch(opts.organizerPicker, 'organizer', viewerMemberId, organizers.map((o) => o.member_id)),
        notFoundHint: 'Anyone who already organizes this event is listed above.',
      })
      : null;
    return {
      seo: { title: `Manage ${event.title}`, noindex: true },
      page: {
        sectionKey: 'events',
        pageKey: 'event_manage',
        title: `Manage ${event.title}`,
        ...(canChange ? { intro: 'Every organizer of this event can change its details, its competitions and its organizers.' } : {}),
        ...searchRefusalMeta(organizerPicker),
      },
      navigation: { contextLinks: [{ label: 'Back to My Profile', href: `/members/${encodeURIComponent(this.slugFor(organizers, viewerMemberId))}` }] },
      content: {
        notice: opts.notice ?? null,
        eventTitle: event.title,
        // The badge the public page shows, so an organizer never reads that
        // registration is open while the page turns members away.
        statusLabel: eventStatusBadge(listingState, nowIso).text,
        typeLabel: isFreeEvent(event) ? 'Free event' : 'Sanctioned event',
        hashtag: event.tag_normalized,
        publicHref: isPublic ? base : null,
        isNotYetPublic: !isPublic && event.status !== 'canceled',
        canEdit,
        canChange,
        showCompetitions: canChange || divisions.length > 0,
        detailsAction: `${base}/edit`,
        detailsMessage: opts.detailsForm?.message ?? null,
        fieldErrors: opts.detailsForm?.fieldErrors ?? {},
        values,
        countryOptions: locationPickers(values.country, '').countryOptions,
        timeZoneOptions: timeZoneOptions(values.timeZone),
        showFees,
        canEditFees,
        divisions: divisions.map((d) => ({
          id: d.id,
          name: d.name,
          prizeLabel: d.offers_prize_money === 1 ? 'Offers prize money' : null,
          isLocked: d.confirmed_count > 0,
          editHref: `${base}/manage?editDivision=${encodeURIComponent(d.id)}#division-form`,
          removeAction: `${base}/divisions/${encodeURIComponent(d.id)}/remove`,
        })),
        gameGroups: gameOptionGroups(games, choice.game ?? null),
        isCustomGame,
        chooseGameAction: `${base}/manage`,
        customGameName: isCustomGame ? choice.customName ?? '' : '',
        disciplineOptions: DISCIPLINE_OPTIONS.map((o) => ({ ...o, selected: o.value === choice.customDiscipline })),
        partsStep,
        organizers: organizers.map((o) => ({
          name: o.display_name,
          memberId: o.member_id,
          profileHref: `/members/${encodeURIComponent(o.slug)}`,
          addedOn: o.added_at.slice(0, 10),
          isSelf: o.member_id === viewerMemberId,
          // The viewer leaves by stepping down, which the sole organizer cannot.
          canRemove: canEdit && o.member_id !== viewerMemberId,
          removeAction: `${base}/organizers/remove`,
        })),
        organizerCap: ORGANIZER_CAP,
        addOrganizerAction: `${base}/organizers`,
        addOrganizerFormId: ADD_ORGANIZER_FORM_ID,
        organizerPicker,
        stepDownAction: isSole || !canEdit ? null : `${base}/step-down`,
        onlineRegistration: event.status === 'reg_open'
          ? event.registration_status === 'open'
            ? { statusLabel: isRegistrationOffered(listingState, nowIso) ? 'Open' : 'Closed', action: `${base}/registration-status`, setTo: 'closed', buttonLabel: 'Stop Taking Registrations' }
            : { statusLabel: 'Stopped', action: `${base}/registration-status`, setTo: 'open', buttonLabel: 'Resume Registrations' }
          : null,
        // A canceled event asks for nothing more, so only a sanction it was
        // granted still says anything true about it.
        sanction: isFreeEvent(event) || (event.status === 'canceled' && event.sanction_status !== 'approved')
          ? null
          : (() => {
            const canRequest = this.sanctionClosedText(event) === null;
            const tierOk = isTier2Plus(viewerMemberId);
            return {
              statusLine: sanctionStatusLine(event),
              requestHref: canRequest && tierOk ? `${base}/sanction` : null,
              tierNote: canRequest && !tierOk ? SANCTION_TIER_NOTE : null,
            };
          })(),
        results: ATTENDANCE_STATUSES.includes(event.status)
          ? (() => {
            const obligations = this.getEventObligations(event);
            const open = lastDayHasCome(event);
            const hasResults = (eventResults.countEntries.get(event.id) as { n: number }).n > 0;
            const deadline = formatDateDisplay(obligations.deadline, { style: 'long' });
            // Only sanctioning sets a deadline, and only while results are still owed.
            const deadlineApplies = obligations.isSanctioned
              && !resultsObligationMet(true, readResultsState(event.id));
            return {
              statusLine: !open
                ? `Results can be uploaded from the event's last day, ${event.end_date}.`
                : hasResults
                  ? 'Results are published on the event page. You can upload results for a competition that has none yet, and confirm who attended.'
                  : deadlineApplies
                    ? `Upload the results, then confirm who attended. Results are due by ${deadline}.`
                    : 'Upload the results, then confirm who attended.',
              badge: obligations.showBadge ? SANCTION_BADGE_TEXT : null,
              uploadHref: open ? `${base}/results` : null,
              attendanceHref: open ? `${base}/attendance` : null,
              notHeldHref: canMarkNotHeld(event, readResultsState(event.id)) ? `${base}/not-held` : null,
              summaryLine: obligations.summaryOwed
                ? `Send a short summary of the event to the IFPA announce list by ${deadline}, marked as this event's summary on the Send Announcement form.`
                : null,
              summaryHref: obligations.summaryOwed && isTier2Plus(viewerMemberId)
                ? `/members/${encodeURIComponent(this.slugFor(organizers, viewerMemberId))}/announce`
                : null,
            };
          })()
          : null,
        participants: isPublic || event.status === 'canceled'
          ? {
            participantsHref: `${base}/participants`,
            summaryHref: `${base}/summary`,
            running: isPublic ? { emailHref: `${base}/email`, checkInHref: `${base}/check-in-sheet` } : null,
          }
          : null,
        sentEmailsHref: event.status === 'canceled' && emailArchives.listForEvent.get(event.id) !== undefined
          ? `${base}/email#sent-emails`
          : null,
        closeRegistrationAction: event.status === 'reg_open' ? `${base}/close-registration` : null,
        cancelEventAction: event.status === 'completed' || event.status === 'canceled' ? null : `${base}/cancel`,
        deleteEventAction: this.deletionBlockedText(event) === null ? `${base}/delete` : null,
        terminalNote: event.status === 'canceled'
          ? 'This event was canceled. Its record is kept, and it takes no further changes.'
          : event.status === 'completed' ? 'This event\'s results are published, so it can no longer be canceled or deleted.' : null,
        coverPhoto: this.coverPhotoSection(event, base, viewerMemberId),
      },
    };
  }

  // The manage page's Cover Photo section. The upload follows the Share Media
  // gate, Tier 1 benefits; any organizer may remove the cover. A canceled event
  // takes no changes.
  private coverPhotoSection(event: EventRow, base: string, viewerMemberId: string): CoverPhotoSection {
    const cover = eventCoverPhotos([event.id]).get(event.id) ?? null;
    const mayChange = event.status !== 'canceled';
    const mayUpload = mayChange && hasTier1Benefits(viewerMemberId);
    return {
      thumbUrl: cover?.thumbUrl ?? null,
      thumbAlt: cover ? coverPhotoImage(cover, event.title).alt : '',
      uploadAction: mayUpload ? `${base}/cover-photo` : null,
      tierNote: mayChange && !mayUpload ? COVER_PHOTO_TIER_NOTE : null,
      removeAction: mayChange && cover ? `${base}/cover-photo/remove` : null,
    };
  }

  /**
   * Upload a photo and make it the event's cover. The photo is the organizer's
   * own, tagged with the event's hashtag, through the Share Media photo path;
   * the upload runs before, and outside, the transaction that moves the
   * pointer. The earlier cover photo, if any, stays in the gallery. The same
   * file submitted again is the first submit's success.
   */
  async uploadCoverPhoto(uploader: CoverPhotoUploader, eventKey: string, file: CoverPhotoFile): Promise<CoverPhotoChange> {
    const event = this.requireOrganizedEvent(eventKey, uploader.memberId);
    if (event.status === 'canceled') {
      return { branch: 'refused', message: 'This event is canceled, so it can no longer be changed.', httpStatus: 422 };
    }
    const upload = await uploadEntityCoverPhoto(uploader, event.tag_normalized, file);
    if (upload.status === 'refused') return refusedCoverChange(upload);
    return this.pointCoverAt(uploader.memberId, eventKey, upload.mediaId);
  }

  // Move the event's cover pointer to a photo that carries its hashtag. A
  // pointer already there is this organizer's own standing act, or a state
  // another act left.
  private pointCoverAt(actorMemberId: string, eventKey: string, mediaId: string): CoverPhotoChange {
    return transaction((): CoverPhotoChange => {
      const event = this.requireOrganizedEvent(eventKey, actorMemberId);
      const current = (eventWrites.findCoverMediaId.get(event.id) as { cover_media_id: string | null }).cover_media_id;
      if (current === mediaId) {
        const own = findStandingOwnAct(
          actorMemberId, 'event.cover_photo_set', 'event.cover_photo_removed', 'event', event.id,
          { metadataKey: 'media_id', id: mediaId },
        );
        return { branch: own ? 'own_repeat' : 'already_held' };
      }
      if (!isCoverCandidate(mediaId, event.tag_normalized)) {
        return { branch: 'refused', message: 'That photo does not carry the event\'s hashtag.', httpStatus: 422 };
      }
      const now = new Date().toISOString();
      eventWrites.setCoverMedia.run(mediaId, now, actorMemberId, event.id);
      appendAuditEntry({
        actionType: 'event.cover_photo_set',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { media_id: mediaId, previous_media_id: current },
      });
      return { branch: 'changed' };
    });
  }

  /**
   * Clear the event's cover pointer. Any current organizer may, whatever their
   * tier. The photo itself is not deleted; it stays in the gallery. Removing a
   * cover already gone repeats cleanly.
   */
  removeCoverPhoto(actorMemberId: string, eventKey: string): CoverPhotoChange {
    const event = this.requireOrganizedEvent(eventKey, actorMemberId);
    if (event.status === 'canceled') {
      return { branch: 'refused', message: 'This event is canceled, so it can no longer be changed.', httpStatus: 422 };
    }
    return transaction((): CoverPhotoChange => {
      const current = (eventWrites.findCoverMediaId.get(event.id) as { cover_media_id: string | null }).cover_media_id;
      if (current === null) {
        const own = findStandingOwnAct(actorMemberId, 'event.cover_photo_removed', 'event.cover_photo_set', 'event', event.id);
        return { branch: own ? 'own_repeat' : 'already_held' };
      }
      const now = new Date().toISOString();
      eventWrites.setCoverMedia.run(null, now, actorMemberId, event.id);
      appendAuditEntry({
        actionType: 'event.cover_photo_removed',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { previous_media_id: current },
      });
      return { branch: 'changed' };
    });
  }

  /**
   * Save the details form. A submission that changes nothing writes nothing. One
   * asking for another fee once fees are fixed, as a form opened before the
   * request went in can, is refused whole rather than saved without it.
   */
  updateEventDetails(actorMemberId: string, eventKey: string, values: EventFormValues): { branch: 'updated' | 'unchanged' } {
    const event = this.requireOrganizedEvent(eventKey, actorMemberId);
    assertNotCanceled(event);
    const isSanctioned = !isFreeEvent(event);
    const fieldErrors: Record<string, string> = {};
    // Fees are fixed once the sanction request is in: the approval decides them.
    const feesEditable = isSanctioned && event.status === 'draft';
    const details = readEventDetails(
      feesEditable ? values : { ...values, competitorFee: centsToInput(event.competitor_fee_cents), spectatorFee: centsToInput(event.attendee_fee_cents) },
      isSanctioned,
      fieldErrors,
    );
    checkLastDayAgainstResults(event, details, fieldErrors);
    if (isSanctioned && !feesEditable && (
      asksForAnotherFee(values.competitorFee, event.competitor_fee_cents)
      || asksForAnotherFee(values.spectatorFee, event.attendee_fee_cents)
    )) {
      throw new ValidationError(FEES_FIXED_MESSAGE, { fieldErrors });
    }
    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Please fix the errors below.', { fieldErrors });
    }

    const changes: Record<string, { before: unknown; after: unknown }> = {};
    const note = (field: string, before: unknown, after: unknown): void => {
      if (before !== after) changes[field] = { before, after };
    };
    note('title', event.title, details.title);
    note('description', event.description, details.description);
    note('start_date', event.start_date, details.startDate);
    note('end_date', event.end_date, details.endDate);
    note('start_time', event.start_time, details.startTime);
    note('end_time', event.end_time, details.endTime);
    note('time_zone', event.time_zone, details.timeZone);
    note('city', event.city, details.city);
    note('region', event.region, details.region);
    note('country', event.country, details.country);
    note('registration_deadline', event.registration_deadline, details.registrationDeadline);
    note('is_tshirt_size_collected', event.is_tshirt_size_collected, details.tshirtSizeCollected ? 1 : 0);
    note('is_attendee_registration_open', event.is_attendee_registration_open, details.attendeeRegistrationOpen ? 1 : 0);
    note('competitor_fee_cents', event.competitor_fee_cents, details.competitorFeeCents);
    note('attendee_fee_cents', event.attendee_fee_cents, details.attendeeFeeCents);
    if (Object.keys(changes).length === 0) return { branch: 'unchanged' };

    const now = new Date().toISOString();
    transaction(() => {
      eventWrites.updateEventDetails.run(
        details.title, details.description, details.startDate, details.endDate,
        details.startTime, details.endTime, details.timeZone,
        details.city, details.region, details.country, details.registrationDeadline,
        details.tshirtSizeCollected ? 1 : 0, details.attendeeRegistrationOpen ? 1 : 0,
        details.competitorFeeCents, details.attendeeFeeCents,
        now, actorMemberId, event.id,
      );
      appendAuditEntry({
        actionType: 'event.details_edited',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { changes },
      });
      this.rewordNewsInTx(event, details, actorMemberId, now);
    });
    return { branch: 'updated' };
  }

  // The event's own news items name it, its dates and its place, so a change of
  // any of those reaches them in the same transaction.
  private rewordNewsInTx(event: EventRow, details: EventDetails, actorId: string, nowIso: string): void {
    newsService.rewordEventItems({
      eventId: event.id,
      before: event,
      after: {
        title: details.title, start_date: details.startDate, end_date: details.endDate,
        city: details.city, region: details.region, country: details.country,
      },
      actorId,
      nowIso,
    });
  }

  /** Add a division, or change an existing one's parts. */
  saveDivision(actorMemberId: string, eventKey: string, input: DivisionInput): { branch: 'added' | 'changed' | 'unchanged' } {
    const event = this.requireOrganizedEvent(eventKey, actorMemberId);
    assertManageable(event);
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const existing = input.divisionId ? divisions.find((d) => d.id === input.divisionId) : undefined;
    if (input.divisionId && !existing) throw new ValidationError('That competition is no longer on this event.');
    if (existing && existing.confirmed_count > 0) {
      throw new ValidationError(`${existing.name} has a confirmed registration, so it can no longer be changed here. To change it, use Contact IFPA Admin on your profile.`);
    }

    // An existing division keeps its game; only its parts change.
    const gameSource = existing
      ? { gameId: existing.game_id, customName: existing.custom_game_name, customDiscipline: existing.discipline_category }
      : gameSourceOf(input);
    const resolved = resolveDivisionGame(gameSource);
    const parts = validateDivisionParts(resolved, input);
    const name = divisionName(parts.divisionClass, parts.gender, parts.teamType, resolved.gameName);

    const clash = divisions.find((d) => d.name.toLowerCase() === name.toLowerCase() && d.id !== existing?.id);
    if (clash) {
      // The same division submitted twice is the first submit's success.
      if (!existing && clash.offers_prize_money === (parts.offersPrizeMoney ? 1 : 0)
        && findOwnLatestAudit(actorMemberId, 'event.division_added', 'event', event.id)) {
        return { branch: 'added' };
      }
      throw new ValidationError(`This event already has a competition named ${clash.name}.`);
    }

    const now = new Date().toISOString();
    if (existing) {
      const changes: Record<string, { before: unknown; after: unknown }> = {};
      const note = (field: string, before: unknown, after: unknown): void => {
        if (before !== after) changes[field] = { before, after };
      };
      note('name', existing.name, name);
      note('team_type', existing.team_type, parts.teamType);
      note('gender_eligibility', existing.gender_eligibility, parts.gender);
      note('division_class', existing.division_class, parts.divisionClass);
      note('offers_prize_money', existing.offers_prize_money, parts.offersPrizeMoney ? 1 : 0);
      if (Object.keys(changes).length === 0) return { branch: 'unchanged' };
      transaction(() => {
        eventWrites.updateDivision.run(
          name, parts.teamType, parts.gender, parts.divisionClass, parts.offersPrizeMoney ? 1 : 0,
          now, actorMemberId, existing.id, event.id,
        );
        appendAuditEntry({
          actionType: 'event.division_changed',
          actorType: 'member',
          actorMemberId,
          entityType: 'event',
          entityId: event.id,
          metadata: { division_id: existing.id, changes },
        });
      });
      return { branch: 'changed' };
    }

    const divisionId = `edisc_${newId()}`;
    transaction(() => {
      const next = (eventWrites.nextDivisionSortOrder.get(event.id) as { next: number }).next;
      eventWrites.insertDivision.run(
        divisionId, now, actorMemberId, now, actorMemberId,
        event.id, name, resolved.discipline, resolved.gameId, resolved.customName,
        parts.teamType, parts.gender, parts.divisionClass, parts.offersPrizeMoney ? 1 : 0, next,
      );
      appendAuditEntry({
        actionType: 'event.division_added',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { division_id: divisionId, name, offers_prize_money: parts.offersPrizeMoney },
      });
    });
    return { branch: 'added' };
  }

  /** Remove a division, after the organizer has confirmed it. */
  removeDivision(
    actorMemberId: string, eventKey: string, divisionId: string, confirmed: boolean,
  ): { branch: 'needs_confirmation'; eventTitle: string; divisionName: string } | { branch: 'removed' | 'own_repeat' | 'already_held' } {
    const event = this.requireOrganizedEvent(eventKey, actorMemberId);
    assertManageable(event);
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const division = divisions.find((d) => d.id === divisionId);
    if (!division) {
      const own = findOwnLatestAudit(actorMemberId, 'event.division_removed', 'event', event.id);
      return { branch: own ? 'own_repeat' : 'already_held' };
    }
    if (division.confirmed_count > 0) {
      throw new ValidationError(`${division.name} has a confirmed registration, so it can no longer be removed here. To remove it, use Contact IFPA Admin on your profile.`);
    }
    if (!confirmed) return { branch: 'needs_confirmation', eventTitle: event.title, divisionName: division.name };
    transaction(() => {
      const entries = (eventRegistrations.listSelectionsForDivision.all(division.id) as RemovedEntryRow[])
        .filter((e) => e.status !== 'confirmed');
      const exceptionId = this.closeResultsExceptionItemInTx(division.id, event.id, actorMemberId, new Date().toISOString());
      eventRegistrations.deleteUnconfirmedSelectionsForDivision.run(division.id);
      eventWrites.deleteDivision.run(division.id, event.id);
      appendAuditEntry({
        actionType: 'event.division_removed',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: {
          division_id: division.id, name: division.name,
          // The id alone: the organizer's reason is theirs and never logged.
          results_exception_id: exceptionId,
          changes: auditChangesBetween(division, null, DIVISION_COLUMNS).forAudit(),
          entries: entries.map(removedEntryForAudit),
        },
      });
    });
    return { branch: 'removed' };
  }

  /** Add a member as an organizer: a member the organizer picker's search can offer, by id. */
  addOrganizer(actorMemberId: string, eventKey: string, memberId: string): { branch: 'added' | 'own_repeat' | 'already_held'; name: string } {
    const event = this.requireOrganizedEvent(eventKey, actorMemberId);
    assertNotCanceled(event);
    if (memberId.trim() === '') throw new ValidationError('Search for the member by name, then press Add Organizer.');
    const member = findSearchableMember(memberId);
    if (!member) throw new ValidationError('Only a footbag.org member listed in member search can be added as an organizer.');

    if (eventOrganizers.findRow.get(event.id, member.id)) {
      const own = findStandingOwnAct(
        actorMemberId, 'event.organizer_assigned', 'event.organizer_removed', 'event', event.id,
        { metadataKey: 'organizer_member_id', id: member.id },
      );
      return { branch: own ? 'own_repeat' : 'already_held', name: member.display_name };
    }

    const now = new Date().toISOString();
    const rowId = `eorg_${newId()}`;
    const actorName = (eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string; display_name: string }>)
      .find((o) => o.member_id === actorMemberId)?.display_name ?? 'An organizer';
    transaction(() => {
      const count = (eventOrganizers.countLiveForEvent.get(event.id) as { c: number }).c;
      if (count >= ORGANIZER_CAP) {
        throw new ValidationError(`This event already has ${ORGANIZER_CAP} organizers, the most an event can have.`);
      }
      if (!contactEmailShown(member.id)) {
        throw new ValidationError(contactHiddenRefusal(member.display_name, 'event organizer'));
      }
      eventOrganizers.insertRow.run(
        rowId, now, actorMemberId, now, actorMemberId,
        event.id, member.id, 'organizer', now,
      );
      appendAuditEntry({
        actionType: 'event.organizer_assigned',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { organizer_member_id: member.id },
      });
      emailService.sendToMember({
        template: 'event_organizer_added',
        params: { actorName, eventTitle: event.title, eventDates: eventDatesPhrase(event.start_date, event.end_date) },
        memberId: member.id,
        idempotencyKey: `event-organizer-added:${rowId}`,
      });
    });
    return { branch: 'added', name: member.display_name };
  }

  /**
   * Remove another organizer, after confirmation. An organizer leaves an event
   * themselves by stepping down, never through this.
   */
  removeOrganizer(
    actorMemberId: string, eventKey: string, memberId: string, confirmed: boolean,
  ): { branch: 'needs_confirmation'; eventTitle: string; name: string } | { branch: 'removed' | 'own_repeat' | 'already_held' } {
    const event = this.requireOrganizedEvent(eventKey, actorMemberId);
    assertNotCanceled(event);
    if (memberId === actorMemberId) {
      throw new ValidationError('To leave this event yourself, use Step Down as Organizer.');
    }
    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string; display_name: string }>;
    const target = organizers.find((o) => o.member_id === memberId);
    if (!target || !eventOrganizers.findRow.get(event.id, memberId)) {
      const own = findStandingOwnAct(
        actorMemberId, 'event.organizer_removed', 'event.organizer_assigned', 'event', event.id,
        { metadataKey: 'organizer_member_id', id: memberId },
      );
      return { branch: own ? 'own_repeat' : 'already_held' };
    }
    if (!confirmed) return { branch: 'needs_confirmation', eventTitle: event.title, name: target.display_name };
    transaction(() => {
      eventOrganizers.deleteRow.run(event.id, memberId);
      appendAuditEntry({
        actionType: 'event.organizer_removed',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { organizer_member_id: memberId },
      });
    });
    return { branch: 'removed' };
  }

  /** Step down as one of an event's organizers, after confirmation. */
  stepDownAsOrganizer(
    actorMemberId: string, eventKey: string, confirmed: boolean,
  ): { branch: 'needs_confirmation'; eventTitle: string } | { branch: 'stepped_down' | 'own_repeat' | 'not_organizer' } {
    const event = this.findEventByKey(eventKey);
    if (!event || !eventOrganizers.isCurrentOrganizer.get(event.id, actorMemberId)) {
      const own = event && findStandingOwnAct(
        actorMemberId, 'event.organizer_stepped_down', 'event.organizer_assigned', 'event', event.id,
        { metadataKey: 'organizer_member_id', id: actorMemberId },
      );
      return { branch: own ? 'own_repeat' : 'not_organizer' };
    }
    assertNotCanceled(event);
    const count = (eventOrganizers.countLiveForEvent.get(event.id) as { c: number }).c;
    if (count <= 1) {
      throw new ValidationError('You are the only organizer of this event. Add another organizer before you step down.');
    }
    if (!confirmed) return { branch: 'needs_confirmation', eventTitle: event.title };
    transaction(() => {
      eventOrganizers.deleteRow.run(event.id, actorMemberId);
      appendAuditEntry({
        actionType: 'event.organizer_stepped_down',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { organizer_member_id: actorMemberId },
      });
    });
    return { branch: 'stepped_down' };
  }

  /**
   * The confirm page for an organizer saying an unsanctioned event did not take
   * place. An event that may not take it is not found; one already marked sends
   * the organizer back to its manage page.
   */
  getEventNotHeldPage(
    eventKey: string, memberId: string,
  ): { branch: 'page'; page: PageViewModel<EventConfirmContent> } | { branch: 'done'; manageHref: string } {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    const base = eventBasePath(event);
    const state = readResultsState(event.id);
    if (state.notHeld) return { branch: 'done', manageHref: `${base}/manage` };
    if (!canMarkNotHeld(event, state)) throw new NotFoundError('Event not found.');
    return {
      branch: 'page',
      page: this.getConfirmPage({
        title: `${EVENT_NOT_HELD_LABEL} for ${event.title}`,
        caution: EVENT_NOT_HELD_TEXT,
        action: `${base}/not-held`,
        buttonLabel: 'Confirm Event Not Held',
        cancelHref: `${base}/manage`,
      }),
    };
  }

  /**
   * Record an organizer's statement that an unsanctioned event did not take
   * place, which meets its results obligation: its organizers' dashboard item
   * clears and no results reminder is sent. Audited. A repeat by the same
   * organizer is their own; another organizer's earlier statement already holds.
   * Attendance or results recorded later take the statement back
   * (clearNotHeldInTx), and saying it again after that is a new statement.
   */
  markEventNotHeld(
    actorMemberId: string, eventKey: string,
  ): { branch: 'marked' | 'own_repeat' | 'already_held'; manageHref: string; text: string } {
    const event = this.requireOrganizedEvent(eventKey, actorMemberId);
    const manageHref = `${eventBasePath(event)}/manage`;
    const text = `Recorded: ${event.title} did not take place. You will not be asked for its results.`;
    return transaction(() => {
      const state = readResultsState(event.id);
      if (state.notHeld) {
        const own = findStandingOwnAct(actorMemberId, 'event.not_held', 'event.not_held_cleared', 'event', event.id);
        return { branch: own ? 'own_repeat' as const : 'already_held' as const, manageHref, text };
      }
      if (!canMarkNotHeld(event, state)) throw new NotFoundError('Event not found.');
      const now = new Date().toISOString();
      eventResults.markNotHeld.run(now, actorMemberId, now, actorMemberId, event.id);
      appendAuditEntry({
        actionType: 'event.not_held',
        actorType: 'member',
        actorMemberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { end_date: event.end_date },
      });
      return { branch: 'marked' as const, manageHref, text };
    });
  }

  // Attendance or results say the event did take place, so they take back a
  // standing "Event Not Held" inside their own transaction. The audit row keeps
  // who had said so and when, and is written only by the act that clears it.
  private clearNotHeldInTx(eventId: string, actorId: string, actorType: 'member' | 'admin', now: string): void {
    const stood = eventResults.findNotHeld.get(eventId) as
      { not_held_at: string; not_held_by_member_id: string | null } | undefined;
    if (!stood) return;
    eventResults.clearNotHeld.run(now, actorId, eventId);
    appendAuditEntry({
      actionType: 'event.not_held_cleared',
      actorType,
      actorMemberId: actorId,
      entityType: 'event',
      entityId: eventId,
      metadata: {
        // Named here too, where a search of a member's history finds it.
        not_held_by_member_id: stood.not_held_by_member_id,
        changes: {
          not_held_at: { before: stood.not_held_at, after: null },
          not_held_by_member_id: { before: stood.not_held_by_member_id, after: null },
        },
      },
    });
  }

  /**
   * The form asking IFPA to excuse a division with no results, for an organizer
   * of a sanctioned event from its last day. It offers only the divisions with
   * no results and no request waiting or granted; with none, the event's
   * results page is where the organizer goes instead.
   */
  getResultsExceptionPage(
    eventKey: string, memberId: string,
    form?: { disciplineId: string; reason: string; errorMessage: string },
  ): { branch: 'page'; page: PageViewModel<ResultsExceptionContent> } | { branch: 'none'; resultsHref: string } {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    const base = eventBasePath(event);
    if (event.sanction_status !== 'approved' || !lastDayHasCome(event) || event.status === 'canceled') {
      throw new NotFoundError('Event not found.');
    }
    const open = divisionsWithoutResults(event.id).filter((d) => d.exception === null);
    if (open.length === 0) return { branch: 'none', resultsHref: `${base}/results` };
    return {
      branch: 'page',
      page: {
        seo: { title: `Request Exception: ${event.title}`, noindex: true },
        page: { sectionKey: 'events', pageKey: 'event_results_exception', title: 'Request Exception', eyebrow: event.title },
        navigation: { contextLinks: [{ label: 'Back to Upload Results', href: `${base}/results` }] },
        content: {
          eventTitle: event.title,
          formAction: `${base}/results/exception`,
          cancelHref: `${base}/results`,
          legend: 'Which division, and why it has no results (for example, combined with Open because too few players entered)',
          divisions: open.map((d) => ({
            id: d.id, name: d.name, inputId: `exception-division-${d.id}`, checked: form?.disciplineId === d.id,
          })),
          reason: form?.reason ?? '',
          reasonMaxLength: RESULTS_EXCEPTION_REASON_MAX,
          errorMessage: form?.errorMessage ?? null,
        },
      },
    };
  }

  /**
   * An organizer of a sanctioned event asks that one division with no results
   * be excused, giving the reason. The request, its sanctioning-area queue item
   * and the audit row are written in one transaction. A division with a request
   * waiting or granted takes no second one: the organizer's own identical
   * request is their repeat, anything else already holds.
   */
  requestResultsException(
    memberId: string, eventKey: string, input: { disciplineId: string; reason: string },
  ): { branch: 'sent' | 'own_repeat' | 'already_held'; resultsHref: string; text: string } {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    const resultsHref = `${eventBasePath(event)}/results`;
    if (event.sanction_status !== 'approved' || !lastDayHasCome(event) || event.status === 'canceled') {
      throw new NotFoundError('Event not found.');
    }
    const cleaned = sanitizeUserText(input.reason ?? '', 'multi_line');
    if (cleaned.status === 'invalid_encoding') throw new ValidationError(INVALID_TEXT_ENCODING_MESSAGE);
    const reason = cleaned.text;
    const division = divisionsWithoutResults(event.id).find((d) => d.id === input.disciplineId);
    if (!division || reason.length === 0 || reason.length > RESULTS_EXCEPTION_REASON_MAX) {
      throw new ValidationError(RESULTS_EXCEPTION_REFUSAL);
    }
    // A division with a request already waiting or granted is a repeat, never a second request.
    if (division.exception !== null) {
      const live = eventResultsExceptions.findLiveForDivision.get(division.id) as EventResultsExceptionRow;
      const own = live.requested_by_member_id === memberId && live.request_reason === reason && live.status === 'requested';
      return { branch: own ? 'own_repeat' : 'already_held', resultsHref, text: RESULTS_EXCEPTION_SENT };
    }
    const now = new Date().toISOString();
    const id = `rex_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    transaction(() => {
      eventResultsExceptions.insert.run(id, now, memberId, now, memberId, event.id, division.id, memberId, reason);
      const item = workQueueService.enqueue({
        actorId: memberId,
        taskType: RESULTS_EXCEPTION_TASK_TYPE,
        entityType: 'event',
        entityId: event.id,
        reasonText: id,
        detailText: null,
      });
      appendAuditEntry({
        actionType: 'event.results_exception_requested',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { exception_id: id, discipline_id: division.id, work_queue_item_id: item.id },
      });
    });
    return { branch: 'sent', resultsHref, text: RESULTS_EXCEPTION_SENT };
  }

  /** An administrator excuses the division; every organizer is emailed. */
  grantResultsException(input: { queueItemId: string; adminMemberId: string }): ResultsExceptionDecisionResult {
    return this.decideResultsException(input.queueItemId, input.adminMemberId, 'granted', null);
  }

  /** An administrator declines the request with a reason every organizer is sent. */
  declineResultsException(input: { queueItemId: string; adminMemberId: string; reason: string }): ResultsExceptionDecisionResult {
    const reason = decisionText(input.reason, true, 'Give the reason; the organizers are sent it.');
    return this.decideResultsException(input.queueItemId, input.adminMemberId, 'declined', reason);
  }

  /** The request as the deciding administrator reads it on the queue item; null once it has gone. */
  getResultsExceptionEvidence(exceptionId: string | null): ResultsExceptionEvidence | null {
    const found = exceptionId ? this.loadResultsException(exceptionId) : null;
    if (!found) return null;
    const { exception, event, divisionName: division } = found;
    const requester = (eventOrganizers.listForEventPage.all(event.id) as Array<{ member_id: string; display_name: string }>)
      .find((o) => o.member_id === exception.requested_by_member_id);
    return {
      title: `Results exception requested: ${event.title}, ${division}`,
      facts: [
        { label: 'Organizer', value: requester?.display_name ?? '' },
        { label: 'Event', value: event.title },
        { label: 'Division', value: division },
        { label: 'Reason', value: exception.request_reason },
      ],
    };
  }

  /** The organizer who asked for the exception, or null. */
  resultsExceptionRequesterId(exceptionId: string | null): string | null {
    if (!exceptionId) return null;
    const row = eventResultsExceptions.findById.get(exceptionId) as EventResultsExceptionRow | undefined;
    return row?.requested_by_member_id ?? null;
  }

  /** Why the exception was declined, or null: granted, still waiting, or gone. */
  resultsExceptionDeclineReason(exceptionId: string | null): string | null {
    if (!exceptionId) return null;
    const row = eventResultsExceptions.findById.get(exceptionId) as EventResultsExceptionRow | undefined;
    return row?.decline_reason ?? null;
  }

  private loadResultsException(exceptionId: string): { exception: EventResultsExceptionRow; event: EventRow; divisionName: string } | null {
    const exception = eventResultsExceptions.findById.get(exceptionId) as EventResultsExceptionRow | undefined;
    if (!exception) return null;
    const event = eventWrites.findById.get(exception.event_id) as EventRow | undefined;
    const division = (eventWrites.listDivisions.all(exception.event_id) as DivisionRow[])
      .find((d) => d.id === exception.discipline_id);
    if (!event || !division) return null;
    return { exception, event, divisionName: division.name };
  }

  // A competition about to be removed takes its waiting request with it, so the
  // request's queue item closes first; no administrator could decide it after.
  // Returns the waiting or granted request that goes with it, or null.
  private closeResultsExceptionItemInTx(divisionId: string, eventId: string, actorMemberId: string, now: string): string | null {
    const live = eventResultsExceptions.findLiveForDivision.get(divisionId) as EventResultsExceptionRow | undefined;
    if (live?.status !== 'requested') return live?.id ?? null;
    const item = workQueue.findOpenByEntityAndReason.get(
      RESULTS_EXCEPTION_TASK_TYPE, 'event', eventId, live.id,
    ) as { id: string } | undefined;
    if (item) workQueue.closeReview.run(now, actorMemberId, 'The competition was removed.', now, actorMemberId, item.id);
    return live.id;
  }

  // Published results leave nothing to excuse, so a request still waiting for a
  // competition that now has its own is deleted and its queue item closed, no
  // other item of the event with it. The item no longer names the request, which
  // is gone. Returns what was deleted, by id: the organizer's reason is theirs
  // and never logged. A granted exception stays as the record of a decision.
  private deleteAnsweredExceptionsInTx(
    eventId: string, divisionIds: readonly string[], actorMemberId: string, now: string,
  ): Array<{ exception_id: string; discipline_id: string }> {
    const deleted: Array<{ exception_id: string; discipline_id: string }> = [];
    for (const divisionId of divisionIds) {
      const live = eventResultsExceptions.findLiveForDivision.get(divisionId) as EventResultsExceptionRow | undefined;
      if (live?.status !== 'requested') continue;
      const item = workQueue.findOpenByEntityAndReason.get(
        RESULTS_EXCEPTION_TASK_TYPE, 'event', eventId, live.id,
      ) as { id: string } | undefined;
      if (item) workQueue.closeReview.run(now, actorMemberId, null, now, actorMemberId, item.id);
      eventResultsExceptions.deleteWaiting.run(live.id);
      deleted.push({ exception_id: live.id, discipline_id: divisionId });
    }
    return deleted;
  }

  // The decision both actions share: the request is decided, the queue item
  // resolves, the act is audited and every current organizer is emailed, in one
  // transaction. A request no longer waiting reports this administrator's own
  // identical decision as their repeat, and anything else as already settled.
  private decideResultsException(
    queueItemId: string, adminMemberId: string, status: 'granted' | 'declined', declineReason: string | null,
  ): ResultsExceptionDecisionResult {
    const item = workQueue.findById.get(queueItemId) as
      | { id: string; task_type: string; reason_text: string | null; status: string }
      | undefined;
    if (!item || item.task_type !== RESULTS_EXCEPTION_TASK_TYPE) throw new NotFoundError('That queue item is no longer open.');
    const found = item.reason_text ? this.loadResultsException(item.reason_text) : null;
    if (!found) {
      // An item closed with its competition or its event no longer names a
      // request; an administrator deciding from an old page is told so.
      if (item.status !== 'open') return { status: 'item_closed' };
      throw new NotFoundError('That queue item is no longer open.');
    }
    const { exception, event, divisionName: division } = found;
    const actionType = status === 'granted' ? 'event.results_exception_granted' : 'event.results_exception_declined';
    if (exception.status !== 'requested') {
      const own = exception.status === status && exception.decided_by_member_id === adminMemberId
        && (exception.decline_reason ?? null) === declineReason;
      if (!own) return { status: 'item_closed' };
      // The decision is found by its request, since the event may have others.
      // A decided request is never decided again, so the act is passed as its
      // own reversing action.
      const act = findStandingOwnAct(
        adminMemberId, actionType, actionType, 'event', event.id, { metadataKey: 'exception_id', id: exception.id },
      );
      return {
        status: 'own_repeat',
        memberNotified: act !== null && actNoticeQueued('event_results_exception_decision', act.id),
      };
    }
    enforceWorkQueueResolveLimit(adminMemberId);
    // An administrator who organizes the event would be deciding their own request.
    if (eventOrganizers.isCurrentOrganizer.get(event.id, adminMemberId)) {
      throw new ValidationError(RESULTS_EXCEPTION_SELF_DECIDE);
    }
    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string }>;
    let memberNotified = false;
    transaction(() => {
      const now = new Date().toISOString();
      if (eventResultsExceptions.decide.run(status, now, adminMemberId, declineReason, now, adminMemberId, exception.id).changes !== 1) {
        throw new Error(`results exception ${exception.id} was decided between its read and its decision`);
      }
      // The reason text keeps the request's id, so the closed item still names it.
      workQueue.resolve.run(now, adminMemberId, status, exception.id, now, adminMemberId, item.id);
      const auditId = appendAuditEntry({
        actionType,
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: declineReason,
        metadata: { exception_id: exception.id, discipline_id: exception.discipline_id, work_queue_item_id: item.id },
      });
      for (const o of organizers) {
        const sent = emailService.sendActNotice({
          template: 'event_results_exception_decision',
          params: { eventTitle: event.title, division, reason: declineReason ?? '', isGranted: status === 'granted' },
          memberId: o.member_id,
          actId: auditId,
        });
        if (sent) memberNotified = true;
      }
    });
    return { status, memberNotified };
  }

  /**
   * The sanction request form for an event its organizer created on the
   * sanctioned path, while it is a draft whose request is not in. A request
   * already in or decided has no form: the caller says so on the manage page.
   */
  getSanctionRequestPage(
    eventKey: string,
    memberId: string,
    form?: { values: SanctionFormValues; fieldErrors: Record<string, string>; message: string },
  ): SanctionRequestPageResult {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    if (isFreeEvent(event)) throw new NotFoundError('Event not found.');
    const closed = this.sanctionClosedText(event);
    if (closed) return { branch: 'closed', text: closed };
    if (!isTier2Plus(memberId)) throw new ForbiddenError(SANCTION_TIER_NOTE);

    const base = `/events/${encodeURIComponent(event.tag_normalized.slice(1))}`;
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const games = eventWrites.listGames.all() as GameRow[];
    const values = form?.values ?? sanctionRowToForm(event);
    return {
      branch: 'form',
      page: {
        seo: { title: 'Request IFPA Sanction', noindex: true },
        page: {
          sectionKey: 'events',
          pageKey: 'event_sanction_request',
          title: 'Request IFPA Sanction',
          eyebrow: event.title,
        },
        navigation: { contextLinks: [{ label: `Back to Manage ${event.title}`, href: `${base}/manage` }] },
        content: {
          eventTitle: event.title,
          formAction: `${base}/sanction`,
          cancelHref: `${base}/manage`,
          guidelinesHref: SANCTION_GUIDELINES_PATH,
          values,
          fieldErrors: form?.fieldErrors ?? {},
          errorMessage: form?.message ?? null,
          rejectionReason: event.sanction_status === 'rejected' ? event.sanction_decision_reason : null,
          divisions: divisions.map((d) => ({
            name: d.name,
            prizeLabel: d.offers_prize_money === 1 ? 'Offers prize money' : null,
          })),
          divisionWarning: sanctionDivisionWarning(missingSanctionDivisions(divisions, (d) => divisionGameName(d as DivisionRow, games))),
          showJustification: hasFees(event),
          deviatesOptions: choices(YES_NO, values.deviates),
          prizeOptions: choices(YES_NO, values.prizeMoney),
          frequencyOptions: choices(FREQUENCIES, values.frequency),
          permitOptions: choices(IN_PLACE, values.permits),
          insuranceOptions: choices(IN_PLACE, values.insurance),
        },
      },
    };
  }

  /**
   * Submit the sanction request: the answers, the move to `pending_approval`,
   * the sanctioning-area queue item, the audit row and the organizers' notice,
   * in one transaction. The submitting organizer's Tier 2 or Tier 3 is checked
   * here and again at approval.
   */
  submitSanctionRequest(memberId: string, eventKey: string, values: SanctionFormValues): SanctionSubmitResult {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    if (isFreeEvent(event)) throw new NotFoundError('Event not found.');
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const fieldErrors: Record<string, string> = {};
    const answers = readSanctionForm(values, event, divisions, fieldErrors);
    const gaps = sanctionDivisionGaps(divisions);
    if (gaps.length > 0) {
      fieldErrors.divisions = `Add these divisions before requesting sanction: ${gaps.join('; ')}. IFPA's sanctioning guidelines require a Women's and an Intermediate division alongside Open in every competition category.`;
    }

    if (event.sanction_status === 'pending') {
      const own = findStandingOwnAct(memberId, 'event.sanction_requested', 'event.sanction_rejected', 'event', event.id);
      if (own && Object.keys(fieldErrors).length === 0 && sameSanctionAnswers(event, answers)) {
        return { branch: 'own_repeat' };
      }
    }
    const closed = this.sanctionClosedText(event);
    if (closed) return { branch: 'already_held', text: closed };
    if (!isTier2Plus(memberId)) throw new ForbiddenError(SANCTION_TIER_NOTE);
    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Please fix the errors below.', { fieldErrors });
    }

    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string }>;
    const now = new Date().toISOString();
    let result: SanctionSubmitResult = { branch: 'submitted' };
    transaction(() => {
      const changed = eventWrites.submitSanctionRequest.run(
        now, memberId,
        answers.justification, answers.deviations, answers.entryFeeIncludes,
        answers.frequency, answers.yearsHeld,
        answers.expectedPlayers, answers.expectedSpectators,
        answers.permits, answers.insurance,
        answers.prizeTotalCents, answers.prizeCurrency,
        now, memberId, event.id,
      ).changes;
      // Another organizer's submit landed between the read and this write.
      if (changed !== 1) {
        result = { branch: 'already_held', text: SANCTION_ALREADY_IN };
        return;
      }
      const item = workQueueService.enqueue({
        actorId: memberId,
        taskType: SANCTION_TASK_TYPE,
        entityType: 'event',
        entityId: event.id,
        reasonText: null,
        detailText: null,
      });
      appendAuditEntry({
        actionType: 'event.sanction_requested',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'event',
        entityId: event.id,
        metadata: {
          work_queue_item_id: item.id,
          resubmission: event.sanction_status === 'rejected',
          // Sent again, the new answers replace the ones that were turned down.
          ...(event.sanction_status === 'rejected' ? {
            changes: auditChangesBetween(event, {
              sanction_justification: answers.justification,
              sanction_deviations: answers.deviations,
              sanction_entry_fee_includes: answers.entryFeeIncludes,
              sanction_event_frequency: answers.frequency,
              sanction_years_held: answers.yearsHeld,
              sanction_expected_players: answers.expectedPlayers,
              sanction_expected_spectators: answers.expectedSpectators,
              sanction_permits: answers.permits,
              sanction_insurance: answers.insurance,
              prize_money_total_cents: answers.prizeTotalCents,
              prize_money_currency: answers.prizeCurrency,
            }, SANCTION_COLUMNS).forAudit(),
          } : {}),
        },
      });
      for (const o of organizers) {
        emailService.sendToMember({
          template: 'event_sanction_requested',
          params: { eventTitle: event.title, eventDates: eventDatesPhrase(event.start_date, event.end_date) },
          memberId: o.member_id,
          idempotencyKey: `event-sanction-requested:${item.id}:${o.member_id}`,
        });
      }
    });
    return result;
  }

  /**
   * An administrator approves a pending request: the event is sanctioned and
   * opens for registration, taking payment where it set a fee. The submitting
   * organizer must still hold Tier 2 or Tier 3, and an administrator who
   * organizes the event cannot decide it.
   */
  approveSanction(input: { queueItemId: string; adminMemberId: string; note: string }): SanctionDecisionResult {
    const note = decisionText(input.note, false, '');
    const { item, event } = this.loadSanctionReview(input.queueItemId);
    const settled = this.settledSanctionDecision(event, input.adminMemberId, 'event.sanction_approved', note);
    if (settled) return settled;
    // The item closed without this decision: the event was canceled, or its
    // request was sent back and sent again under an item of its own.
    if (item.status !== 'open') return { status: 'item_closed' };

    enforceWorkQueueResolveLimit(input.adminMemberId);
    if (eventOrganizers.isCurrentOrganizer.get(event.id, input.adminMemberId)) {
      throw new ValidationError(SANCTION_SELF_DECIDE);
    }
    const submitter = event.sanction_requested_by_member_id;
    if (!submitter || !isTier2Plus(submitter)) throw new ValidationError(SANCTION_TIER_LAPSED);
    const gaps = sanctionDivisionGaps(eventWrites.listDivisions.all(event.id) as DivisionRow[]);
    if (gaps.length > 0) {
      throw new ValidationError(`This request can't be approved: the event no longer offers ${gaps.join('; ')}. Reject it with that reason, or ask the organizers to add them.`);
    }

    let memberNotified = false;
    transaction(() => {
      memberNotified = this.grantSanctionInTx(
        event, input.adminMemberId, note || null, 'event.sanction_approved', item.id,
      );
    });
    return { status: 'approved', memberNotified };
  }

  /**
   * An administrator rejects a pending request with a reason the organizers
   * are sent. The event returns to draft for them to revise and resubmit.
   */
  rejectSanction(input: { queueItemId: string; adminMemberId: string; reason: string }): SanctionDecisionResult {
    const reason = decisionText(input.reason, true, 'Give the reason; the organizers are sent it.');
    const { item, event } = this.loadSanctionReview(input.queueItemId);
    const settled = this.settledSanctionDecision(event, input.adminMemberId, 'event.sanction_rejected', reason);
    if (settled) return settled;
    // As for an approval: an item no longer open takes no decision.
    if (item.status !== 'open') return { status: 'item_closed' };

    enforceWorkQueueResolveLimit(input.adminMemberId);
    if (eventOrganizers.isCurrentOrganizer.get(event.id, input.adminMemberId)) {
      throw new ValidationError(SANCTION_SELF_DECIDE);
    }
    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string }>;
    const base = `/events/${encodeURIComponent(event.tag_normalized.slice(1))}`;
    let memberNotified = false;
    transaction(() => {
      const now = new Date().toISOString();
      if (eventWrites.rejectSanction.run(
        now, input.adminMemberId, reason, now, input.adminMemberId, event.id,
      ).changes !== 1) {
        throw new Error(`event ${event.id} left pending between its read and its rejection`);
      }
      workQueue.resolve.run(now, input.adminMemberId, 'rejected', reason, now, input.adminMemberId, item.id);
      const auditId = appendAuditEntry({
        actionType: 'event.sanction_rejected',
        actorType: 'admin',
        actorMemberId: input.adminMemberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: { work_queue_item_id: item.id },
      });
      for (const o of organizers) {
        const sent = emailService.sendActNotice({
          template: 'event_sanction_rejected',
          params: {
            eventTitle: event.title,
            reason: withoutClosingStop(reason),
            manageUrl: absoluteUrl(`${base}/manage`),
          },
          memberId: o.member_id,
          actId: auditId,
        });
        if (sent) memberNotified = true;
      }
    });
    return { status: 'rejected', memberNotified };
  }

  /**
   * The administrator's list of drafts a Board-awarded sanction can be recorded
   * on: a World Championships the IFPA Board granted is sanctioned by that grant
   * and makes no request.
   */
  getSanctionAwardPage(opts: {
    notice?: OutcomeNoticeView | null;
    /** A refused award: its message and typed citation go back on that event's own card. */
    refused?: { eventId: string; citation: string; message: string };
  } = {}): PageViewModel<SanctionAwardContent> {
    const rows = eventWrites.listSanctionAwardCandidates.all() as Array<{
      id: string; title: string; start_date: string; end_date: string; city: string; country: string;
    }>;
    const { refused } = opts;
    const refusedIsListed = refused !== undefined && rows.some((r) => r.id === refused.eventId);
    return {
      seo: { title: 'Record a Board-Awarded Sanction', noindex: true },
      page: {
        sectionKey: 'admin',
        pageKey: 'admin_event_sanction_award',
        title: 'Record a Board-Awarded Sanction',
        instructions: {
          what: 'Records the sanction of a World Footbag Championships whose host bid the IFPA Board granted.',
          why: 'A Board-awarded World Championships is sanctioned by the award, so its organizers make no sanction request.',
          how: 'Find the event among the drafts below and cite the Board decision that awarded it.',
          headsUp: [
            'The event opens for registration at once and its organizers are emailed.',
            'The Board decision you cite is kept on the record and sent to the organizers.',
          ],
        },
      },
      content: {
        events: rows.map((r) => ({
          eventId: r.id,
          title: r.title,
          dates: eventDatesPhrase(r.start_date, r.end_date),
          location: `${r.city}, ${r.country}`,
          action: `/admin/events/${encodeURIComponent(r.id)}/sanction-award`,
          errorMessage: refused?.eventId === r.id ? refused.message : null,
          citation: refused?.eventId === r.id ? refused.citation : '',
        })),
        hasEvents: rows.length > 0,
        emptyMessage: 'No event is waiting as a draft.',
        notice: opts.notice ?? null,
        errorMessage: refused && !refusedIsListed ? refused.message : null,
      },
    };
  }

  /** Record a Board-awarded sanction on a draft, citing the Board's decision. */
  recordBoardAward(adminMemberId: string, eventId: string, citation: string): { ending: 'advance' | 'own_repeat' | 'already_held'; text: string } {
    const reason = decisionText(citation, true, 'Cite the Board decision that awarded this event.');
    const event = eventWrites.findById.get(eventId) as EventRow | undefined;
    if (!event) throw new NotFoundError('Event not found.');
    if (event.sanction_status === 'approved') {
      const own = findStandingOwnAct(adminMemberId, 'event.sanction_awarded', 'event.sanction_requested', 'event', event.id);
      return own && event.sanction_decision_reason === reason
        ? { ending: 'own_repeat', text: 'Sanction recorded.' }
        : { ending: 'already_held', text: SANCTION_ALREADY_GRANTED };
    }
    if (event.status === 'canceled') {
      throw new ValidationError('This event was canceled, so its sanction cannot be recorded.');
    }
    if (event.status !== 'draft') {
      throw new ValidationError('This event has a sanction request waiting. Decide it in the work queue.');
    }
    const gaps = sanctionDivisionGaps(eventWrites.listDivisions.all(event.id) as DivisionRow[]);
    if (gaps.length > 0) {
      throw new ValidationError(`This World Championships can't be recorded as sanctioned yet: it is missing ${gaps.join('; ')}. Add the divisions first.`);
    }
    transaction(() => {
      this.grantSanctionInTx(event, adminMemberId, reason, 'event.sanction_awarded', null);
    });
    return { ending: 'advance', text: 'Sanction recorded.' };
  }

  /**
   * The full request as the reviewing administrator reads it on the queue item.
   * Null when the event has gone.
   */
  getSanctionReviewEvidence(eventId: string): SanctionReviewEvidence | null {
    const event = eventWrites.findById.get(eventId) as EventRow | undefined;
    if (!event) return null;
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const games = eventWrites.listGames.all() as GameRow[];
    const organizers = eventOrganizers.listForEventPage.all(event.id) as Array<{
      member_id: string; display_name: string; slug: string; login_email: string | null;
    }>;
    const submitter = event.sanction_requested_by_member_id;
    const submitterName = organizers.find((o) => o.member_id === submitter)?.display_name ?? 'No longer an organizer';
    const money = (cents: number | null, currency: string): string =>
      cents === null ? 'None' : `${centsToInput(cents)} ${currency}`;
    const times = eventTimePhrases(event);
    // The event form's own answers go under the form's own labels.
    const facts: Array<{ label: string; value: string }> = [
      { label: 'Dates', value: eventDatesPhrase(event.start_date, event.end_date) },
      { label: 'Start time', value: times.starts ?? 'Not stated' },
      { label: 'End time', value: times.ends ?? 'Not stated' },
      { label: 'Location', value: [event.city, event.region, event.country].filter((p) => p).join(', ') },
      { label: 'Description', value: event.description || 'None given' },
      {
        label: 'Registration deadline',
        value: event.registration_deadline ? formatDateDisplay(event.registration_deadline, { style: 'long' }) : 'Not stated',
      },
      { label: 'Ask registrants for a t-shirt size', value: event.is_tshirt_size_collected === 1 ? 'Yes' : 'No' },
      { label: 'Let spectators register too', value: event.is_attendee_registration_open === 1 ? 'Yes' : 'No' },
      { label: 'Requested by', value: submitterName },
      { label: `Requester holds ${TIER_NAMES.tier2} or ${TIER_NAMES.tier3}`, value: submitter && isTier2Plus(submitter) ? 'Yes' : 'No' },
      { label: 'Competitor fee', value: money(event.competitor_fee_cents, event.currency) },
      { label: 'Spectator fee', value: money(event.attendee_fee_cents, event.currency) },
      { label: 'Fee justification', value: event.sanction_justification ?? 'None given' },
      { label: 'What the entry fee includes', value: event.sanction_entry_fee_includes ?? 'Not stated' },
      { label: 'Prize money', value: event.prize_money_total_cents === null ? 'None' : money(event.prize_money_total_cents, event.prize_money_currency ?? '') },
      { label: 'How often it is held', value: labelOf(FREQUENCIES, event.sanction_event_frequency) },
      { label: 'Years held', value: event.sanction_years_held ?? 'Not stated' },
      { label: 'Expected players', value: event.sanction_expected_players === null ? 'Not stated' : String(event.sanction_expected_players) },
      { label: 'Expected spectators', value: event.sanction_expected_spectators === null ? 'Not stated' : String(event.sanction_expected_spectators) },
      { label: 'Permits in place', value: labelOf(IN_PLACE, event.sanction_permits) },
      { label: 'Insurance in place', value: labelOf(IN_PLACE, event.sanction_insurance) },
      { label: 'Attestation', value: event.sanction_status === 'none' ? 'Not given' : 'Affirmed on submission' },
    ];
    const classLabel = (v: string | null): string => CLASSES.find((c) => c.value === v)?.label ?? 'Not stated';
    const genderLabel = (v: string | null): string => GENDERS.find((g) => g.value === v)?.label ?? 'Not stated';
    const missing = missingSanctionDivisions(divisions, (d) => divisionGameName(d as DivisionRow, games));
    return {
      eventTitle: event.title,
      facts,
      organizers: organizers.map((o) => ({
        name: o.display_name,
        profileHref: `/members/${encodeURIComponent(o.slug)}`,
        email: o.login_email,
        history: (eventOrganizers.listHistoryForMember.all(o.member_id, event.id) as Array<{
          id: string; title: string; start_date: string; end_date: string; status: string; sanction_status: string;
        }>).map((h) => ({
          title: h.title,
          dates: eventDatesPhrase(h.start_date, h.end_date),
          statusLabel: EVENT_STATUS_LABELS[h.status] ?? h.status,
          sanctionedLabel: h.sanction_status === 'approved' ? 'IFPA-sanctioned' : null,
        })),
      })),
      deviations: event.sanction_deviations,
      divisions: divisions.map((d) => ({
        name: d.name,
        parts: [
          `What is played: ${divisionGameName(d, games)}`,
          d.team_type === 'doubles' ? 'Doubles' : 'Singles',
          `Gender: ${genderLabel(d.gender_eligibility)}`,
          `Player class: ${classLabel(d.division_class)}`,
        ].join(' · '),
        prizeLabel: d.offers_prize_money === 1 ? 'Offers prize money' : null,
      })),
      hasDivisions: divisions.length > 0,
      divisionFlag: missing.length > 0 ? `Missing divisions: ${missing.join('; ')}.` : null,
    };
  }

  /** An event's title, or null once the event is gone (events are hard-deleted). */
  eventTitle(eventId: string): string | null {
    const event = eventWrites.findById.get(eventId) as EventRow | undefined;
    return event?.title ?? null;
  }

  /** The organizer who sent the event's sanction request, or null. */
  sanctionRequesterId(eventId: string): string | null {
    const event = eventWrites.findById.get(eventId) as EventRow | undefined;
    return event?.sanction_requested_by_member_id ?? null;
  }

  // The decision every grant shares, approved request or Board award: the event
  // is sanctioned and opens, the queue item (if any) resolves, the act is
  // audited, and every organizer is emailed. Returns whether an email to at
  // least one of them was queued.
  private grantSanctionInTx(
    event: EventRow, adminMemberId: string, reason: string | null,
    actionType: 'event.sanction_approved' | 'event.sanction_awarded', queueItemId: string | null,
  ): boolean {
    const now = new Date().toISOString();
    const paymentEnabled = hasFees(event) ? 1 : 0;
    if (eventWrites.grantSanction.run(
      now, paymentEnabled, now, adminMemberId, reason, now, adminMemberId, event.id,
    ).changes !== 1) {
      throw new Error(`event ${event.id} changed between its read and its sanction`);
    }
    if (queueItemId) {
      workQueue.resolve.run(now, adminMemberId, 'approved', reason, now, adminMemberId, queueItemId);
    }
    const auditId = appendAuditEntry({
      actionType,
      actorType: 'admin',
      actorMemberId: adminMemberId,
      entityType: 'event',
      entityId: event.id,
      reasonText: reason,
      metadata: { work_queue_item_id: queueItemId, payment_enabled: paymentEnabled === 1 },
    });
    newsService.emitAutomaticItem({
      newsType: 'event_published',
      entityType: 'event',
      entityId: event.id,
      ...eventItemText('sanctioned', event),
      publishedAt: now,
      actorId: adminMemberId,
      nowIso: now,
    });
    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string }>;
    let memberNotified = false;
    for (const o of organizers) {
      const sent = emailService.sendActNotice({
        template: 'event_sanctioned',
        params: { eventTitle: event.title, guidelinesUrl: absoluteUrl(SANCTION_GUIDELINES_PATH), note: reason },
        memberId: o.member_id,
        actId: auditId,
      });
      if (sent) memberNotified = true;
    }
    return memberNotified;
  }

  // The review item and the event it names. Anything else is not found: no
  // sanction action applies to it.
  private loadSanctionReview(queueItemId: string): { item: { id: string; status: string }; event: EventRow } {
    const item = workQueue.findById.get(queueItemId) as
      | { id: string; task_type: string; entity_id: string; status: string }
      | undefined;
    if (!item || item.task_type !== SANCTION_TASK_TYPE) {
      throw new NotFoundError('That queue item is no longer open.');
    }
    const event = eventWrites.findById.get(item.entity_id) as EventRow | undefined;
    if (!event) throw new NotFoundError('That queue item is no longer open.');
    return { item, event };
  }

  // What a decision on a request no longer pending reports: this administrator's
  // own standing decision with the same words is their first success; anything
  // else already settled it.
  private settledSanctionDecision(
    event: EventRow, adminMemberId: string,
    actionType: 'event.sanction_approved' | 'event.sanction_rejected', text: string,
  ): SanctionDecisionResult | null {
    if (event.sanction_status === 'pending') return null;
    const own = findStandingOwnAct(adminMemberId, actionType, 'event.sanction_requested', 'event', event.id);
    const sameText = (event.sanction_decision_reason ?? '') === text;
    if (!own || !sameText) return { status: 'item_closed' };
    const template = actionType === 'event.sanction_approved' ? 'event_sanctioned' : 'event_sanction_rejected';
    return { status: 'own_repeat', memberNotified: actNoticeQueued(template, own.id) };
  }

  // Why an event has no request to make, or null while it can make one.
  private sanctionClosedText(event: EventRow): string | null {
    if (event.sanction_status === 'pending') return SANCTION_ALREADY_IN;
    if (event.sanction_status === 'approved') return SANCTION_ALREADY_GRANTED;
    if (event.status !== 'draft') return 'This event can no longer request sanction.';
    return null;
  }

  // ── Organizer management: cancel, close, delete ────────────────────────────
  //
  // Each cancellation is one method with two doors: an organizer acts on an
  // event they organize, found by its key, and an administrator on any event,
  // found by its id. Only who may act and how the event is found differ; the
  // reason, the notices, the status move and the audit row are the same.

  /** An organizer cancels their event, after confirming with a reason. */
  cancelEvent(memberId: string, eventKey: string, rawReason: string, confirmed: boolean): Promise<CancelEventResult> {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    return this.cancelEventAs({ kind: 'organizer', memberId }, event, rawReason, confirmed);
  }

  /** An administrator cancels any event, with the organizer's own notices and trail. */
  adminCancelEvent(adminMemberId: string, eventId: string, rawReason: string, confirmed: boolean): Promise<CancelEventResult> {
    return this.cancelEventAs({ kind: 'admin', memberId: adminMemberId }, this.requireEventById(eventId), rawReason, confirmed);
  }

  /** An organizer cancels one registration in their event. */
  cancelRegistration(
    memberId: string, eventKey: string, registrationId: string, rawReason: string, confirmed: boolean,
  ): Promise<CancelRegistrationResult> {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    return this.cancelRegistrationAs({ kind: 'organizer', memberId }, event, registrationId, rawReason, confirmed);
  }

  /** An administrator cancels any registration, as an organizer would. */
  adminCancelRegistration(
    adminMemberId: string, eventId: string, registrationId: string, rawReason: string, confirmed: boolean,
  ): Promise<CancelRegistrationResult> {
    return this.cancelRegistrationAs(
      { kind: 'admin', memberId: adminMemberId }, this.requireEventById(eventId), registrationId, rawReason, confirmed,
    );
  }

  /**
   * Close the registration window for good: the event moves from `reg_open`
   * to `closed`. The online-registration switch is the reversible pause.
   */
  /**
   * The deadline job's pass: closes registration on every open event whose
   * cutoff (the deadline, or the start date when none is set) is before
   * today's date where the event is, or the UTC date when it names no time
   * zone, the same transition an organizer's close makes, with no mail. A
   * repeat changes nothing, since only an event still open is touched. Each
   * transition is audited as the system's act with the cutoff it passed.
   */
  closeDueRegistrations(now: Date): CloseDueRegistrationsResult {
    const nowIso = now.toISOString();
    const due = (eventWrites.listMaybeDueToCloseRegistration.all(nowIso) as Array<{
      id: string; registration_deadline: string | null; start_date: string; time_zone: string | null;
    }>).filter((e) => registrationCutoff(e) < dateInZone(now, e.time_zone));
    const closedEventIds: string[] = [];
    for (const event of due) {
      transaction(() => {
        if (eventWrites.closeRegistration.run(nowIso, SYSTEM_ACTOR, event.id).changes !== 1) return;
        appendAuditEntry({
          actionType: 'event.registration_closed',
          actorType: 'system',
          actorMemberId: null,
          entityType: 'event',
          entityId: event.id,
          metadata: { before: 'reg_open', after: 'closed', cutoff: registrationCutoff(event) },
        });
        closedEventIds.push(event.id);
      });
    }
    return { closedEventIds };
  }

  closeRegistration(
    memberId: string, eventKey: string, confirmed: boolean,
  ): { branch: 'needs_confirmation' | 'closed' | 'own_repeat' | 'already_held'; eventTitle: string } {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    if (event.status === 'closed') {
      const own = findStandingOwnAct(memberId, 'event.registration_closed', 'event.registration_closed', 'event', event.id);
      return { branch: own ? 'own_repeat' : 'already_held', eventTitle: event.title };
    }
    if (event.status !== 'reg_open') {
      throw new ValidationError('Registration can be closed only while the event is open for registration.');
    }
    if (!confirmed) return { branch: 'needs_confirmation', eventTitle: event.title };
    const now = new Date().toISOString();
    let closed = false;
    transaction(() => {
      closed = eventWrites.closeRegistration.run(now, memberId, event.id).changes === 1;
      if (!closed) return;
      appendAuditEntry({
        actionType: 'event.registration_closed',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'event',
        entityId: event.id,
        metadata: { before: 'reg_open', after: 'closed', cutoff: registrationCutoff(event) },
      });
    });
    return { branch: closed ? 'closed' : 'already_held', eventTitle: event.title };
  }

  /**
   * Delete an event that never took a registration, carries no results, granted
   * no attendance, sent no participant email and has no after-event summary
   * written, in any status but awaiting sanction approval or completed. Anything else is canceled instead, so its
   * record and its registrants' history survive. Nobody is emailed: an event
   * that never took a registration has no registrant to tell.
   */
  deleteEvent(memberId: string, eventKey: string, rawReason: string, confirmed: boolean): DeleteEventResult {
    const event = this.findEventByKey(eventKey);
    if (!event) {
      // The event row is gone: this organizer's own deletion is the first
      // submit's success, and anything else is the standard not-found.
      if (PUBLIC_EVENT_KEY_PATTERN.test(eventKey) && eventWrites.findOwnDeletionByTag.get(memberId, `#${eventKey}`)) {
        return { branch: 'deleted' };
      }
      throw new NotFoundError('Event not found.');
    }
    if (!eventOrganizers.isCurrentOrganizer.get(event.id, memberId)) throw new NotFoundError('Event not found.');
    const blocked = this.deletionBlockedText(event);
    if (blocked) throw new ValidationError(blocked);
    if (!confirmed) return { branch: 'needs_confirmation', eventTitle: event.title };
    const reason = requireReason(rawReason);
    transaction(() => {
      // Read again inside the transaction: a registration or a summary that
      // landed since the check above keeps the event, and says so.
      const blockedNow = this.deletionBlockedText(event);
      if (blockedNow) throw new ValidationError(blockedNow);
      const now = new Date().toISOString();
      workQueue.resolveOpenByEntity.run(
        now, memberId, null, 'The event was deleted.', now, memberId,
        RESULTS_EXCEPTION_TASK_TYPE, 'event', event.id,
      );
      const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
      const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string }>;
      eventWrites.deleteDivisionsForEvent.run(event.id);
      eventWrites.deleteOrganizersForEvent.run(event.id);
      const newsItems = newsService.recordsOfItemsForEntity('event', event.id);
      // A post that goes with its event leaves an administrator nothing to read.
      for (const item of newsItems) {
        workQueue.resolveOpenByEntity.run(
          now, memberId, 'deleted', 'The event was deleted.', now, memberId,
          MEMBER_POST_REVIEW_TASK_TYPE, 'news_item', item.newsItemId,
        );
      }
      newsService.deleteItemsForEntity('event', event.id);
      if (eventWrites.deleteEvent.run(event.id).changes !== 1) {
        throw new Error(`event ${event.id} changed between its read and its deletion`);
      }
      appendAuditEntry({
        actionType: 'event.deleted',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: {
          tag_normalized: event.tag_normalized, title: event.title, before_status: event.status,
          changes: auditChangesBetween(event, null, EVENT_COLUMNS).forAudit(),
          divisions: divisions.map((d) => Object.fromEntries(
            (['id', ...DIVISION_COLUMNS] as const).map((column) => [column, d[column]]),
          )),
          organizers: organizers.map((o) => ({ member_id: o.member_id })),
          news_items: newsItems,
        },
      });
    });
    return { branch: 'deleted' };
  }

  private deletionBlockedText(event: EventRow): string | null {
    if (event.status === 'pending_approval') {
      return 'This event is waiting for its sanction decision, so it cannot be deleted now. You can cancel it instead.';
    }
    if (event.status === 'completed') return 'A completed event is kept as a permanent record and cannot be deleted.';
    const b = eventWrites.deletionBlockers.get(event.id, event.id, event.id, event.id, event.id, event.id) as {
      registrations: number; results: number; attendance_grants: number; participant_emails: number; summaries: number;
    };
    if (b.registrations > 0) return DELETE_HAS_REGISTRATIONS;
    if (b.results > 0 || b.attendance_grants > 0) return 'This event has results, so it is kept as a permanent record and cannot be deleted.';
    if (b.summaries > 0) return 'This event has an after-event summary, so it is kept as a permanent record and cannot be deleted.';
    if (b.participant_emails > 0) return 'This event has emailed its participants, so it is kept and cannot be deleted. You can cancel it instead.';
    return null;
  }

  private async cancelEventAs(
    actor: EventActor, event: EventRow, rawReason: string, confirmed: boolean,
  ): Promise<CancelEventResult> {
    if (event.status === 'canceled') {
      const own = findStandingOwnAct(actor.memberId, 'event.canceled', 'event.canceled', 'event', event.id);
      const same = cleanReason(rawReason) === (event.cancel_reason ?? '');
      return { branch: own && same ? 'own_repeat' : 'already_held', eventTitle: event.title, notified: 0 };
    }
    if (event.status === 'completed') throw new ValidationError('A completed event cannot be canceled.');
    const standing = eventRegistrations.listStandingForEvent.all(event.id) as StandingRegistrationRow[];
    // An administrator gives the reason on the record before the confirm
    // page; an organizer gives it on the confirm page itself.
    if (!confirmed && actor.kind === 'admin') requireReason(rawReason);
    if (!confirmed) {
      return {
        branch: 'needs_confirmation',
        eventTitle: event.title,
        registrantCount: standing.length,
        hasPaid: standing.some((r) => r.payment_status === 'succeeded'),
      };
    }
    const reason = requireReason(rawReason);

    // A registration waiting at checkout ends its checkout first, as a
    // withdrawal does; one paid meanwhile settles by its webhook and is told
    // of the cancellation with everyone else.
    const released = new Map<string, StandingRegistrationRow>();
    for (const r of standing) {
      if (r.status === 'pending' && r.payment_id && await paymentService.closeEventRegistrationCheckout(r.payment_id)) {
        released.set(r.payment_id, r);
      }
    }

    const actorType = actor.kind === 'admin' ? 'admin' : 'member';
    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string; display_name: string }>;
    const eventDates = eventDatesPhrase(event.start_date, event.end_date);
    const now = new Date().toISOString();
    const releaseInTx = (paymentId: string): void => paymentService.releaseEventRegistrationCheckoutInTx(
      paymentId, actor.memberId, 'released by the event being canceled', actorType,
    );
    const stillOpen: string[] = [];
    let canceled = false;
    let notified = 0;
    transaction(() => {
      // Read before the change: whether the news says so turns on what the
      // public could see until now, and a canceled event no longer tells.
      const before = eventWrites.findById.get(event.id) as EventRow | undefined;
      canceled = eventWrites.cancelEvent.run(now, reason, actor.memberId, now, actor.memberId, event.id).changes === 1;
      if (!canceled || !before) return;
      // Read again: while the provider was asked, members may have registered,
      // paid or withdrawn, and this is the list the cancellation acts on.
      const registrants = eventRegistrations.listStandingForEvent.all(event.id) as StandingRegistrationRow[];
      let pendingCanceled = 0;
      for (const r of registrants) {
        if (r.status !== 'pending') continue;
        pendingCanceled += eventRegistrations.cancel.run(EVENT_CANCELED, now, now, actor.memberId, r.id).changes;
        if (!r.payment_id) continue;
        if (released.has(r.payment_id)) releaseInTx(r.payment_id);
        else stillOpen.push(r.payment_id);
      }
      // The provider's own expiry event for a checkout closed above may have
      // canceled its registration already. That member did not withdraw, so
      // they are told with everyone else.
      for (const [paymentId, r] of released) {
        const row = eventRegistrations.findForEventById.get(r.id, event.id) as EventRegistrationRow | undefined;
        if (row?.status === 'canceled' && row.payment_id === paymentId && row.cancel_reason === CHECKOUT_EXPIRED) registrants.push(r);
      }
      const item = workQueue.findOpenByEntity.get(SANCTION_TASK_TYPE, 'event', event.id) as { id: string } | undefined;
      if (item) workQueue.closeReview.run(now, actor.memberId, 'The event was canceled.', now, actor.memberId, item.id);
      workQueue.resolveOpenByEntity.run(
        now, actor.memberId, null, 'The event was canceled.', now, actor.memberId,
        RESULTS_EXCEPTION_TASK_TYPE, 'event', event.id,
      );

      // Every registrant and every organizer, once each.
      const recipients = new Map<string, { name: string; paid: boolean }>();
      for (const r of registrants) recipients.set(r.member_id, { name: r.display_name, paid: r.payment_status === 'succeeded' });
      for (const o of organizers) {
        if (!recipients.has(o.member_id)) recipients.set(o.member_id, { name: o.display_name, paid: false });
      }
      const auditId = appendAuditEntry({
        actionType: 'event.canceled',
        actorType,
        actorMemberId: actor.memberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: {
          before_status: event.status,
          registrants: registrants.length,
          pending_canceled: pendingCanceled,
          work_queue_item_id: item?.id ?? null,
        },
      });
      const wasPublic = (PUBLIC_EVENT_DETAIL_VISIBLE_STATUSES as readonly string[]).includes(before.status);
      if (wasPublic && !isFreeEvent(before)) {
        newsService.emitAutomaticItem({
          newsType: 'event_canceled',
          entityType: 'event',
          entityId: event.id,
          ...eventItemText('canceled', before),
          publishedAt: now,
          actorId: actor.memberId,
          nowIso: now,
        });
      }
      for (const [memberId, r] of recipients) {
        const sent = emailService.sendActNotice({
          template: 'event_canceled',
          params: {
            memberName: r.name, eventTitle: event.title, eventDates,
            byAdministrator: actor.kind === 'admin', reason, paid: r.paid,
          },
          memberId,
          actId: auditId,
        });
        if (sent) notified += 1;
      }
    });
    // Best effort, once the cancellation stands. A buyer who has already paid
    // keeps a canceled registration, and their payment settles by its webhook.
    for (const paymentId of stillOpen) {
      try {
        if (await paymentService.closeEventRegistrationCheckout(paymentId)) transaction(() => releaseInTx(paymentId));
      } catch (err) {
        logger.warn('could not release a checkout of a canceled event', { eventId: event.id, paymentId, ...describeError(err) });
      }
    }
    return { branch: canceled ? 'canceled' : 'already_held', eventTitle: event.title, notified };
  }

  private async cancelRegistrationAs(
    actor: EventActor, event: EventRow, registrationId: string, rawReason: string, confirmed: boolean,
  ): Promise<CancelRegistrationResult> {
    const reg = eventRegistrations.findForEventById.get(registrationId, event.id) as EventRegistrationRow | undefined;
    if (!reg) throw new NotFoundError('Registration not found.');
    if (reg.status === 'canceled') {
      const own = findStandingOwnAct(
        actor.memberId, 'event.registration_canceled', 'event.registration_canceled', 'event', event.id,
        { metadataKey: 'registration_id', id: reg.id },
      );
      // Compared with the act's own record: a registration whose checkout
      // expired first keeps that reason on its row.
      const same = cleanReason(rawReason) === (own?.reason_text ?? '');
      return { branch: own && same ? 'own_repeat' : 'already_held', eventTitle: event.title, memberName: reg.display_name };
    }
    assertRegistrationCancelable(actor, event, reg);
    const isPaid = reg.payment_status === 'succeeded';
    if (!confirmed && actor.kind === 'admin') requireReason(rawReason);
    if (!confirmed) return { branch: 'needs_confirmation', eventTitle: event.title, memberName: reg.display_name, isPaid };
    const reason = requireReason(rawReason);
    const release = reg.status === 'pending' && reg.payment_id !== null
      && await paymentService.closeEventRegistrationCheckout(reg.payment_id);
    const actorType = actor.kind === 'admin' ? 'admin' : 'member';
    const now = new Date().toISOString();
    let canceled = false;
    transaction(() => {
      // Read again: while the provider was asked, the results may have
      // completed the event, and the member may have paid or withdrawn.
      const eventNow = this.requireEventById(event.id);
      const row = eventRegistrations.findForEventById.get(reg.id, event.id) as EventRegistrationRow;
      assertRegistrationCancelable(actor, eventNow, row);
      // The provider's own expiry event for the checkout closed above may have
      // canceled the registration already. The member did not withdraw, so this
      // cancellation still stands and they are told why.
      const expiredByThisAct = release && row.status === 'canceled'
        && row.payment_id === reg.payment_id && row.cancel_reason === CHECKOUT_EXPIRED;
      canceled = expiredByThisAct
        || eventRegistrations.cancel.run(reason, now, now, actor.memberId, reg.id).changes === 1;
      if (!canceled) return;
      // The canceled row keeps its entries; everyone whose own entry named this
      // member is left looking for a partner, and told, as on a withdrawal. A
      // completed event's competitions are over, so its entries stand as played.
      if (eventNow.status !== 'completed') {
        this.releaseEntriesNamingInTx(event, reg.member_id, now, { memberId: actor.memberId, type: actorType });
      }
      if (release && reg.payment_id) {
        paymentService.releaseEventRegistrationCheckoutInTx(
          reg.payment_id, actor.memberId, 'released by the registration being canceled', actorType,
        );
      }
      const auditId = appendAuditEntry({
        actionType: 'event.registration_canceled',
        actorType,
        actorMemberId: actor.memberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: { registration_id: reg.id, member_id: reg.member_id, before_status: expiredByThisAct ? reg.status : row.status },
      });
      emailService.sendActNotice({
        template: 'event_registration_canceled',
        params: {
          memberName: reg.display_name,
          eventTitle: event.title,
          eventDates: eventDatesPhrase(event.start_date, event.end_date),
          byAdministrator: actor.kind === 'admin',
          reason,
          paid: row.payment_status === 'succeeded',
        },
        memberId: reg.member_id,
        actId: auditId,
      });
    });
    return { branch: canceled ? 'canceled' : 'already_held', eventTitle: event.title, memberName: reg.display_name };
  }

  // ── Corrections at the event: Add Entrant and Edit Entry ───────────────────
  //
  // An organizer corrects the registrations to match who actually competed:
  // adding a walk-up, swapping a partner, moving a competitor between
  // divisions, recording a fee paid at the table. Each is one method with two
  // doors, as cancellation is: an organizer on an event they organize, found
  // by key, who saves at once; and an administrator on any event, found by id,
  // who may give a reason and confirms a preview first. Corrections are open from
  // the start of registration, whatever the deadline or the online-registration
  // switch says: to an organizer for each division until that division has
  // results, and to an administrator after them too. A
  // registration made here is confirmed at once and never sent to checkout.

  /** The Add Entrant form: the entrant search open, the divisions, and Paid at the event where a fee applies. */
  getAddEntrantPage(
    eventKey: string, organizerId: string, form?: EntryFormState, picker?: PickerRequest,
  ): PageViewModel<EntryFormContent> {
    const event = this.requireOrganizedEvent(eventKey, organizerId);
    this.assertCorrectionsOpen(event, 'organizer');
    const base = eventBasePath(event);
    const content = this.entryFormContent(event, { kind: 'organizer', memberId: organizerId }, null, form, picker, {
      formId: PARTICIPANT_ADD_FORM_ID,
      formAction: `${base}/participants/add`,
      cancelHref: `${base}/participants`,
      submitLabel: 'Add Entrant',
      withReason: false,
      cancelRegistrationAction: null,
    });
    return {
      seo: { title: `Add Entrant: ${event.title}`, noindex: true },
      page: { sectionKey: 'events', pageKey: 'event_participant_add', title: 'Add Entrant', ...entrySearchRefusal(content) },
      navigation: { contextLinks: [{ label: 'Back to Participants', href: `${base}/participants` }] },
      content,
    };
  }

  /** The Edit Entry form: the entrant named, their divisions and partners, and Paid at the event where a fee applies. */
  getEditEntryPage(
    eventKey: string, organizerId: string, registrationId: string, form?: EntryFormState, picker?: PickerRequest,
  ): PageViewModel<EntryFormContent> {
    const event = this.requireOrganizedEvent(eventKey, organizerId);
    const entry = this.requireEditableEntry(event, registrationId, 'organizer');
    this.assertCorrectionsOpen(event, 'organizer');
    const base = eventBasePath(event);
    const content = this.entryFormContent(event, { kind: 'organizer', memberId: organizerId }, entry, form, picker, {
      formId: PARTICIPANT_EDIT_FORM_ID,
      formAction: `${base}/participants/${encodeURIComponent(entry.reg.id)}/edit`,
      cancelHref: `${base}/participants`,
      submitLabel: 'Save Entry',
      withReason: false,
      // The first results complete the event, and a completed event's
      // registrations are no longer canceled.
      cancelRegistrationAction: event.status === 'completed'
        ? null : `${base}/registrations/${encodeURIComponent(entry.reg.id)}/cancel`,
    });
    return {
      seo: { title: `Edit Entry: ${event.title}`, noindex: true },
      page: { sectionKey: 'events', pageKey: 'event_participant_edit', title: 'Edit Entry', ...entrySearchRefusal(content) },
      navigation: { contextLinks: [{ label: 'Back to Participants', href: `${base}/participants` }] },
      content,
    };
  }

  /**
   * The administrator's Add Entrant or Edit Entry form content on any event,
   * for AdminEventService to frame. `registrationId` null is Add Entrant.
   */
  getAdminEntryForm(
    adminMemberId: string, eventId: string, registrationId: string | null, form?: EntryFormState, picker?: PickerRequest,
  ): { eventTitle: string; content: EntryFormContent } {
    const event = this.requireEventById(eventId);
    const entry = registrationId === null ? null : this.requireEditableEntry(event, registrationId, 'admin');
    this.assertCorrectionsOpen(event, 'admin');
    const base = `/admin/events/${encodeURIComponent(event.id)}`;
    return {
      eventTitle: event.title,
      content: this.entryFormContent(event, { kind: 'admin', memberId: adminMemberId }, entry, form, picker, {
        formId: entry ? PARTICIPANT_EDIT_FORM_ID : PARTICIPANT_ADD_FORM_ID,
        formAction: entry ? `${base}/registrations/${encodeURIComponent(entry.reg.id)}/edit` : `${base}/registrations/add`,
        cancelHref: base,
        // The administrator's form previews before it writes, so its button
        // names the review, as every administrator correction does.
        submitLabel: entry ? 'Review the Entry Change' : 'Review Adding the Entrant',
        withReason: true,
        cancelRegistrationAction: null,
      }),
    };
  }

  /** An organizer adds a member as a competitor, confirmed at once. */
  addEntrant(organizerId: string, eventKey: string, input: EntryInput): Exclude<AddEntrantResult, { branch: 'needs_confirmation' }> {
    const event = this.requireOrganizedEvent(eventKey, organizerId);
    const result = this.addEntrantAs({ kind: 'organizer', memberId: organizerId }, event, input, '', true);
    if (result.branch === 'needs_confirmation') throw new Error('an organizer\'s Add Entrant never stops at a preview');
    return result;
  }

  /** An administrator adds a member to any event, with an optional reason, after a preview. */
  adminAddEntrant(adminMemberId: string, eventId: string, input: EntryInput, rawReason: string, confirmed: boolean): AddEntrantResult {
    return this.addEntrantAs({ kind: 'admin', memberId: adminMemberId }, this.requireEventById(eventId), input, rawReason, confirmed);
  }

  /** An organizer changes an entry's divisions, partners or payment at the event. */
  correctEntry(
    organizerId: string, eventKey: string, registrationId: string, input: EntryInput,
  ): Exclude<CorrectEntryResult, { branch: 'needs_confirmation' }> {
    const event = this.requireOrganizedEvent(eventKey, organizerId);
    const result = this.correctEntryAs({ kind: 'organizer', memberId: organizerId }, event, registrationId, input, '', true);
    if (result.branch === 'needs_confirmation') throw new Error('an organizer\'s Edit Entry never stops at a preview');
    return result;
  }

  /** An administrator changes any entry, with an optional reason, after a preview. */
  adminCorrectEntry(
    adminMemberId: string, eventId: string, registrationId: string, input: EntryInput, rawReason: string, confirmed: boolean,
  ): CorrectEntryResult {
    return this.correctEntryAs(
      { kind: 'admin', memberId: adminMemberId }, this.requireEventById(eventId), registrationId, input, rawReason, confirmed,
    );
  }

  /** Whether any of an event's entries can be corrected now, for the administrator's record page. */
  correctionsOpenById(eventId: string): boolean {
    return this.correctionsClosedText(this.requireEventById(eventId), 'admin') === null;
  }

  // Why corrections are closed on the whole event, or null while some division
  // is open to them: from the start of registration, until every division has
  // results for an organizer, and with no end for an administrator.
  private correctionsClosedText(event: EventRow, by: EventActor['kind']): string | null {
    if (event.status === 'draft' || event.status === 'pending_approval') return REGISTRATION_NOT_OPEN;
    if (event.status === 'canceled') return 'This event is canceled, so it can no longer be changed.';
    if (by === 'admin') return null;
    const hasResults = (eventResults.countEntries.get(event.id) as { n: number }).n > 0;
    const withResults = divisionIdsWithResults(event.id);
    if (hasResults && (eventWrites.listDivisions.all(event.id) as DivisionRow[]).every((d) => withResults.has(d.id))) {
      return CORRECTIONS_CLOSED;
    }
    return null;
  }

  // Refuses an organizer's correction that adds, drops or re-partners an entry
  // in a division that already has results, which were matched against it.
  private assertClosedDivisionsKept(
    actor: EventActor, event: EventRow, before: EntrySnapshot | null, after: EntrySnapshot,
  ): void {
    if (actor.kind === 'admin') return;
    const withResults = divisionIdsWithResults(event.id);
    const changed = (eventWrites.listDivisions.all(event.id) as DivisionRow[])
      .filter((d) => withResults.has(d.id) && !sameInDivision(before, after, d.id))
      .map((d) => d.name);
    if (changed.length > 0) {
      throw new ValidationError(`${CORRECTIONS_CLOSED} ${changed.join(', ')} already ${changed.length === 1 ? 'has' : 'have'} results.`);
    }
  }

  private assertCorrectionsOpen(event: EventRow, by: EventActor['kind']): void {
    const closed = this.correctionsClosedText(event, by);
    if (closed) throw new ValidationError(closed);
  }

  // A confirmed competitor registration of the event, with its member and
  // entries: the only kind an entry edit reaches. Anything else is not found.
  // An administrator also corrects the entry of a competitor who has since died
  // or left, whom the organizers' participant list no longer shows.
  private requireEditableEntry(event: EventRow, registrationId: string, by: EventActor['kind']): {
    reg: EventRegistrationRow; entrant: MemberRow; held: SelectionRow[];
  } {
    const reg = eventRegistrations.findForEventById.get(registrationId, event.id) as EventRegistrationRow | undefined;
    if (!reg || reg.status !== 'confirmed' || reg.registration_type !== 'competitor') {
      throw new NotFoundError('Registration not found.');
    }
    const entrant = (by === 'admin' ? eventRegistrations.findRegistrantById : eventRegistrations.findMemberById)
      .get(reg.member_id) as MemberRow | undefined;
    if (!entrant) throw new NotFoundError('Registration not found.');
    return { reg, entrant, held: eventRegistrations.listSelectionsForRegistration.all(reg.id) as SelectionRow[] };
  }

  // Where an entry is edited, through the door the actor came in by.
  private entryEditHref(actor: EventActor, event: EventRow, registrationId: string): string {
    return actor.kind === 'admin'
      ? `/admin/events/${encodeURIComponent(event.id)}/registrations/${encodeURIComponent(registrationId)}/edit`
      : `${eventBasePath(event)}/participants/${encodeURIComponent(registrationId)}/edit`;
  }

  // Whom Add Entrant takes: on the administrator's page any live, onboarded
  // member; on the organizers' page, whoever uses it, a member the search offers.
  private findEntrant(actor: EventActor, memberId: string): MemberRow | null {
    return actor.kind === 'admin' ? findLiveMember(memberId) : findSearchableMember(memberId);
  }

  // Whom either entry form takes as a partner, by the same two pages.
  private entryPartnerFinder(
    actor: EventActor, event: EventRow, entrantId: string | null, held: readonly SelectionRow[],
  ): PartnerFinder {
    return actor.kind === 'admin'
      ? (_divisionId, chosenId) => findLiveMember(chosenId)
      : partnerFinder(event.id, entrantId, held);
  }

  // The divisions and partners an entry names, checked as the member's own
  // registration checks them: at least one division, and for a doubles one a
  // partner the actor's own form could show, never the entrant, eligible by
  // gender with the entrant. A doubles division may be left with no partner,
  // which the participant list flags. An Amateur choice is taken only where
  // the division offers prize money; elsewhere the form does not ask, so an
  // answer already stored stays. An unchanged entry in a division that
  // has results is taken as stored, so a partner who can no longer be chosen
  // does not stop a correction to another division. Its Amateur choice stays as
  // stored for an organizer, and is the administrator's to change. An unchanged
  // entry of a competitor who has died or left is taken as stored too, because
  // erasing their profile clears the gender the check reads. Where only its
  // partner changes, the competitor still counts as eligible for a division they
  // were already in. A women's division still checks the new partner's gender; a
  // mixed one cannot, having nothing to compare it with.
  private resolveEntry(
    actor: EventActor, event: EventRow, entrant: MemberRow, input: EntryInput, held: readonly SelectionRow[],
  ): ResolvedEntry[] {
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const findPartner = this.entryPartnerFinder(actor, event, entrant.id, held);
    const chosen = divisions.filter((d) => input.divisionIds.includes(d.id));
    if (chosen.length === 0) throw new ValidationError('Choose at least one competition to enter.');
    const withResults = divisionIdsWithResults(event.id);
    const departed = !eventRegistrations.findMemberById.get(entrant.id);
    return chosen.map((division) => {
      const chosenId = (input.partners.find((p) => p.divisionId === division.id)?.memberId ?? '').trim();
      const current = held.find((s) => s.discipline_id === division.id);
      const amateur = division.offers_prize_money === 1
        ? input.amateurIds.includes(division.id) : current?.enters_as_amateur === 1;
      const stored = departed || withResults.has(division.id) ? current : undefined;
      if (stored && (stored.partner_member_id ?? '') === chosenId) {
        return {
          division,
          partner: stored.partner_member_id === null
            ? null : { id: stored.partner_member_id, display_name: stored.partner_member_name ?? 'A member' },
          amateur: actor.kind === 'admin' ? amateur : stored.enters_as_amateur === 1,
        };
      }
      let partner: MemberRow | null = null;
      if (division.team_type === 'doubles') {
        if (chosenId !== '') {
          if (chosenId === entrant.id) {
            throw new ValidationError(`${entrant.display_name}'s ${division.name} partner has to be someone else.`);
          }
          partner = findPartner(division.id, chosenId);
          if (!partner) {
            throw new ValidationError(`The ${division.name} partner must be a footbag.org member. Search for them by name and choose them.`);
          }
        }
      }
      const genderErased = departed && current !== undefined && declaredGender(entrant.gender) === null;
      const refusal = genderErased && division.gender_eligibility === 'mixed' ? null : checkDivisionEligibility(
        division, genderErased ? 'female' : entrant.gender, partner && { gender: partner.gender }, entrant.display_name,
      );
      if (refusal) throw new ValidationError(refusal);
      return { division, partner, amateur };
    });
  }

  // Names for an entry's ids, and whether a division offers prize money, for
  // the preview and the change line.
  private entryNamers(event: EventRow): {
    divisionName: (id: string) => string; memberName: (id: string) => string; forPrize: (id: string) => boolean;
  } {
    const divisions = new Map((eventWrites.listDivisions.all(event.id) as DivisionRow[]).map((d) => [d.id, d]));
    return {
      divisionName: (id) => divisions.get(id)?.name ?? 'A removed competition',
      forPrize: (id) => divisions.get(id)?.offers_prize_money === 1,
      memberName: (id) => (eventRegistrations.findMemberById.get(id) as MemberRow | undefined)?.display_name ?? 'A member',
    };
  }

  private entryChanges(event: EventRow, before: EntrySnapshot | null, after: EntrySnapshot): EntryChanges {
    const { divisionName, memberName, forPrize } = this.entryNamers(event);
    const changes: EntryChanges = [{
      label: 'Competitions',
      before: before ? entriesText(before, divisionName, memberName, forPrize) : '(none)',
      after: entriesText(after, divisionName, memberName, forPrize),
    }];
    if (hasFees(event)) {
      changes.push({
        label: 'Payment',
        before: before?.paid_at_event ? PAID_AT_EVENT : '(none)',
        after: after.paid_at_event ? PAID_AT_EVENT : '(none)',
      });
    }
    return changes;
  }

  private writeEntriesInTx(registrationId: string, entries: readonly ResolvedEntry[], actorId: string, now: string): void {
    eventRegistrations.deleteSelections.run(registrationId);
    for (const e of entries) {
      eventRegistrations.insertSelection.run(
        `rsel_${newId()}`, now, actorId, now, actorId,
        registrationId, e.division.id, e.partner?.id ?? null, e.amateur ? 1 : 0,
      );
    }
  }

  // Why a member who already holds a registration is not added, and what to do
  // instead. A confirmed competitor's entry can be edited. A Spectator's and
  // one awaiting payment cannot: they are canceled first, which the first
  // results end for an organizer, since they complete the event, and never for
  // an administrator.
  private alreadyRegisteredRefusal(
    actor: EventActor, event: EventRow, memberName: string, own: OwnRegistrationRow,
  ): Extract<AddEntrantResult, { branch: 'already_registered' }> {
    if (own.status === 'confirmed' && own.registration_type === 'competitor') {
      return {
        branch: 'already_registered', standing: 'competitor',
        message: `${memberName} is already registered for this event. Edit their entry instead.`,
        link: { label: 'Edit Entry', href: this.entryEditHref(actor, event, own.id) },
      };
    }
    const spectator = own.status === 'confirmed';
    const standing = spectator ? 'spectator' : 'awaiting_payment';
    const why = `${memberName} was not added, because they ${spectator
      ? 'are already registered as a Spectator' : 'already have a registration awaiting payment'}`;
    if (actor.kind === 'organizer' && isTerminal(event)) {
      return {
        branch: 'already_registered', standing, link: null,
        message: spectator
          ? `${why}, and registrations can no longer be canceled once an event has results. `
            + 'You do not need to add them: put their name in the results file, and the result links to their member profile.'
          : `${why}.`,
      };
    }
    return actor.kind === 'admin'
      ? {
        branch: 'already_registered', standing,
        message: `${why}. In the event record's Registrations section, open Cancel This Registration under their name, then add them here.`,
        link: { label: 'Registrations', href: `/admin/events/${encodeURIComponent(event.id)}` },
      }
      : {
        branch: 'already_registered', standing,
        message: `${why}. On the Participants page, press Cancel Registration beside their name, then add them here.`,
        link: { label: 'Participants', href: `${eventBasePath(event)}/participants` },
      };
  }

  private addEntrantAs(
    actor: EventActor, event: EventRow, input: EntryInput, rawReason: string, confirmed: boolean,
  ): AddEntrantResult {
    const entrant = this.findEntrant(actor, input.memberId);
    if (!entrant) throw new ValidationError(ENTRANT_NEEDED);
    const own = eventRegistrations.findForMember.get(event.id, entrant.id) as OwnRegistrationRow | undefined;
    if (own && own.status !== 'canceled') {
      // A member already registered is edited, never added twice. The same
      // entry submitted again is the first submit's success when this actor's
      // add is what stands, and a state found in place otherwise.
      const held = eventRegistrations.listSelectionsForRegistration.all(own.id) as SelectionRow[];
      const entries = this.resolveEntry(actor, event, entrant, input, held);
      const paid = hasFees(event) ? input.paidAtEvent : false;
      if (own.status === 'confirmed' && own.registration_type === 'competitor'
        && sameSnapshot(heldSnapshot(held, own.paid_at_event_at), resolvedSnapshot(entries, paid))) {
        const ownAct = findStandingOwnAct(
          actor.memberId, 'event.registration_added', 'event.registration_canceled', 'event', event.id,
          { metadataKey: 'registration_id', id: own.id },
        );
        return {
          branch: ownAct ? 'own_repeat' : 'already_held',
          memberName: entrant.display_name,
          registrationId: own.id,
          divisionNames: held.map((s) => s.division_name),
        };
      }
      return this.alreadyRegisteredRefusal(actor, event, entrant.display_name, own);
    }
    this.assertCorrectionsOpen(event, actor.kind);
    const entries = this.resolveEntry(actor, event, entrant, input, []);
    const paid = hasFees(event) && input.paidAtEvent;
    const after = resolvedSnapshot(entries, paid);
    this.assertClosedDivisionsKept(actor, event, null, after);
    const reason = actor.kind === 'admin' ? reasonIfGiven(rawReason) : null;
    if (!confirmed) {
      return {
        branch: 'needs_confirmation', memberName: entrant.display_name, eventTitle: event.title,
        changes: this.entryChanges(event, null, after),
      };
    }

    const actorType = actor.kind === 'admin' ? 'admin' : 'member';
    const now = new Date().toISOString();
    const registrationId = own?.id ?? `reg_${newId()}`;
    transaction(() => {
      // The entry of a canceled registration goes when its row is used again,
      // so the audit row keeps it.
      const replaced = own
        ? heldSnapshot(eventRegistrations.listSelectionsForRegistration.all(own.id) as SelectionRow[], own.paid_at_event_at)
        : null;
      if (own) {
        // A member who withdrew or was canceled comes back on the same row,
        // with the t-shirt size they gave: neither entry form asks for it.
        const paymentId = paymentToLink(event.id, entrant.id, 'competitor');
        if (eventRegistrations.reactivate.run('competitor', 'confirmed', own.tshirt_size, now, paymentId, now, actor.memberId, own.id).changes !== 1) {
          throw new Error(`registration ${own.id} changed between its read and its reactivation`);
        }
      } else {
        eventRegistrations.insert.run(
          registrationId, now, actor.memberId, now, actor.memberId,
          event.id, entrant.id, now, 'competitor', 'confirmed', null,
        );
      }
      this.writeEntriesInTx(registrationId, entries, actor.memberId, now);
      if (paid || own?.paid_at_event_at) {
        eventRegistrations.setPaidAtEvent.run(paid ? now : null, paid ? actor.memberId : null, now, actor.memberId, registrationId);
      }
      const auditId = appendAuditEntry({
        actionType: 'event.registration_added',
        actorType,
        actorMemberId: actor.memberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: { registration_id: registrationId, member_id: entrant.id, before: replaced, after },
      });
      emailService.sendActNotice({
        template: 'event_registration_added',
        params: {
          memberName: entrant.display_name,
          eventTitle: event.title,
          eventDates: eventDatesPhrase(event.start_date, event.end_date),
          registrationSummary: registrationSummary(event, 'competitor', entries.map((e) => ({
            divisionName: e.division.name, partnerName: e.partner?.display_name ?? null, partnerHref: null, isAmateur: readsAsAmateur(e),
          })), own?.tshirt_size ?? null),
          byAdministrator: actor.kind === 'admin',
          reason,
        },
        memberId: entrant.id,
        actId: auditId,
      });
      notifyNamedPartnersInTx(registrationId);
    });
    return {
      branch: 'added', memberName: entrant.display_name, registrationId, divisionNames: entries.map((e) => e.division.name),
    };
  }

  private correctEntryAs(
    actor: EventActor, event: EventRow, registrationId: string, input: EntryInput, rawReason: string, confirmed: boolean,
  ): CorrectEntryResult {
    const { reg, entrant, held } = this.requireEditableEntry(event, registrationId, actor.kind);
    const entries = this.resolveEntry(actor, event,entrant, input, held);
    // Paid at the event is offered only where a fee applies; elsewhere the
    // mark stands as it is.
    const paid = hasFees(event) ? input.paidAtEvent : reg.paid_at_event_at !== null;
    const before = heldSnapshot(held, reg.paid_at_event_at);
    const after = resolvedSnapshot(entries, paid);
    const { divisionName, memberName } = this.entryNamers(event);
    if (sameSnapshot(before, after)) {
      // Nothing to change. Where this actor's own correction is what stands,
      // the first submit's line is reported from its record; where something
      // has changed the entry since, a partner's withdrawal say, it is not.
      const ownAct = findStandingOwnAct(
        actor.memberId, 'event.registration_corrected', 'event.registration_added', 'event', event.id,
        { metadataKey: 'registration_id', id: reg.id },
      );
      const recorded = ownAct && JSON.parse(ownAct.metadata_json) as { before: EntrySnapshot; after: EntrySnapshot };
      if (recorded && sameSnapshot(recorded.after, after)) {
        return {
          branch: 'own_repeat', memberName: entrant.display_name, registrationId: reg.id,
          whatChanged: entryChangePhrase(recorded.before, recorded.after, divisionName, memberName),
        };
      }
      return { branch: 'already_held', memberName: entrant.display_name, registrationId: reg.id, whatChanged: '' };
    }
    this.assertCorrectionsOpen(event, actor.kind);
    this.assertClosedDivisionsKept(actor, event, before, after);
    const reason = actor.kind === 'admin' ? reasonIfGiven(rawReason) : null;
    if (!confirmed) {
      return {
        branch: 'needs_confirmation', memberName: entrant.display_name, eventTitle: event.title,
        changes: this.entryChanges(event, before, after),
      };
    }

    const actorType = actor.kind === 'admin' ? 'admin' : 'member';
    const whatChanged = entryChangePhrase(before, after, divisionName, memberName);
    const now = new Date().toISOString();
    transaction(() => {
      this.writeEntriesInTx(reg.id, entries, actor.memberId, now);
      // A partner this entry no longer names keeps their own entry, now
      // naming nobody where it named this entrant, so the list flags it.
      const cleared: string[] = [];
      // Each old partner whose entry changed, with the divisions it changed in.
      const partnersLeft = new Map<string, { registration: OwnRegistrationRow; divisionIds: string[] }>();
      for (const s of held) {
        if (s.partner_member_id === null || (after.partners[s.discipline_id] ?? null) === s.partner_member_id) continue;
        const theirs = eventRegistrations.findForMember.get(event.id, s.partner_member_id) as OwnRegistrationRow | undefined;
        if (!theirs || theirs.status === 'canceled') continue;
        if (eventRegistrations.clearPartnerOnEntry.run(now, actor.memberId, theirs.id, s.discipline_id, entrant.id).changes > 0) {
          cleared.push(theirs.id);
          const left = partnersLeft.get(s.partner_member_id) ?? { registration: theirs, divisionIds: [] };
          left.divisionIds.push(s.discipline_id);
          partnersLeft.set(s.partner_member_id, left);
        }
      }
      if (before.paid_at_event !== after.paid_at_event) {
        eventRegistrations.setPaidAtEvent.run(paid ? now : null, paid ? actor.memberId : null, now, actor.memberId, reg.id);
      } else {
        eventRegistrations.touch.run(now, actor.memberId, reg.id);
      }
      const auditId = appendAuditEntry({
        actionType: 'event.registration_corrected',
        actorType,
        actorMemberId: actor.memberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: {
          registration_id: reg.id, member_id: entrant.id, before, after,
          partner_cleared_registration_ids: cleared,
        },
      });
      const byAdministrator = actor.kind === 'admin';
      const eventDates = eventDatesPhrase(event.start_date, event.end_date);
      emailService.sendActNotice({
        template: 'event_registration_corrected',
        params: {
          memberName: entrant.display_name,
          eventTitle: event.title,
          eventDates,
          whatChanged: `${whatChanged}.`,
          registrationSummary: registrationSummary(event, 'competitor', entries.map((e) => ({
            divisionName: e.division.name, partnerName: e.partner?.display_name ?? null, partnerHref: null, isAmateur: readsAsAmateur(e),
          })), reg.tshirt_size),
          byAdministrator,
          reason,
        },
        memberId: entrant.id,
        actId: auditId,
      });
      // An old partner's registration changed too: they are told which of
      // their entries now names no partner, once each.
      for (const [partnerId, left] of partnersLeft) {
        const partner = eventRegistrations.findMemberById.get(partnerId) as MemberRow | undefined;
        if (!partner) continue;
        const theirEntries = eventRegistrations.listSelectionsForRegistration.all(left.registration.id) as SelectionRow[];
        emailService.sendActNotice({
          template: 'event_registration_corrected',
          params: {
            memberName: partner.display_name,
            eventTitle: event.title,
            eventDates,
            whatChanged: `${left.divisionIds.map((id) => `${divisionName(id)} partner removed`).join(', ')}.`,
            registrationSummary: registrationSummary(
              event, left.registration.registration_type, theirEntries.map(toEntryView), left.registration.tshirt_size,
            ),
            byAdministrator,
            reason,
          },
          memberId: partnerId,
          actId: auditId,
        });
      }
      notifyNamedPartnersInTx(reg.id);
    });
    return { branch: 'corrected', memberName: entrant.display_name, registrationId: reg.id, whatChanged };
  }

  // The form both doors share: the entrant (searched for on Add Entrant,
  // named on Edit Entry), every division with a partner picker on each doubles
  // one, Paid at the event where a fee applies, and an administrator's reason.
  // A division that has results shows an organizer the entry as stored, whatever
  // was typed, and stays open to an administrator.
  private entryFormContent(
    event: EventRow, actor: EventActor,
    entry: { reg: EventRegistrationRow; entrant: MemberRow; held: SelectionRow[] } | null,
    form: EntryFormState | undefined, picker: PickerRequest | undefined,
    frame: {
      formId: string; formAction: string; cancelHref: string; submitLabel: string;
      withReason: boolean; cancelRegistrationAction: string | null;
    },
  ): EntryFormContent {
    const intent = picker?.intent ?? null;
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const entersAsAmateur = entry?.held.some((s) => s.enters_as_amateur === 1) ?? false;
    const input: EntryInput = form?.input ?? (entry
      ? {
        memberId: entry.entrant.id,
        divisionIds: entry.held.map((s) => s.discipline_id),
        partners: entry.held
          .filter((s) => s.partner_member_id !== null)
          .map((s) => ({ divisionId: s.discipline_id, memberId: s.partner_member_id ?? '' })),
        // As the entrant chose where they are entered; an Amateur's box starts
        // ticked where they are not yet, so moving an entry keeps the choice.
        amateurIds: divisions.map((d) => d.id).filter((id) => {
          const held = entry.held.find((s) => s.discipline_id === id);
          return held ? held.enters_as_amateur === 1 : entersAsAmateur;
        }),
        paidAtEvent: entry.reg.paid_at_event_at !== null,
      }
      : { memberId: '', divisionIds: [], partners: [], amateurIds: [], paidAtEvent: false });

    let entrantPicker: MemberPickerView | null = null;
    let entrantId: string | null = entry?.entrant.id ?? null;
    if (!entry) {
      const chosenId = intent?.kind === 'choose' && intent.key === 'entrant' ? intent.memberId : input.memberId;
      const chosen = this.findEntrant(actor, chosenId);
      entrantId = chosen?.id ?? null;
      entrantPicker = buildMemberPicker({
        formId: frame.formId,
        formAction: frame.formAction,
        fieldName: 'member_id',
        fieldKey: 'entrant',
        label: 'Entrant',
        searchLabel: "Entrant's name",
        openLabel: 'Choose Member',
        rowAction: { label: 'Choose', completes: false, ariaLabel: (name) => `Choose ${name} as entrant` },
        chosen: chosen ? toPickerMember(chosen) : null,
        intent,
        openOnLoad: true,
        query: picker?.query ?? '',
        search: runPickerSearch(picker, 'entrant', actor.memberId, [], actor.kind === 'admin'),
        notFoundHint: WALK_UP_HINT,
      });
    }

    const published = divisionIdsWithResults(event.id);
    const findPartner = this.entryPartnerFinder(actor, event, entrantId, entry?.held ?? []);
    const partnerPicker = (d: DivisionRow): MemberPickerView => {
      const key = `partner-${d.id}`;
      const chosenId = intent?.key === key && intent.kind === 'choose'
        ? intent.memberId
        : intent?.key === key && intent.kind === 'remove'
          ? ''
          : input.partners.find((p) => p.divisionId === d.id)?.memberId ?? '';
      const partner = findPartner(d.id, chosenId);
      // A partner the published results rest on stays named after they can no
      // longer be chosen, so saving another change does not drop them.
      const kept = !partner && chosenId !== '' && published.has(d.id)
        ? entry?.held.find((s) => s.discipline_id === d.id && s.partner_member_id === chosenId) : undefined;
      return buildMemberPicker({
        formId: frame.formId,
        formAction: frame.formAction,
        fieldName: 'partner',
        fieldKey: key,
        label: 'Partner',
        searchLabel: "Partner's name",
        openLabel: 'Choose Partner',
        rowAction: { label: 'Choose', completes: false, ariaLabel: (name) => `Choose ${name} as partner for ${d.name}` },
        chosen: kept
          ? { memberId: chosenId, displayName: kept.partner_member_name ?? 'A member', location: null }
          : partner && partner.id !== entrantId ? toPickerMember(partner) : null,
        intent,
        openOnLoad: false,
        query: picker?.query ?? '',
        search: runPickerSearch(picker, key, actor.memberId, entrantId ? [entrantId] : [], actor.kind === 'admin'),
        notFoundHint: WALK_UP_HINT,
        canRemove: entry !== null,
      });
    };

    const divisionView = (d: DivisionRow): EntryDivisionView => {
      if (actor.kind === 'admin' || !published.has(d.id)) {
        return {
          id: d.id, name: d.name, checked: input.divisionIds.includes(d.id),
          amateur: d.offers_prize_money === 1 ? { checked: input.amateurIds.includes(d.id) } : null,
          partnerPicker: d.team_type === 'doubles' ? partnerPicker(d) : null, closed: null,
        };
      }
      const stored = entry?.held.find((s) => s.discipline_id === d.id);
      const partnerId = stored?.partner_member_id ?? '';
      return {
        id: d.id, name: d.name, checked: stored !== undefined, amateur: null, partnerPicker: null,
        closed: {
          label: DIVISION_CLOSED_LABEL,
          partnerId,
          partnerText: partnerId === '' ? null : `Partner: ${stored?.partner_member_name ?? 'A member'}`,
        },
      };
    };
    return {
      formId: frame.formId,
      formAction: frame.formAction,
      cancelHref: frame.cancelHref,
      eventTitle: event.title,
      eventDates: eventDatesPhrase(event.start_date, event.end_date),
      entrantPicker,
      entrantName: entry?.entrant.display_name ?? null,
      divisions: divisions.map(divisionView),
      hasDivisions: divisions.length > 0,
      paidAtEvent: hasFees(event) ? { checked: input.paidAtEvent } : null,
      reasonField: frame.withReason ? { value: form?.reason ?? '' } : null,
      errorMessage: form?.message ?? null,
      errorLink: form?.link ?? null,
      submitLabel: frame.submitLabel,
      cancelRegistrationAction: frame.cancelRegistrationAction,
    };
  }

  // The participant list's division groups: each division's confirmed
  // entries, with the partner a doubles entry names or its flag for naming
  // none, and how the entrant paid. Once a division has results its entries
  // are closed, so nothing in it is flagged for fixing.
  private divisionGroups(event: EventRow, editHref: ((registrationId: string) => string) | null): DivisionGroupView[] {
    const rows = eventRegistrations.listConfirmedEntriesByDivision.all(event.id) as Array<{
      registration_id: string; discipline_id: string; partner_member_id: string | null;
      division_name: string; team_type: string; member_id: string; registration_type: RegistrationType;
      paid_at_event_at: string | null; display_name: string; slug: string;
      partner_member_name: string | null; payment_status: string | null;
    }>;
    const pairings = pairingsForEvent(event.id);
    const withResults = divisionIdsWithResults(event.id);
    const groups = new Map<string, DivisionGroupView>();
    for (const r of rows) {
      const pairsOpen = r.team_type === 'doubles' && !withResults.has(r.discipline_id);
      const pairing = pairsOpen ? pairings.get(`${r.registration_id}|${r.discipline_id}`) : undefined;
      let group = groups.get(r.discipline_id);
      if (!group) {
        group = { name: r.division_name, confirmedCount: 0, isDoubles: r.team_type === 'doubles', pairsOpen, rows: [] };
        groups.set(r.discipline_id, group);
      }
      group.confirmedCount += 1;
      group.rows.push({
        registrationId: r.registration_id,
        entrantName: r.display_name,
        entrantHref: `/members/${encodeURIComponent(r.slug)}`,
        partnerName: r.partner_member_name,
        noPartner: pairsOpen && r.partner_member_id === null,
        pairingFlag: pairing === 'unconfirmed' ? "Partner hasn't confirmed"
          : pairing === 'named_other' ? 'Partner named someone else' : null,
        pairingKind: pairing === 'unconfirmed' || pairing === 'named_other' ? pairing : null,
        paymentLabel: paymentLabel(r.payment_status, r.paid_at_event_at, feeOwed(event, { status: 'confirmed', registration_type: r.registration_type })),
        editHref: editHref && r.registration_type === 'competitor' ? editHref(r.registration_id) : null,
      });
    }
    return [...groups.values()];
  }

  // ── Organizer management: participants, exports, email ─────────────────────

  /**
   * The organizers' participant list: every registration still standing, and
   * above it the confirmed entries grouped by division. `entryId` names the
   * entry a correction just saved, linked beside its notice.
   */
  getParticipantsPage(
    eventKey: string, viewerMemberId: string, sort: string | undefined,
    opts: { notice?: OutcomeNoticeView | null; entryId?: string } = {},
  ): PageViewModel<ParticipantsContent> {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    const base = eventBasePath(event);
    const bySort = sort === 'date' ? 'date' : 'name';
    const rows = this.participantRows(event);
    if (bySort === 'date') rows.sort((a, b) => a.registered_at.localeCompare(b.registered_at) || a.id.localeCompare(b.id));
    const showPayment = hasFees(event);
    const canCancel = event.status !== 'completed' && event.status !== 'canceled';
    const canMark = ATTENDANCE_STATUSES.includes(event.status) && lastDayHasCome(event);
    const correctionsOpen = this.correctionsClosedText(event, 'organizer') === null;
    const editHref = (registrationId: string): string => `${base}/participants/${encodeURIComponent(registrationId)}/edit`;
    const divisionGroups = this.divisionGroups(event, correctionsOpen ? editHref : null);
    const noticeEntry = opts.notice && opts.entryId && correctionsOpen
      && divisionGroups.some((g) => g.rows.some((r) => r.registrationId === opts.entryId))
      ? opts.entryId : null;
    return {
      seo: { title: `Participants: ${event.title}`, noindex: true },
      page: {
        sectionKey: 'events',
        pageKey: 'event_participants',
        title: 'Participants',
        intro: `Everyone registered for ${event.title}. Only this event's organizers see this page.`,
      },
      navigation: { contextLinks: [{ label: `Back to Manage ${event.title}`, href: `${base}/manage` }] },
      content: {
        notice: opts.notice ?? null,
        noticeEditHref: noticeEntry ? editHref(noticeEntry) : null,
        addEntrantHref: correctionsOpen ? `${base}/participants/add` : null,
        divisionGroups,
        hasDivisionGroups: divisionGroups.length > 0,
        eventTitle: event.title,
        confirmedCount: rows.filter((r) => r.status === 'confirmed').length,
        pendingCount: rows.filter((r) => r.status === 'pending').length,
        attendanceAction: canMark ? `${base}/attendance` : null,
        showPayment,
        showTshirt: event.is_tshirt_size_collected === 1,
        sortLinks: [
          { label: 'Sort by Name', href: `${base}/participants`, isActive: bySort === 'name' },
          { label: 'Sort by Registration Date', href: `${base}/participants?sort=date`, isActive: bySort === 'date' },
        ],
        rows: rows.map((r) => ({
          registrationId: r.id,
          name: r.display_name,
          profileHref: `/members/${encodeURIComponent(r.slug)}`,
          registeredOn: r.registered_at.slice(0, 10),
          statusLabel: r.status === 'confirmed' ? 'Confirmed' : 'Awaiting payment',
          typeLabel: REGISTRATION_TYPE_LABELS[r.registration_type],
          tierLabel: tierBadgeShort(r.tier_status) ?? TIER_NAMES.tier0,
          activePlayerLabel: r.is_active_player === 1 ? 'Active Player' : '',
          location: personLocation(r.city, r.region, r.country)?.text ?? '',
          email: r.email_visibility === 'members' ? r.login_email : null,
          paymentLabel: showPayment ? paymentLabel(r.payment_status, r.paid_at_event_at, feeOwed(event, r)) : null,
          tshirtSize: r.tshirt_size,
          entries: r.entries,
          cancelAction: canCancel ? `${base}/registrations/${encodeURIComponent(r.id)}/cancel` : null,
          attendedLabel: r.attended_at ? 'Attended' : null,
          canMarkAttended: canMark && r.status === 'confirmed' && !r.attended_at,
        })),
        hasRows: rows.length > 0,
        csvHref: `${base}/participants.csv`,
        checkInByNameHref: `${base}/check-in-sheet`,
        checkInByTypeHref: `${base}/check-in-sheet?sort=type`,
        summaryHref: `${base}/summary`,
        emailHref: event.status === 'canceled' ? null : `${base}/email`,
        manageHref: `${base}/manage`,
      },
    };
  }

  /** The confirmed participants as a CSV download. */
  getParticipantsCsv(eventKey: string, viewerMemberId: string): { filename: string; body: string } {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    const rows = this.participantRows(event).filter((r) => r.status === 'confirmed');
    // A free event has no payment to report, so its export carries no payment
    // column, as its participant page shows none.
    const charges = hasFees(event);
    const lines = [csvRow([
      'Name', 'Email', 'City', 'Country', 'Registered', 'Tier', 'Active Player',
      ...(charges ? ['Payment'] : []),
      'Registration Type', 'Competitions', 'Partners', 'Amateur Entries', 'T-shirt Size',
    ])];
    for (const r of rows) {
      lines.push(csvRow([
        r.display_name,
        r.email_visibility === 'members' ? r.login_email : '',
        r.city,
        r.country ? (canonicalCountryName(r.country) ?? r.country) : '',
        r.registered_at.slice(0, 10),
        tierBadgeShort(r.tier_status) ?? TIER_NAMES.tier0,
        r.is_active_player === 1 ? 'Yes' : 'No',
        ...(charges ? [paymentLabel(r.payment_status, r.paid_at_event_at, feeOwed(event, r))] : []),
        REGISTRATION_TYPE_LABELS[r.registration_type],
        r.entries.map((e) => e.divisionName).join('; '),
        r.entries.filter((e) => e.partner).map((e) => `${e.divisionName}: ${e.partner}`).join('; '),
        r.entries.filter((e) => e.amateurLabel).map((e) => e.divisionName).join('; '),
        r.tshirt_size ?? '',
      ]));
    }
    return {
      filename: downloadFilename(event.title, 'participants', new Date().toISOString(), 'csv'),
      body: lines.join(''),
    };
  }

  /** The registration summary dashboard, counted from the tables on each request. */
  getRegistrationSummaryPage(eventKey: string, viewerMemberId: string): PageViewModel<RegistrationSummaryContent> {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    const base = eventBasePath(event);
    return {
      seo: { title: `Registration Summary: ${event.title}`, noindex: true },
      page: {
        sectionKey: 'events',
        pageKey: 'event_registration_summary',
        title: 'Registration Summary',
        intro: `How registration for ${event.title} stands right now. Counts are confirmed registrations unless a line says otherwise.`,
      },
      navigation: { contextLinks: [{ label: 'Back to Participants', href: `${base}/participants` }] },
      content: this.registrationSummary(event, new Date(), `${base}/participants`),
    };
  }

  /**
   * An administrator's view of any event's registration summary, by event
   * id: the same counts its organizers see. AdminEventService shapes the page.
   */
  getAdminRegistrationSummary(eventId: string): { eventTitle: string; content: RegistrationSummaryContent } {
    const event = this.requireEventById(eventId);
    return { eventTitle: event.title, content: this.registrationSummary(event, new Date(), null) };
  }

  // The summary's counts, read on demand: totals by registration type, by
  // competition category and by division, entry fees in the event's currency,
  // and confirmed registrations for every day from registration opening to
  // today, a day without one included. Every figure counts the registrations
  // themselves, whatever became of the member, so they agree with each other.
  private registrationSummary(event: EventRow, now: Date, participantsHref: string | null): RegistrationSummaryContent {
    const rows = eventRegistrations.listForSummary.all(event.id) as SummaryRegistrationRow[];
    const confirmed = rows.filter((r) => r.status === 'confirmed');
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const byCategoryRows = eventRegistrations.countConfirmedByCategory.all(event.id) as Array<{
      discipline_category: string; registered: number;
    }>;
    const payments = summarizeFees(
      event, rows, eventRegistrations.listFeesOfCanceledRegistrations.all(event.id) as Array<{ status: string; amount_cents: number }>,
    );
    const days = eventRegistrations.countConfirmedByDay.all(event.id) as Array<{ day: string; registered: number }>;
    const tshirtCounts = new Map<string, number>();
    for (const r of confirmed) if (r.tshirt_size) tshirtCounts.set(r.tshirt_size, (tshirtCounts.get(r.tshirt_size) ?? 0) + 1);

    // Each category the event offers, in the order its first division appears.
    const categoryCounts = new Map(byCategoryRows.map((r) => [r.discipline_category, r.registered]));
    const categories: string[] = [];
    for (const d of divisions) {
      if (d.discipline_category && !categories.includes(d.discipline_category)) categories.push(d.discipline_category);
    }

    const timeline = registrationTimeline(days, event.reg_opened_at, now);
    return {
      eventTitle: event.title,
      confirmedCount: confirmed.length,
      pendingCount: rows.filter((r) => r.status === 'pending').length,
      byType: (Object.keys(REGISTRATION_TYPE_LABELS) as RegistrationType[]).map((t) => ({
        label: REGISTRATION_TYPE_LABELS[t],
        count: confirmed.filter((r) => r.registration_type === t).length,
      })),
      byCategory: categories.map((c) => ({ label: sportLabel(c), count: categoryCounts.get(c) ?? 0 })),
      byDivision: divisions.map((d) => ({ name: d.name, count: d.confirmed_count })),
      hasDivisions: divisions.length > 0,
      payments,
      hasPayments: payments.length > 0,
      timeline,
      hasTimeline: timeline.length > 0,
      tshirts: event.is_tshirt_size_collected === 1
        ? TSHIRT_SIZES.map((size) => ({ size, count: tshirtCounts.get(size) ?? 0 }))
        : null,
      participantsHref,
    };
  }

  /**
   * The check-in sheet for the venue, as a printable document: every
   * confirmed participant with a box to tick and room for notes, sorted by
   * name or grouped by registration type.
   */
  getCheckInSheet(eventKey: string, viewerMemberId: string, sort: string | undefined): { filename: string; document: PrintableDocument } {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    const byType = sort === 'type';
    const rows = this.participantRows(event).filter((r) => r.status === 'confirmed');
    const showTshirt = event.is_tshirt_size_collected === 1;
    const now = new Date().toISOString();
    const columns: PrintColumn[] = [
      { header: 'Name', width: 3, kind: 'text' },
      { header: 'Type', width: 1.6, kind: 'text' },
      { header: 'Competitions', width: 4, kind: 'text' },
      { header: 'Partner', width: 2.4, kind: 'text' },
      { header: 'Payment', width: 1.4, kind: 'text' },
      ...(showTshirt ? [{ header: 'T-shirt', width: 0.9, kind: 'text' as const }] : []),
      { header: 'In', width: 0.6, kind: 'checkbox' },
      { header: 'Notes', width: 3, kind: 'writeIn' },
    ];
    const toRow = (r: ParticipantRow): PrintRow => ({
      kind: 'row',
      cells: [
        r.display_name,
        REGISTRATION_TYPE_LABELS[r.registration_type],
        r.entries.map((e) => e.divisionName + (e.amateurLabel ? ` (${e.amateurLabel})` : '')).join('\n'),
        r.entries.map((e) => e.partner ?? '').filter((p) => p !== '').join('\n'),
        paymentLabel(r.payment_status, r.paid_at_event_at, feeOwed(event, r)),
        ...(showTshirt ? [r.tshirt_size ?? ''] : []),
        null,
        null,
      ],
    });
    const printRows: PrintRow[] = [];
    if (byType) {
      for (const t of Object.keys(REGISTRATION_TYPE_LABELS) as RegistrationType[]) {
        const group = rows.filter((r) => r.registration_type === t);
        if (group.length === 0) continue;
        printRows.push({ kind: 'group', label: `${REGISTRATION_TYPE_LABELS[t]} (${group.length})` });
        for (const r of group) printRows.push(toRow(r));
      }
    } else {
      for (const r of rows) printRows.push(toRow(r));
    }
    const place = [event.city, event.country ? (canonicalCountryName(event.country) ?? event.country) : ''].filter(Boolean).join(', ');
    return {
      filename: downloadFilename(event.title, 'checkin', now, 'pdf'),
      document: {
        title: `Check-in Sheet: ${event.title}`,
        subtitle: `${eventDatesPhrase(event.start_date, event.end_date)}${place ? `, ${place}` : ''}. ${rows.length} confirmed participant${rows.length === 1 ? '' : 's'}.`,
        orientation: 'landscape',
        runningHeader: `${event.title}: check-in sheet`,
        generatedLabel: `Printed from footbag.org on ${now.slice(0, 10)}`,
        blocks: [{
          kind: 'table',
          columns,
          rows: printRows,
          emptyText: 'No confirmed participants yet.',
        }],
      },
    };
  }

  /** The participant email form, with the event's sent emails beneath it. */
  getEmailParticipantsPage(
    eventKey: string, viewerMemberId: string,
    form: {
      values?: { subject: string; bodyText: string; sendToken: string };
      fieldErrors?: Record<string, string>; message?: string; preview?: boolean;
      notice?: OutcomeNoticeView | null;
    } = {},
  ): PageViewModel<EmailParticipantsContent> {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    const base = eventBasePath(event);
    const values = form.values ?? { subject: '', bodyText: '', sendToken: randomUUID() };
    // A canceled event never reopens, so its page only shows what was sent.
    const isClosed = event.status === 'canceled';
    const recipients = this.participantRows(event).filter((r) => r.status === 'confirmed').length;
    const sent = emailArchives.listForEvent.all(event.id) as Array<{
      subject: string; body_text: string; sent_at: string; recipient_count: number; sender_name: string | null;
    }>;
    return {
      seo: { title: `Email Participants: ${event.title}`, noindex: true },
      page: {
        sectionKey: 'events',
        pageKey: 'event_email_participants',
        title: 'Email Participants',
        ...(isClosed
          ? {}
          : { intro: `Send a plain-text email to everyone confirmed for ${event.title}. One email can go out per event each day.` }),
      },
      navigation: { contextLinks: [{ label: 'Back to Participants', href: `${base}/participants` }] },
      content: {
        notice: form.notice ?? null,
        eventTitle: event.title,
        isClosed,
        formAction: `${base}/email`,
        values,
        fieldErrors: form.fieldErrors ?? {},
        errorMessage: form.message ?? null,
        recipientCount: recipients,
        preview: form.preview && !form.message
          ? {
            subject: values.subject,
            bodyText: participantEmailBody(
              values.bodyText, event.title,
              (eventRegistrations.findMemberById.get(viewerMemberId) as MemberRow | undefined)?.display_name,
            ),
          }
          : null,
        sendBlockedText: this.participantEmailBlockedText(event, new Date().toISOString()),
        sent: sent.map((s) => ({
          subject: s.subject,
          bodyText: s.body_text,
          sentOn: s.sent_at.slice(0, 10),
          senderName: s.sender_name ?? 'A former organizer',
          recipientCount: s.recipient_count,
        })),
        hasSent: sent.length > 0,
        participantsHref: `${base}/participants`,
      },
    };
  }

  /**
   * Check the participant email and, unless only previewing, send it to every
   * confirmed participant through the outbox, archived and audited. A preview
   * returns the text a send would carry. One send per event in any 24 hours.
   * The same form submitted again reports its first send; a preview of a
   * message already sent is refused.
   */
  emailParticipants(
    memberId: string, eventKey: string,
    input: { subject: string; bodyText: string; sendToken: string }, previewOnly: boolean,
  ): { branch: 'preview'; values: { subject: string; bodyText: string; sendToken: string } } | EmailParticipantsResult {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    const compose = readParticipantEmail(input);
    const key = participantEmailKey(event.id, memberId, compose);
    if (!previewOnly && outbox.findAnyInKeyRange.get(`${key}:`, `${key};`)) {
      // The first submit's send is the event's newest archived email.
      const latest = emailArchives.listForEvent.get(event.id) as { recipient_count: number } | undefined;
      return { branch: 'own_repeat', recipients: latest?.recipient_count ?? 0 };
    }
    const tokenKey = `event-email:${event.id}:${compose.sendToken}`;
    // Also reached by a preview of the very message already sent.
    if (outbox.findAnyInKeyRange.get(`${tokenKey}:`, `${tokenKey};`)) {
      throw new ValidationError('This message was already sent. Open the email page again to write a new one.');
    }
    const now = new Date().toISOString();
    const blocked = this.participantEmailBlockedText(event, now);
    if (blocked) throw new ValidationError(blocked);
    if (previewOnly) return { branch: 'preview', values: compose };

    const sender = eventRegistrations.findMemberById.get(memberId) as MemberRow | undefined;
    const bodyText = participantEmailBody(compose.bodyText, event.title, sender?.display_name);
    let result: EmailParticipantsResult = {
      branch: 'no_recipients',
      confirmed: this.participantRows(event).filter((r) => r.status === 'confirmed').length,
    };
    transaction(() => {
      // Counted again inside the transaction, so two overlapping sends cannot
      // both pass the daily limit.
      if (this.participantEmailBlockedText(event, now)) throw new ValidationError(PARTICIPANT_EMAIL_DAILY);
      const enqueued = getCommunicationService().enqueue({
        audience: { kind: 'event', eventId: event.id },
        subject: compose.subject,
        bodyText,
        idempotencyKey: key,
      });
      if (enqueued.recipients === 0) return;
      const archiveId = `bcast_${newId()}`;
      emailArchives.insertArchive.run(
        archiveId, now, memberId, now, memberId,
        'event_participants', null, event.id,
        memberId, null, compose.subject, bodyText, now, enqueued.enqueued, key,
      );
      appendAuditEntry({
        actionType: 'event.participants_emailed',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'event',
        entityId: event.id,
        // The message lives on the archive row this names.
        metadata: {
          archive_id: archiveId,
          recipients: enqueued.recipients,
          enqueued: enqueued.enqueued,
          suppressed: enqueued.suppressed,
        },
      });
      result = { branch: 'sent', recipients: enqueued.recipients };
    });
    return result;
  }

  private participantEmailBlockedText(event: EventRow, nowIso: string): string | null {
    // A canceled event never reopens, and its cancellation email is the last
    // one its registrants get.
    if (event.status === 'canceled') {
      return 'This event was canceled, so participants can no longer be emailed from here. The cancellation email went to everyone registered who could receive email.';
    }
    if (event.status === 'draft' || event.status === 'pending_approval') {
      return 'Participant email is available once the event is open for registration.';
    }
    const since = new Date(Date.parse(nowIso) - 24 * 60 * 60 * 1000).toISOString();
    const { n } = emailArchives.countEventSentSince.get(event.id, since) as { n: number };
    return n > 0 ? PARTICIPANT_EMAIL_DAILY : null;
  }

  // Every registration still standing, with the member's details and the
  // entries each makes, sorted by name as a person reads it: an accented letter
  // beside its plain one, upper and lower case together.
  private participantRows(event: EventRow): ParticipantRow[] {
    const rows = eventRegistrations.listParticipantsForEvent.all(event.id) as Array<Omit<ParticipantRow, 'entries'>>;
    const entries = eventRegistrations.listParticipantEntriesForEvent.all(event.id) as Array<{
      registration_id: string; division_name: string; offers_prize_money: number;
      partner_member_name: string | null; enters_as_amateur: number;
    }>;
    const byRegistration = new Map<string, ParticipantEntryView[]>();
    for (const e of entries) {
      const list = byRegistration.get(e.registration_id) ?? [];
      list.push({
        divisionName: e.division_name,
        partner: e.partner_member_name,
        amateurLabel: e.offers_prize_money === 1 && e.enters_as_amateur === 1 ? 'Amateur' : null,
      });
      byRegistration.set(e.registration_id, list);
    }
    return rows
      .map((r) => ({ ...r, entries: byRegistration.get(r.id) ?? [] }))
      .sort((a, b) => a.display_name.localeCompare(b.display_name, 'en') || (a.id < b.id ? -1 : 1));
  }

  // ── Results upload and attendance ──────────────────────────────────────────
  //
  // An organizer uploads results from the event's last day onward, as a file
  // read into a preview and written only when the organizer commits it. The
  // commit writes the results, completes the event, and marks every placing
  // member with a confirmed registration attended; the attendance screen and
  // the participant list mark the rest. Each attendance grants or extends a
  // Tier 0 member's Active Player standing in the same transaction.

  /** What an event owes after it ends, read now. */
  getEventObligations(
    event: { id: string; end_date: string; sanction_status: string; time_zone: string | null },
  ): EventObligations {
    const summarySent = (eventResults.hasSummarySent.get(event.id) as { sent: number }).sent === 1;
    return eventObligations(event, readResultsState(event.id), summarySent, todayAt(event));
  }

  /** The results upload page, with the preview when the organizer has asked for one. */
  getResultsUploadPage(
    eventKey: string, viewerMemberId: string,
    opts: {
      notice?: OutcomeNoticeView | null;
      errorMessage?: string | null;
      preview?: { input: ResultsUploadInput; result: ResultsPreview } | null;
    } = {},
  ): PageViewModel<ResultsUploadContent> {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    const base = eventBasePath(event);
    const obligations = this.getEventObligations(event);
    const notYetText = this.resultsClosedText(event);
    // A canceled event owes nothing and had nobody attend, so its page only
    // says why no results can be uploaded.
    const isCanceled = event.status === 'canceled';
    const owed = !isCanceled && obligations.isSanctioned && lastDayHasCome(event)
      ? divisionsWithoutResults(event.id).filter((d) => d.exception !== 'granted')
      : [];
    return {
      seo: { title: `Upload Results: ${event.title}`, noindex: true },
      page: {
        sectionKey: 'events',
        pageKey: 'event_results_upload',
        title: 'Upload Results',
        intro: `Upload the results of ${event.title} as a CSV file. You check a preview first, and nothing shows on the event page until you publish it.`,
      },
      navigation: { contextLinks: [{ label: `Back to Manage ${event.title}`, href: `${base}/manage` }] },
      content: {
        notice: opts.notice ?? null,
        errorMessage: opts.errorMessage ?? null,
        eventTitle: event.title,
        badge: obligations.showBadge && !isCanceled ? SANCTION_BADGE_TEXT : null,
        notYetText,
        canUpload: notYetText === null,
        showsUploadSection: notYetText === null || notYetText !== opts.errorMessage,
        hasResults: (eventResults.countEntries.get(event.id) as { n: number }).n > 0,
        previewAction: `${base}/results/preview`,
        commitAction: `${base}/results`,
        templateHref: `${base}/results/template.csv`,
        eventHref: base,
        attendanceHref: isCanceled ? null : `${base}/attendance`,
        maxSizeText: `${RESULTS_FILE_MAX_BYTES / 1024} KB and ${RESULTS_FILE_MAX_ROWS} rows`,
        preview: opts.preview ? toResultsPreviewView(opts.preview.input, opts.preview.result, obligations.isSanctioned, base) : null,
        // A division whose exception request is waiting is still owed, but is
        // marked as asked, and the notice offers an exception only while some
        // owed division has none waiting.
        missingDivisionsNotice: owed.length > 0
          ? `These divisions still have no results: ${owed.map((d) => (d.exception === 'requested' ? `${d.name} (exception requested)` : d.name)).join(', ')}. `
            + (owed.some((d) => d.exception === null)
              ? 'Upload their results, or ask the Sanctioning Director for an exception.'
              : 'Upload their results, or wait for the Sanctioning Director to decide the exception request.')
          : null,
        exceptionHref: owed.some((d) => d.exception === null) ? `${base}/results/exception` : null,
      },
    };
  }

  /** The blank results file, its columns named. */
  getResultsTemplate(eventKey: string, viewerMemberId: string): { filename: string; body: string } {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    return {
      filename: downloadFilename(event.title, 'results', new Date().toISOString(), 'csv'),
      body: resultsFileTemplate(),
    };
  }

  /** Read an uploaded results file into its preview. Writes nothing. */
  previewResults(memberId: string, eventKey: string, input: ResultsUploadInput): ResultsPreview {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    const closed = this.resultsClosedText(event);
    if (closed) throw new ValidationError(closed);
    return this.readResults(event, input);
  }

  /**
   * Commit a previewed results file: the upload, its entries and their
   * competitors, any division that ran unadvertised, the event's completion,
   * the end of any exception request the results answer and of a standing
   * "Event Not Held", and the attendance of every placing member with a confirmed registration,
   * in one transaction. The write path takes the file and the organizer's
   * decisions, not a request, so another caller can use it.
   */
  commitResults(memberId: string, eventKey: string, input: ResultsUploadInput): CommitResultsResult {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    const closed = this.resultsClosedText(event);
    if (closed) throw new ValidationError(closed);
    const preview = this.readResults(event, input);
    const fileHash = createHash('sha256').update(input.text).digest('hex');
    if (!preview.committable) {
      const own = findStandingOwnAct(
        memberId, 'event.results_uploaded', 'event.results_uploaded', 'event', event.id,
        { metadataKey: 'file_sha256', id: fileHash },
      );
      if (own) return { branch: 'own_repeat', rowCount: preview.rowCount, attendedCount: 0 };
      throw new ValidationError(preview.fileErrors[0] ?? preview.problems[0] ?? 'The file has no results to publish.');
    }
    const candidates = eventRegistrations.listConfirmedForAttendance.all(event.id) as AttendanceCandidateRow[];
    const byRegistration = new Map(candidates.map((c) => [c.id, c]));
    const now = new Date().toISOString();
    let attendedCount = 0;
    transaction(() => {
      // Read before this upload is written. An upload stays on record when its
      // results are removed, and imported results have no upload, so either one
      // means the event's results were published before.
      const isFirstPublication = !this.hasEverHadResults(event.id);
      const uploadId = newId();
      eventResults.insertUpload.run(
        uploadId, now, memberId, now, memberId, event.id, memberId, now, input.filename.slice(0, 200) || null, null,
      );
      let sortOrder = (eventWrites.nextDivisionSortOrder.get(event.id) as { next: number }).next;
      const placed = new Set<string>();
      const newDivisions: string[] = [];
      for (const group of preview.groups) {
        let divisionId = group.divisionId;
        if (!divisionId) {
          divisionId = newId();
          eventWrites.insertDivision.run(
            divisionId, now, memberId, now, memberId, event.id, group.name, group.category,
            null, null, group.teamType, null, null, 0, sortOrder,
          );
          sortOrder += 1;
          newDivisions.push(group.name);
        }
        for (const p of group.placements) {
          const entryId = newId();
          eventResults.insertEntry.run(entryId, now, memberId, now, memberId, event.id, divisionId, uploadId, p.place, p.score);
          p.competitors.forEach((c, i) => {
            eventResults.insertParticipant.run(
              newId(), now, memberId, now, memberId, entryId, i + 1,
              c.match?.memberId ?? null, c.match?.displayName ?? c.name, c.match?.historicalPersonId ?? null,
            );
            if (c.match) placed.add(c.match.registrationId);
          });
        }
      }
      const exceptionsDeleted = this.deleteAnsweredExceptionsInTx(
        event.id, preview.groups.flatMap((g) => (g.divisionId ? [g.divisionId] : [])), memberId, now,
      );
      this.clearNotHeldInTx(event.id, memberId, 'member', now);
      const completed = eventWrites.completeOnResults.run(now, memberId, event.id).changes === 1;
      for (const registrationId of placed) {
        const row = byRegistration.get(registrationId);
        if (row && this.markAttendedInTx(event, row, memberId, 'member', 'event.attendance_marked', null, now)) {
          attendedCount += 1;
        }
      }
      appendAuditEntry({
        actionType: 'event.results_uploaded',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'event',
        entityId: event.id,
        metadata: {
          upload_id: uploadId,
          rows: preview.rowCount,
          new_divisions: newDivisions,
          attended: attendedCount,
          // A count only: the audit trail never carries a name.
          accepted_without_registration: preview.acceptedCount,
          ...(exceptionsDeleted.length > 0 ? { exceptions_deleted: exceptionsDeleted } : {}),
          before_status: event.status,
          after_status: completed ? 'completed' : event.status,
          file_sha256: fileHash,
        },
      });
      // Only the first publication is news. A later upload adds no item, even
      // when an administrator has deleted the first one's.
      if (isFirstPublication) {
        newsService.emitAutomaticItem({
          newsType: 'event_results',
          entityType: 'event',
          entityId: event.id,
          ...eventItemText('results', event),
          publishedAt: now,
          actorId: memberId,
          nowIso: now,
        });
      }
    });
    return { branch: 'committed', rowCount: preview.rowCount, attendedCount };
  }

  private hasEverHadResults(eventId: string): boolean {
    const { results } = eventWrites.deletionBlockers.get(
      eventId, eventId, eventId, eventId, eventId, eventId,
    ) as { results: number };
    return results > 0;
  }

  /** The attendance screen: confirmed registrants still to mark, and those already marked. */
  getAttendancePage(
    eventKey: string, viewerMemberId: string, opts: { notice?: OutcomeNoticeView | null } = {},
  ): PageViewModel<AttendanceContent> {
    const event = this.requireOrganizedEvent(eventKey, viewerMemberId);
    const base = eventBasePath(event);
    const rows = eventRegistrations.listConfirmedForAttendance.all(event.id) as AttendanceCandidateRow[];
    const unmarked = rows.filter((r) => r.attended_at === null);
    const marked = rows.filter((r) => r.attended_at !== null);
    const canMark = event.status !== 'canceled';
    return {
      seo: { title: `Attendance: ${event.title}`, noindex: true },
      page: {
        sectionKey: 'events',
        pageKey: 'event_attendance',
        title: 'Confirm Attendance',
        ...(canMark ? { intro: `Tick everyone registered for ${event.title} who took part. Members in the results are marked already. Attendance at an IFPA-registered event gives a Tier 0 member Active Player status.` } : {}),
      },
      navigation: { contextLinks: [{ label: 'Back to Participants', href: `${base}/participants` }] },
      content: {
        notice: opts.notice ?? null,
        eventTitle: event.title,
        canMark,
        canceledText: canMark || opts.notice?.text === ATTENDANCE_CANCELED ? null : ATTENDANCE_CANCELED,
        markAction: `${base}/attendance`,
        unmarked: unmarked.map((r) => ({
          registrationId: r.id,
          name: r.display_name,
          field: 'registration',
          tierLabel: tierBadgeShort(r.tier_status) ?? TIER_NAMES.tier0,
        })),
        marked: marked.map((r) => ({ name: r.display_name, markedOn: (r.attended_at ?? '').slice(0, 10) })),
        hasUnmarked: unmarked.length > 0,
        hasMarked: marked.length > 0,
        participantsHref: `${base}/participants`,
      },
    };
  }

  /** Mark confirmed registrations attended, from the attendance screen or the participant list. */
  markAttended(memberId: string, eventKey: string, registrationIds: string[]): MarkAttendedResult {
    const event = this.requireOrganizedEvent(eventKey, memberId);
    const closed = attendanceClosedText(event);
    if (closed) throw new ValidationError(closed);
    const wanted = new Set(registrationIds.filter((id) => id !== ''));
    if (wanted.size === 0) throw new ValidationError('Tick at least one participant.');
    const rows = (eventRegistrations.listConfirmedForAttendance.all(event.id) as AttendanceCandidateRow[])
      .filter((r) => wanted.has(r.id));
    if (rows.length === 0) throw new NotFoundError('Registration not found.');
    const now = new Date().toISOString();
    let marked = 0;
    transaction(() => {
      for (const row of rows) {
        if (this.markAttendedInTx(event, row, memberId, 'member', 'event.attendance_marked', null, now)) marked += 1;
      }
    });
    if (marked > 0) return { branch: 'marked', marked };
    const allMine = rows.every((r) => r.attended_marked_by_member_id === memberId);
    return { branch: allMine ? 'own_repeat' : 'already_held', marked: 0 };
  }

  /**
   * An administrator marks a registration attended, granting what an
   * organizer's mark would, or takes a mark back. Taking it back leaves any
   * Active Player grant it caused: the grant is a ledger row, corrected on the
   * member record.
   */
  correctAttendance(
    adminMemberId: string, eventId: string, registrationId: string, attended: boolean,
    rawReason: string, opts: { preview: boolean },
  ): EventCorrection {
    const event = this.requireEventById(eventId);
    const row = (eventRegistrations.listConfirmedForAttendance.all(event.id) as AttendanceCandidateRow[])
      .find((r) => r.id === registrationId);
    if (!row) throw new NotFoundError('Registration not found.');
    const reason = reasonIfGiven(rawReason);
    const was = row.attended_at !== null;
    if (was === attended) return { outcome: 'unchanged', changes: [] };
    const closed = attended ? attendanceClosedText(event) : null;
    if (closed) throw new ValidationError(closed);
    const label = (v: boolean) => (v ? 'Attended' : 'Not attended');
    const changes = [{ label: `attendance of ${row.display_name}`, before: label(was), after: label(attended) }];
    if (opts.preview) return { outcome: 'preview', changes };
    const now = new Date().toISOString();
    transaction(() => {
      let auditId: string | null;
      if (attended) {
        auditId = this.markAttendedInTx(event, row, adminMemberId, 'admin', 'event.attendance_corrected', reason, now);
      } else {
        auditId = null;
        if (eventRegistrations.unmarkAttended.run(now, adminMemberId, row.id, event.id).changes === 1) {
          auditId = appendAuditEntry({
            actionType: 'event.attendance_corrected',
            actorType: 'admin',
            actorMemberId: adminMemberId,
            entityType: 'event',
            entityId: event.id,
            reasonText: reason,
            metadata: {
              registration_id: row.id,
              member_id: row.member_id,
              changes: { attended: { before: row.attended_at, after: null } },
            },
          });
        }
      }
      if (auditId) this.notifyOrganizersOfCorrectionInTx(event, `the attendance of ${row.display_name}`, reason, auditId);
    });
    return { outcome: 'corrected', changes };
  }

  /** Which of these members hold a confirmed registration of the event not marked attended yet. */
  listUnmarkedRegistrants(eventId: string, memberIds: readonly string[]): Array<{ memberId: string; displayName: string }> {
    return this.unmarkedRegistrations(this.requireEventById(eventId), memberIds)
      .map((r) => ({ memberId: r.member_id, displayName: r.display_name }));
  }

  /**
   * Marks attended the members an administrator credited with a result that was
   * left out, inside the caller's transaction: each one with a confirmed
   * registration not marked yet, granting what any mark grants and telling the
   * event's organizers, as an attendance correction does.
   */
  markResultCompetitorsAttendedInTx(
    adminMemberId: string, eventId: string, memberIds: readonly string[], evidence: string, now: string,
  ): void {
    const event = this.requireEventById(eventId);
    for (const row of this.unmarkedRegistrations(event, memberIds)) {
      const auditId = this.markAttendedInTx(event, row, adminMemberId, 'admin', 'event.attendance_corrected', evidence, now);
      if (auditId) this.notifyOrganizersOfCorrectionInTx(event, `the attendance of ${row.display_name}`, evidence, auditId);
    }
  }

  private unmarkedRegistrations(event: EventRow, memberIds: readonly string[]): AttendanceCandidateRow[] {
    if (memberIds.length === 0 || !ATTENDANCE_STATUSES.includes(event.status) || !lastDayHasCome(event)) return [];
    return (eventRegistrations.listConfirmedForAttendance.all(event.id) as AttendanceCandidateRow[])
      .filter((r) => r.attended_at === null && memberIds.includes(r.member_id));
  }

  // Why results cannot be uploaded now, or null while they can.
  private resultsClosedText(event: EventRow): string | null {
    if (event.status === 'canceled') return 'Results cannot be uploaded, because this event was canceled.';
    if (!ATTENDANCE_STATUSES.includes(event.status)) return 'Results can be uploaded only for an event that has opened.';
    if (!lastDayHasCome(event)) return `Results can be uploaded from the event's last day, ${event.end_date}.`;
    return null;
  }

  private readResults(event: EventRow, input: ResultsUploadInput): ResultsPreview {
    const withResults = divisionIdsWithResults(event.id);
    const excused = new Set(divisionsWithoutResults(event.id).filter((d) => d.exception === 'granted').map((d) => d.id));
    const divisions = (eventWrites.listDivisions.all(event.id) as DivisionRow[]).map((d) => ({
      id: d.id, name: d.name, teamType: d.team_type, hasResults: withResults.has(d.id), isExcused: excused.has(d.id),
    }));
    // What each registration entered, which tells apart two members of one name.
    const entered = new Map<string, Set<string>>();
    for (const e of eventRegistrations.listParticipantEntriesForEvent.all(event.id) as Array<{ registration_id: string; discipline_id: string }>) {
      entered.set(e.registration_id, (entered.get(e.registration_id) ?? new Set()).add(e.discipline_id));
    }
    const partners = new Map<string, Map<string, string | null>>();
    for (const e of eventRegistrations.listDoublesPairingForEvent.all(event.id) as PairingRow[]) {
      const named = partners.get(e.registration_id) ?? new Map<string, string | null>();
      partners.set(e.registration_id, named.set(e.discipline_id, e.partner_member_id));
    }
    const candidates = (eventRegistrations.listConfirmedForAttendance.all(event.id) as AttendanceCandidateRow[]).map((c) => ({
      registrationId: c.id, memberId: c.member_id, displayName: c.display_name, historicalPersonId: c.historical_person_id,
      partnerByDivision: partners.get(c.id), enteredDivisionIds: entered.get(c.id),
    }));
    return readResultsFile(input.text, divisions, candidates, {
      ties: new Set(input.ties),
      newDivisions: new Set(input.contested),
      accepted: new Set(input.accepted),
    });
  }

  // One attendance mark inside the caller's transaction: the registration is
  // marked, a standing "Event Not Held" is taken back, a Tier 0 member's standing granted or extended, the act audited
  // with the standing before and after, and a member whose standing changed
  // is told. Returns the audit row's id, or null when the registration was
  // already marked.
  private markAttendedInTx(
    event: EventRow, row: AttendanceCandidateRow, actorId: string, actorType: 'member' | 'admin',
    actionType: 'event.attendance_marked' | 'event.attendance_corrected', reason: string | null, now: string,
  ): string | null {
    if (eventRegistrations.markAttended.run(now, actorId, now, actorId, row.id, event.id).changes !== 1) return null;
    this.clearNotHeldInTx(event.id, actorId, actorType, now);
    const grant = applyAttendanceInTx({ type: actorType, id: actorId }, row.member_id, row.id, event.end_date);
    const changed = grant.status === 'granted' || grant.status === 'extended';
    // A longer standing left alone is the expiry both before and after.
    const kept = grant.status === 'noop' && grant.reason === 'no_shorten' ? grant.expiresAt : null;
    const auditId = appendAuditEntry({
      actionType,
      actorType,
      actorMemberId: actorId,
      entityType: 'event',
      entityId: event.id,
      reasonText: reason,
      metadata: {
        registration_id: row.id,
        member_id: row.member_id,
        reason_code: 'official_event_attendance',
        active_player: grant.status === 'noop' ? grant.reason : grant.status,
        old_expires_at: changed ? grant.oldExpiresAt : kept,
        new_expires_at: changed ? grant.expiresAt : kept,
        ...(actionType === 'event.attendance_corrected'
          ? { changes: { attended: { before: null, after: now } } }
          : {}),
      },
    });
    if (changed) {
      emailService.sendActNotice({
        template: 'event_attendance_active_player',
        params: { eventTitle: event.title, expiryDate: grant.expiresAt.slice(0, 10) },
        memberId: row.member_id,
        actId: auditId,
      });
    }
    return auditId;
  }

  // ── Administrator corrections ──────────────────────────────────────────────
  //
  // The backstop for what an organizer's own surfaces do not reach: any field
  // on any event, the sanction state, and divisions whose entries are
  // confirmed. Each takes an optional reason, required when it revokes the
  // sanction, clears the description or removes a division that has entries.
  // Each previews before it writes, writes nothing when nothing changes,
  // records every changed value before and after, and emails the event's
  // current organizers.

  /**
   * Correct an event's details, host club, fees and, once it has opened, its
   * sanction state: granting sanction to a free event or revoking an approved one.
   */
  correctEventDetails(
    adminMemberId: string, eventId: string, values: EventFormValues, sanctionState: string,
    rawReason: string, opts: { preview: boolean },
  ): EventCorrection {
    const event = this.requireEventById(eventId);
    const sanctionEditable = SANCTION_CORRECTABLE_STATUSES.includes(event.status);
    const nextSanction = sanctionEditable && (sanctionState === 'approved' || sanctionState === 'none')
      ? sanctionState
      : event.sanction_status;
    const isSanctioned = sanctionEditable ? nextSanction === 'approved' : !isFreeEvent(event);
    const fieldErrors: Record<string, string> = {};
    const details = readEventDetails(values, isSanctioned, fieldErrors, event);
    checkLastDayAgainstResults(event, details, fieldErrors);
    const host = eventWrites.findHost.get(event.id) as EventHostRow;
    const hostClubId = values.hostClubId.trim() || null;
    const hostClub = (eventWrites.listHostClubs.all(host.host_club_id) as HostClubRow[]).find((c) => c.id === hostClubId);
    if (hostClubId && !hostClub) fieldErrors.host_club = 'Choose a host club from the list.';
    if (Object.keys(fieldErrors).length > 0) throw new ValidationError('Please fix the errors below.', { fieldErrors });
    const paymentEnabled = sanctionEditable
      ? (nextSanction === 'approved' && (details.competitorFeeCents !== null || details.attendeeFeeCents !== null) ? 1 : 0)
      : event.payment_enabled;

    const changes = new CorrectionChanges(event.currency);
    changes.note('title', event.title, details.title);
    changes.note('description', event.description, details.description);
    changes.note('start_date', event.start_date, details.startDate);
    changes.note('end_date', event.end_date, details.endDate);
    changes.note('start_time', event.start_time, details.startTime);
    changes.note('end_time', event.end_time, details.endTime);
    changes.note('time_zone', event.time_zone, details.timeZone);
    changes.note('city', event.city, details.city);
    changes.note('region', event.region, details.region);
    changes.note('country', event.country, details.country);
    changes.note('registration_deadline', event.registration_deadline, details.registrationDeadline);
    changes.note('is_tshirt_size_collected', event.is_tshirt_size_collected, details.tshirtSizeCollected ? 1 : 0);
    changes.note('is_attendee_registration_open', event.is_attendee_registration_open, details.attendeeRegistrationOpen ? 1 : 0);
    changes.note('competitor_fee_cents', event.competitor_fee_cents, details.competitorFeeCents);
    changes.note('attendee_fee_cents', event.attendee_fee_cents, details.attendeeFeeCents);
    changes.note('host_club_id', host.host_club_id, hostClubId, { before: host.host_club_name, after: hostClub?.name ?? null });
    changes.note('sanction_status', event.sanction_status, nextSanction);
    changes.note('payment_enabled', event.payment_enabled, paymentEnabled);
    const after = { sanctionStatus: nextSanction, description: details.description };
    const refuseOwnSanction = (before: { sanction_status: string }): void => {
      if (before.sanction_status !== nextSanction && eventOrganizers.isCurrentOrganizer.get(event.id, adminMemberId)) {
        throw new ValidationError(SANCTION_SELF_CORRECT);
      }
    };
    // Revoking makes the event free, so what members paid is settled first.
    const refuseWhilePaid = (before: { sanction_status: string }): void => {
      if (before.sanction_status === 'approved' && nextSanction !== 'approved'
        && eventRegistrations.isAnyFeePaidOrPending.get(event.id, event.id)) {
        throw new ValidationError(SANCTION_HAS_PAYMENTS);
      }
    };
    refuseOwnSanction(event);
    refuseWhilePaid(event);
    detailsCorrectionReason(rawReason, event, after);
    if (opts.preview || changes.isEmpty()) return changes.result(opts.preview);

    const now = new Date().toISOString();
    transaction(() => {
      // Asked again of the event as the write finds it.
      const found = this.requireEventById(event.id);
      refuseOwnSanction(found);
      refuseWhilePaid(found);
      const reason = detailsCorrectionReason(rawReason, found, after);
      eventWrites.correctEvent.run(
        details.title, details.description, details.startDate, details.endDate,
        details.startTime, details.endTime, details.timeZone,
        details.city, details.region, details.country, details.registrationDeadline,
        details.tshirtSizeCollected ? 1 : 0, details.attendeeRegistrationOpen ? 1 : 0,
        details.competitorFeeCents, details.attendeeFeeCents,
        nextSanction, paymentEnabled,
        now, adminMemberId, event.id,
      );
      if (hostClubId !== host.host_club_id) eventWrites.setHostClub.run(hostClubId, now, adminMemberId, event.id);
      const auditId = appendAuditEntry({
        actionType: 'event.corrected',
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: {
          changes: {
            ...changes.forAudit(),
            // Naming a club replaces the old club record the event named.
            ...(hostClubId !== null && host.host_legacy_club_candidate_id !== null
              ? { host_legacy_club_candidate_id: { before: host.host_legacy_club_candidate_id, after: null } }
              : {}),
          },
        },
      });
      this.rewordNewsInTx(event, details, adminMemberId, now);
      this.notifyOrganizersOfCorrectionInTx(event, `its ${changes.phrase()}`, reason, auditId);
    });
    return changes.result(false);
  }

  /** Clear an event's description, which only an administrator can do on an organizer's behalf. */
  clearDescription(adminMemberId: string, eventId: string, rawReason: string, opts: { preview: boolean }): EventCorrection {
    const event = this.requireEventById(eventId);
    const reason = requireReason(rawReason);
    const changes = new CorrectionChanges(event.currency);
    changes.note('description', event.description, '');
    if (opts.preview || changes.isEmpty()) return changes.result(opts.preview);
    const now = new Date().toISOString();
    transaction(() => {
      eventWrites.correctEvent.run(
        event.title, '', event.start_date, event.end_date,
        event.start_time, event.end_time, event.time_zone,
        event.city, event.region, event.country, event.registration_deadline,
        event.is_tshirt_size_collected, event.is_attendee_registration_open,
        event.competitor_fee_cents, event.attendee_fee_cents,
        event.sanction_status, event.payment_enabled,
        now, adminMemberId, event.id,
      );
      const auditId = appendAuditEntry({
        actionType: 'event.description_cleared',
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: { changes: changes.forAudit() },
      });
      this.notifyOrganizersOfCorrectionInTx(event, 'the event description, which has been cleared', reason, auditId);
    });
    return changes.result(false);
  }

  /**
   * Correct a division's parts, including one whose entries are confirmed. It
   * is renamed only when a part of its name changes, and one that stops being
   * doubles takes the partner off every entry.
   */
  correctDivision(
    adminMemberId: string, eventId: string, input: DivisionInput & { divisionId: string },
    rawReason: string, opts: { preview: boolean },
  ): EventCorrection {
    const event = this.requireEventById(eventId);
    const reason = reasonIfGiven(rawReason);
    const divisions = eventWrites.listDivisions.all(event.id) as DivisionRow[];
    const existing = divisions.find((d) => d.id === input.divisionId);
    if (!existing) throw new ValidationError('That competition is no longer on this event.');
    const resolved = storedDivisionGame(existing);
    const parts = validateDivisionParts(resolved, input, existing);
    const nameChanges = parts.divisionClass !== existing.division_class
      || parts.gender !== existing.gender_eligibility || parts.teamType !== existing.team_type;
    const name = nameChanges && hasGame(existing) && parts.divisionClass !== null
      ? divisionName(parts.divisionClass, parts.gender ?? '', parts.teamType, resolved.gameName)
      : existing.name;
    const clash = name === existing.name
      ? undefined
      : divisions.find((d) => d.name.toLowerCase() === name.toLowerCase() && d.id !== existing.id);
    if (clash) throw new ValidationError(`This event already has a competition named ${clash.name}.`);

    const changes = new CorrectionChanges(event.currency);
    changes.note('division_name', existing.name, name);
    changes.note('team_type', existing.team_type, parts.teamType);
    changes.note('gender_eligibility', existing.gender_eligibility, parts.gender);
    changes.note('division_class', existing.division_class, parts.divisionClass);
    changes.note('offers_prize_money', existing.offers_prize_money, parts.offersPrizeMoney ? 1 : 0);
    // Only a doubles entry names a partner. Read again inside the write's
    // transaction, so a partner named meanwhile is recorded too.
    const readPartners = () => {
      const named = existing.team_type === 'doubles' && parts.teamType !== 'doubles'
        ? (eventRegistrations.listSelectionsForDivision.all(existing.id) as Array<{
          registration_id: string; member_id: string; partner_member_id: string | null;
        }>).filter((e) => e.partner_member_id !== null)
        : [];
      changes.note('division_partners', named.length, 0);
      return named;
    };
    readPartners();
    if (opts.preview || changes.isEmpty()) return changes.result(opts.preview);
    const now = new Date().toISOString();
    transaction(() => {
      const cleared = readPartners();
      if (cleared.length > 0) eventRegistrations.clearDivisionPartners.run(now, adminMemberId, existing.id);
      eventWrites.updateDivision.run(
        name, parts.teamType, parts.gender, parts.divisionClass, parts.offersPrizeMoney ? 1 : 0,
        now, adminMemberId, existing.id, event.id,
      );
      const auditId = appendAuditEntry({
        actionType: 'event.division_corrected',
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: {
          division_id: existing.id,
          changes: changes.forAudit(),
          ...(cleared.length > 0
            ? {
              partners_cleared: cleared.map((e) => ({
                registration_id: e.registration_id, member_id: e.member_id, partner_member_id: e.partner_member_id,
              })),
            }
            : {}),
        },
      });
      this.notifyOrganizersOfCorrectionInTx(event, `the competition ${existing.name}`, reason, auditId);
    });
    return changes.result(false);
  }

  /**
   * Remove a division, including one whose entries are confirmed. Its entries
   * go with it; the preview counts them and the audit row names each one. With
   * entries that still stand the reason is required, because each member entered
   * is emailed it.
   */
  removeDivisionAsAdmin(
    adminMemberId: string, eventId: string, divisionId: string, rawReason: string, opts: { preview: boolean },
  ): EventCorrection {
    const event = this.requireEventById(eventId);
    const division = (eventWrites.listDivisions.all(event.id) as DivisionRow[]).find((d) => d.id === divisionId);
    const changes = new CorrectionChanges(event.currency);
    if (!division) return changes.result(opts.preview);
    // Published results are corrected or removed one by one, each on its own
    // evidence, never swept away with the division they are filed under.
    const { n: resultCount } = eventWrites.countDivisionResults.get(division.id) as { n: number };
    if (resultCount > 0) {
      throw new ValidationError(resultCount === 1
        ? 'This competition has 1 result. Correct or remove it first.'
        : `This competition has ${resultCount} results. Correct or remove them first.`);
    }
    changes.note('division', division.name, null);
    // The entries and the reason they call for, read together: the write reads
    // them inside its transaction, so an entry made meanwhile still needs one.
    const readEntries = () => {
      const entries = eventRegistrations.listSelectionsForDivision.all(division.id) as RemovedEntryRow[];
      changes.note('division_entries', entries.length, 0);
      return { entries, reason: divisionRemovalReason(rawReason, entries) };
    };
    if (opts.preview) {
      readEntries();
      return changes.result(true);
    }
    transaction(() => {
      const { entries, reason } = readEntries();
      const exceptionId = this.closeResultsExceptionItemInTx(division.id, event.id, adminMemberId, new Date().toISOString());
      eventRegistrations.deleteSelectionsForDivision.run(division.id);
      eventWrites.deleteDivision.run(division.id, event.id);
      const auditId = appendAuditEntry({
        actionType: 'event.division_corrected',
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'event',
        entityId: event.id,
        reasonText: reason,
        metadata: {
          division_id: division.id,
          removed: true,
          results_exception_id: exceptionId,
          changes: { ...changes.forAudit(), ...auditChangesBetween(division, null, DIVISION_COLUMNS).forAudit() },
          entries: entries.map(removedEntryForAudit),
        },
      });
      this.notifyOrganizersOfCorrectionInTx(event, `the competition ${division.name}, which has been removed`, reason, auditId);
      // Each member whose registration entered it is told, as an
      // administrator's change to an entry tells them, with what remains.
      const told = new Set<string>();
      for (const e of entries) {
        if (e.status === 'canceled' || told.has(e.member_id)) continue;
        told.add(e.member_id);
        const member = eventRegistrations.findMemberById.get(e.member_id) as MemberRow | undefined;
        const reg = eventRegistrations.findForMember.get(event.id, e.member_id) as OwnRegistrationRow | undefined;
        if (!member || !reg) continue;
        const remaining = eventRegistrations.listSelectionsForRegistration.all(reg.id) as SelectionRow[];
        emailService.sendActNotice({
          template: 'event_registration_corrected',
          params: {
            memberName: member.display_name,
            eventTitle: event.title,
            eventDates: eventDatesPhrase(event.start_date, event.end_date),
            whatChanged: `${division.name} removed from the event.`,
            registrationSummary: registrationSummary(event, reg.registration_type, remaining.map(toEntryView), reg.tshirt_size),
            byAdministrator: true,
            reason,
          },
          memberId: e.member_id,
          actId: auditId,
        });
      }
    });
    return changes.result(false);
  }

  /** The parts form for an administrator's correction of one division, or a refused one as submitted. */
  getDivisionCorrectionStep(eventId: string, divisionId: string, submitted: DivisionInput | null = null): {
    eventTitle: string; divisionName: string; namedFromParts: boolean; isDoubles: boolean; step: DivisionPartsStep;
  } {
    const event = this.requireEventById(eventId);
    const division = (eventWrites.listDivisions.all(event.id) as DivisionRow[]).find((d) => d.id === divisionId);
    if (!division) throw new NotFoundError('Competition not found.');
    const games = eventWrites.listGames.all() as GameRow[];
    const adminBase = `/admin/events/${encodeURIComponent(event.id)}`;
    const step = divisionPartsStep(adminBase, games, {
      gameId: division.game_id, customName: storedDivisionGame(division).gameName, customDiscipline: division.discipline_category,
    }, division, true, submitted);
    if (!step) throw new NotFoundError('Competition not found.');
    return {
      eventTitle: event.title,
      divisionName: division.name,
      namedFromParts: hasGame(division),
      isDoubles: division.team_type === 'doubles',
      step: {
        ...step,
        action: `${adminBase}/divisions/${encodeURIComponent(division.id)}`,
        cancelHref: adminBase,
        submitLabel: 'Review the Competition Correction',
      },
    };
  }

  private notifyOrganizersOfCorrectionInTx(event: EventRow, whatChanged: string, note: string | null, auditId: string): void {
    const organizers = eventOrganizers.listForEvent.all(event.id) as Array<{ member_id: string; display_name: string }>;
    for (const o of organizers) {
      emailService.sendActNotice({
        template: 'event_record_corrected',
        params: { organizerName: o.display_name, eventTitle: event.title, whatChanged, note },
        memberId: o.member_id,
        actId: auditId,
      });
    }
  }

  // An event by its id, whatever its status, for an administrator's door.
  private requireEventById(eventId: string): EventRow {
    const event = eventWrites.findById.get(eventId) as EventRow | undefined;
    if (!event) throw new NotFoundError('Event not found.');
    return event;
  }

  /** The confirm step every removal on an organizer surface passes through. */
  getConfirmPage(opts: {
    title: string; caution: string; action: string; buttonLabel: string; cancelHref: string;
    hiddenMemberId?: string;
    reasonField?: { label: string; value: string; error: string | null };
  }): PageViewModel<EventConfirmContent> {
    return {
      seo: { title: opts.title, noindex: true },
      page: { sectionKey: 'events', pageKey: 'event_confirm', title: opts.title },
      content: {
        caution: opts.caution,
        action: opts.action,
        buttonLabel: opts.buttonLabel,
        cancelHref: opts.cancelHref,
        hiddenMemberId: opts.hiddenMemberId ?? null,
        reasonField: opts.reasonField ?? null,
      },
    };
  }

  private findEventByKey(eventKey: string): EventRow | null {
    if (!PUBLIC_EVENT_KEY_PATTERN.test(eventKey)) return null;
    return (eventWrites.findByStandardTag.get(`#${eventKey}`) as EventRow | undefined) ?? null;
  }

  // An event whose page the public sees, or not-found: a draft or canceled event
  // takes no registrations and says nothing about itself.
  private requirePublicEvent(eventKey: string): EventRow {
    const event = this.findEventByKey(eventKey);
    if (!event || !['reg_open', 'closed', 'completed'].includes(event.status)) {
      throw new NotFoundError('Event not found.');
    }
    return event;
  }

  // An event the viewer organizes, or not-found: a member who is not one of its
  // organizers learns nothing about a draft by asking for its page.
  private requireOrganizedEvent(eventKey: string, memberId: string): EventRow {
    const event = this.findEventByKey(eventKey);
    if (!event || !eventOrganizers.isCurrentOrganizer.get(event.id, memberId)) {
      throw new NotFoundError('Event not found.');
    }
    return event;
  }

  private slugFor(organizers: Array<{ member_id: string; slug: string }>, memberId: string): string {
    return organizers.find((o) => o.member_id === memberId)?.slug ?? '';
  }
}

export const eventService = new EventService();

/**
 * The organizers' dashboard item for an event that has ended with something
 * still owed: its results, and for a sanctioned event its after-event summary.
 * Every current organizer sees it, pending until the twenty days after the
 * event's last day run out and needing attention now after that. It clears
 * when what it asks for is done.
 */
export const eventActionSource: MemberActionSource = {
  sourceKey: 'event',

  itemsFor(ctx: MemberActionContext): MemberActionItem[] {
    // A day wide of UTC, since it is already tomorrow at some events; each is
    // then judged by the date where it is.
    const dayAfterLatestEnd = addDaysIso(todayAt({ time_zone: null }), 1);
    const rows = eventResults.listEndedForOrganizer.all(ctx.memberId, dayAfterLatestEnd) as Array<{
      id: string; title: string; end_date: string; time_zone: string | null;
      sanction_status: string; status: string; tag_normalized: string;
      has_results: number; missing_divisions: number; excused_divisions: number; not_held: number; summary_sent: number;
    }>;
    const items: MemberActionItem[] = [];
    for (const row of rows) {
      const results = {
        hasResults: row.has_results === 1,
        missingDivisionCount: row.missing_divisions,
        excusedDivisionCount: row.excused_divisions,
        notHeld: row.not_held === 1,
      };
      const o = eventObligations(row, results, row.summary_sent === 1, todayAt(row));
      if (!o.resultsOwed && !o.summaryOwed) continue;
      const base = eventBasePath(row);
      const by = formatDateDisplay(o.deadline, { style: 'long' });
      // The announcement form takes Tier 2 or 3. An organizer below that is told
      // who has to send the summary, and led to the event to find or add one.
      const canAnnounce = isTier2Plus(ctx.memberId);
      const toldOnly = o.summaryOwed && !o.resultsOwed && !canAnnounce;
      const options = [
        ...(o.resultsOwed ? [navigateTo('Upload Results', `${base}/results`)] : []),
        ...(o.resultsOwed && canMarkNotHeld(row, results)
          ? [navigateTo(EVENT_NOT_HELD_LABEL, `${base}/not-held`)]
          : []),
        ...(o.summaryOwed && canAnnounce
          ? [navigateTo('Send the Event Summary', `/members/${encodeURIComponent(ctx.slug)}/announce`)]
          : []),
        ...(toldOnly ? [navigateTo('Manage Event', `${base}/manage`)] : []),
      ];
      const input = {
        kind: 'event_results_owed',
        headline: o.resultsOwed && o.summaryOwed
          ? `Upload results and send the event summary for ${row.title}`
          : o.resultsOwed ? `Upload results for ${row.title}` : `Send the event summary for ${row.title}`,
        // Names only what is still owed.
        detail: toldOnly
          ? `IFPA sanctioning asks for the event summary by ${by}. An organizer with Tier 2 or Tier 3 benefits has to send it.`
          : o.isSanctioned
          ? `IFPA sanctioning asks for ${o.resultsOwed && o.summaryOwed ? 'both' : o.resultsOwed ? 'the results' : 'the event summary'} by ${by}.`
          : `The event has ended; its results belong on its page.`,
        // Only sanctioning sets a deadline; an unsanctioned event's results are owed without one.
        deadline: o.isSanctioned ? o.deadline : null,
        options,
      };
      items.push(o.overdue && o.isSanctioned ? urgentAction(input) : pendingAction(input));
    }
    return items;
  },
};
