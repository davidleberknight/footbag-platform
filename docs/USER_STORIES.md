# Footbag Website Modernization Project -- User Stories

**Document Purpose:**

This document is the Source of Truth for Functional Requirements, defining all User Stories and their user-facing implications for the Footbag Website Modernization Project. It covers the human user roles: Visitor, Member (includes Event Organizer and Club Leader), and Administrator, plus special flags for the IFPA Board, Hall of Fame (HoF) and Big Add Posse (BAP). The platform has two other kinds of actor, each with its own home: background jobs, the system actor, in the Background Jobs document; and system administrators, the technical staff who operate the platform, in the private DevOps guide. Together these User Stories define the complete scope, describing what functionality must exist for users, and success criteria (system side effects).

Version notation, used consistently throughout: releases are written `v1`, `v2`, `v3` in prose,
never spelled out. A story, section, or individual success criterion headed `<< V2 SCOPE >>` or
`<< V3 SCOPE >>` is design intent for that release and is not part of v1; the marker is
uppercase because it is a structural label rather than prose. Text with no marker is v1. What
each release contains is §1.3.

## Table of Contents

- [1. Global Behaviors](#1-global-behaviors)
  - [1.1 Hashtags and Slugs](#11-hashtags-and-slugs)
  - [1.2 IFPA Membership Rules Reference and Terminology](#12-ifpa-membership-rules-reference-and-terminology)
  - [1.3 Release Scope](#13-release-scope)
- [2. Visitor Stories](#2-visitor-stories)
  - [2.1 Content Discovery](#21-content-discovery)
    - [V_Browse_Static_Content](#v_browse_static_content)
    - [V_View_IFPA_Governing_Documents](#v_view_ifpa_governing_documents)
    - [V_View_Community_Standards](#v_view_community_standards)
    - [V_Browse_Clubs](#v_browse_clubs)
    - [V_Browse_Upcoming_Events](#v_browse_upcoming_events)
    - [V_Browse_Past_Events](#v_browse_past_events)
    - [V_View_News_Feed](#v_view_news_feed)
    - [V_View_Blog](#v_view_blog)
    - [V_View_Tutorials](#v_view_tutorials)
    - [V_View_Gallery](#v_view_gallery)
    - [V_View_Trick_Reference_Videos](#v_view_trick_reference_videos)
    - [V_Browse_Hashtags](#v_browse_hashtags)
    - [V_Access_Denied](#v_access_denied)
    - [V_Not_Found](#v_not_found)
    - [V_Error_or_Maintenance_Mode](#v_error_or_maintenance_mode)
    - [V_Register_Account](#v_register_account)
  - [2.2 Freestyle Encyclopedia](#22-freestyle-encyclopedia)
    - [V_Browse_Trick_Dictionary](#v_browse_trick_dictionary)
    - [V_View_Trick_Detail](#v_view_trick_detail)
    - [V_Search_Tricks](#v_search_tricks)
    - [V_View_Trick_Records](#v_view_trick_records)
    - [V_View_Freestyle_Reference](#v_view_freestyle_reference)
    - [V_View_Set_Encyclopedia](#v_view_set_encyclopedia)
    - [V_Learn_Freestyle](#v_learn_freestyle)
    - [V_View_Emerging_Vocabulary](#v_view_emerging_vocabulary)
    - [V_View_Freestyle_Media_Hub](#v_view_freestyle_media_hub)
- [3. Member Stories](#3-member-stories)
  - [3.1 Account Lifecycle](#31-account-lifecycle)
    - [M_Login](#m_login)
    - [M_Verify_Email](#m_verify_email)
    - [M_Reset_Password](#m_reset_password)
    - [M_Change_Password](#m_change_password)
    - [M_Logout](#m_logout)
    - [M_Delete_Account](#m_delete_account)
    - [M_Restore_Account](#m_restore_account)
    - [M_Download_Data](#m_download_data)
    - [M_Browse_Legacy_Archive](#m_browse_legacy_archive)
    - [M_Claim_Legacy_Account](#m_claim_legacy_account)
    - [M_Complete_Onboarding_Wizard](#m_complete_onboarding_wizard)
  - [3.2 Profile Management](#32-profile-management)
    - [M_Edit_Profile](#m_edit_profile)
    - [M_Contact_IFPA_Admin](#m_contact_ifpa_admin)
    - [M_Report_Website_Problem](#m_report_website_problem)
    - [M_Search_Members](#m_search_members)
    - [M_View_Dashboard](#m_view_dashboard)
    - [M_View_Profile](#m_view_profile)
  - [3.3 Club Membership](#33-club-membership)
    - [M_Join_Club](#m_join_club)
    - [M_Leave_Club](#m_leave_club)
    - [M_View_Club](#m_view_club)
    - [M_Report_Inactive_Club](#m_report_inactive_club)
  - [3.4 Event Participation](#34-event-participation)
    - [M_Register_For_Event](#m_register_for_event)
    - [M_Withdraw_Registration](#m_withdraw_registration)
    - [M_Upload_Routine_Music](#m_upload_routine_music)
    - [M_Manage_Routine_Music_Library](#m_manage_routine_music_library)
    - [M_View_Event](#m_view_event)
  - [3.5 Payments](#35-payments)
    - [M_Donate](#m_donate)
    - [M_View_Payment_History](#m_view_payment_history)
  - [3.6 Membership Tiers and Flags](#36-membership-tiers-and-flags)
    - [M_Purchase_Tier_1](#m_purchase_tier_1)
    - [M_Purchase_Tier_2](#m_purchase_tier_2)
    - [M_View_Tier_Status](#m_view_tier_status)
    - [M_Active_Player_Expiry](#m_active_player_expiry)
    - [M_Vouch_For_Active_Player](#m_vouch_for_active_player)
  - [3.7 Voting](#37-voting)
    - [M_View_Vote_Options](#m_view_vote_options)
    - [M_Vote](#m_vote)
    - [M_Verify_Vote_And_View_Results](#m_verify_vote_and_view_results)
    - [M_Nominate_HoF_Candidate](#m_nominate_hof_candidate)
    - [M_Submit_HoF_Affidavit](#m_submit_hof_affidavit)
  - [3.8 Media Sharing](#38-media-sharing)
    - [M_Upload_Photo](#m_upload_photo)
    - [M_Submit_Video](#m_submit_video)
    - [M_Request_Video_Hosting](#m_request_video_hosting)
    - [M_Organize_Media_Galleries](#m_organize_media_galleries)
    - [M_Delete_Own_Media](#m_delete_own_media)
    - [M_Flag_Media](#m_flag_media)
  - [3.9 Email](#39-email)
    - [M_Manage_Email_Subscriptions](#m_manage_email_subscriptions)
    - [M_Unsubscribe_One_Click](#m_unsubscribe_one_click)
    - [M_Send_Announce_Email](#m_send_announce_email)
  - [3.10 Group Membership](#310-group-membership)
    - [M_Browse_Groups_Directory](#m_browse_groups_directory)
    - [M_View_My_Groups](#m_view_my_groups)
    - [M_View_Group](#m_view_group)
    - [M_Read_Group_Discussion](#m_read_group_discussion)
    - [M_Join_Group](#m_join_group)
    - [M_Leave_Group](#m_leave_group)
    - [M_Email_Group](#m_email_group)
- [4. Event Organizer Stories](#4-event-organizer-stories)
  - [4.1 Event Lifecycle](#41-event-lifecycle)
    - [Event Status Lifecycle](#event-status-lifecycle)
    - [M_Create_Event](#m_create_event)
    - [EO_Request_Sanction](#eo_request_sanction)
    - [EO_Edit_Event](#eo_edit_event)
    - [EO_Delete_Event](#eo_delete_event)
    - [EO_Cancel_Event](#eo_cancel_event)
    - [EO_Manage_CoOrganizers](#eo_manage_coorganizers)
  - [4.2 Registration Management](#42-registration-management)
    - [EO_View_Participants](#eo_view_participants)
    - [EO_Cancel_Registration](#eo_cancel_registration)
    - [EO_Correct_Registrations](#eo_correct_registrations)
    - [EO_Close_Registration](#eo_close_registration)
    - [EO_Export_Participants](#eo_export_participants)
    - [EO_View_Registration_Summary](#eo_view_registration_summary)
    - [EO_Export_Check_In_Template](#eo_export_check_in_template)
  - [4.3 Communication](#43-communication)
    - [EO_Email_Participants](#eo_email_participants)
  - [4.4 Results Publishing](#44-results-publishing)
    - [EO_Upload_Results](#eo_upload_results)
  - [4.5 Music Operations](#45-music-operations)
    - [EO_Play_Routine_Music](#eo_play_routine_music)
  - [4.6 Tournament Operations](#46-tournament-operations)
    - [EO_Configure_Tournament_Disciplines](#eo_configure_tournament_disciplines)
    - [EO_Manage_Discipline_Entries](#eo_manage_discipline_entries)
    - [EO_Check_In_Competitors](#eo_check_in_competitors)
    - [EO_Seed_Discipline](#eo_seed_discipline)
    - [EO_Generate_Draw](#eo_generate_draw)
    - [EO_Schedule_Matches](#eo_schedule_matches)
    - [EO_Record_Match_Result](#eo_record_match_result)
    - [EO_Correct_Match_Result](#eo_correct_match_result)
    - [EO_Configure_Freestyle_Judging](#eo_configure_freestyle_judging)
    - [EO_Score_Freestyle_Run](#eo_score_freestyle_run)
    - [EO_Print_Tournament_Sheets](#eo_print_tournament_sheets)
    - [V_Follow_Live_Tournament](#v_follow_live_tournament)
    - [EO_Finalize_Discipline_Results](#eo_finalize_discipline_results)
- [5. Club Leader Stories](#5-club-leader-stories)
  - [5.1 Club Lifecycle](#51-club-lifecycle)
    - [M_Create_Club](#m_create_club)
    - [CL_Edit_Club](#cl_edit_club)
    - [CL_Mark_Club_Inactive](#cl_mark_club_inactive)
  - [5.2 Leadership Management](#52-leadership-management)
    - [CL_Manage_CoLeaders](#cl_manage_coleaders)
- [6. Group Owner Stories](#6-group-owner-stories)
  - [6.1 Group Management](#61-group-management)
    - [GO_Edit_Group](#go_edit_group)
    - [GO_Manage_Members](#go_manage_members)
    - [GO_Manage_CoOwners](#go_manage_coowners)
    - [GO_Configure_Email_Settings](#go_configure_email_settings)
    - [GO_Leave_Group](#go_leave_group)
- [7. Administrator Stories](#7-administrator-stories)
  - [7.1 Event and Payments](#71-event-and-payments)
    - [A_Approve_Sanctioned_Event](#a_approve_sanctioned_event)
    - [A_Reconcile_Payments](#a_reconcile_payments)
  - [7.2 Data Management](#72-data-management)
    - [A_Override_Member_Data](#a_override_member_data)
    - [A_Restrict_Member_Account](#a_restrict_member_account)
    - [A_Record_Membership_Discipline](#a_record_membership_discipline)
    - [A_Message_Member](#a_message_member)
    - [A_Grant_HoF_BAP_Board_Status](#a_grant_hof_bap_board_status)
    - [A_View_Member_History](#a_view_member_history)
    - [A_View_Official_Roster_Reports](#a_view_official_roster_reports)
    - [A_Reassign_Club_Leader](#a_reassign_club_leader)
    - [A_Reassign_Event_Organizer](#a_reassign_event_organizer)
    - [A_Fix_Event_Results](#a_fix_event_results)
    - [A_Correct_Event_Data](#a_correct_event_data)
    - [A_Mark_Member_Deceased](#a_mark_member_deceased)
    - [A_Correct_Historical_Person](#a_correct_historical_person)
    - [A_Periodic_Club_Cleanup](#a_periodic_club_cleanup)
  - [7.3 Content Moderation](#73-content-moderation)
    - [A_Moderate_Media](#a_moderate_media)
    - [A_Grant_Video_Hosting](#a_grant_video_hosting)
    - [A_Retire_Tag](#a_retire_tag)
    - [A_Upload_Curated_Media](#a_upload_curated_media)
    - [A_Manage_Curated_Gallery](#a_manage_curated_gallery)
    - [A_Browse_Freestyle_Content](#a_browse_freestyle_content)
    - [A_Review_Emerging_Vocabulary](#a_review_emerging_vocabulary)
    - [A_Edit_Freestyle_Trick](#a_edit_freestyle_trick)
    - [A_Edit_Freestyle_Modifier](#a_edit_freestyle_modifier)
    - [A_Edit_Freestyle_Operator](#a_edit_freestyle_operator)
    - [A_Edit_Freestyle_Family](#a_edit_freestyle_family)
    - [A_Edit_Freestyle_Set](#a_edit_freestyle_set)
    - [A_Edit_Freestyle_Glossary](#a_edit_freestyle_glossary)
    - [A_Register_Freestyle_Source](#a_register_freestyle_source)
    - [A_Edit_Freestyle_Record](#a_edit_freestyle_record)
    - [A_Edit_Consecutive_Kicks_Record](#a_edit_consecutive_kicks_record)
    - [A_Create_News_Item](#a_create_news_item)
    - [A_Moderate_News_Item](#a_moderate_news_item)
    - [A_Archive_Club](#a_archive_club)
  - [7.4 Vote Management](#74-vote-management)
    - [A_Create_Vote](#a_create_vote)
    - [A_Publish_Vote_Results](#a_publish_vote_results)
    - [A_Cancel_Vote](#a_cancel_vote)
  - [7.5 Email](#75-email)
    - [A_Send_Mailing_List_Email](#a_send_mailing_list_email)
    - [A_Manage_Mailing_Lists](#a_manage_mailing_lists)
  - [7.6 System Configuration](#76-system-configuration)
    - [A_View_Stripe_Config_And_Payments](#a_view_stripe_config_and_payments)
    - [A_Configure_System_Parameters](#a_configure_system_parameters)
    - [A_Manage_Email_Templates](#a_manage_email_templates)
    - [A_Manage_Admin_Role](#a_manage_admin_role)
  - [7.7 Configurable Parameters](#77-configurable-parameters)
    - [Membership Pricing / Dues (IFPA-derived)](#membership-pricing--dues-ifpa-derived)
    - [Active Player Windows / Lifecycle (IFPA-derived)](#active-player-windows--lifecycle-ifpa-derived)
    - [Email / Notifications / Outbox](#email--notifications--outbox)
    - [Auth / Security Tokens](#auth--security-tokens)
    - [Retention / Cleanup](#retention--cleanup)
  - [7.8 Monitoring and Audit](#78-monitoring-and-audit)
    - [A_View_Dashboard](#a_view_dashboard)
    - [A_Manage_Work_Queue](#a_manage_work_queue)
    - [A_Resolve_Contact_IFPA_Admin_Request](#a_resolve_contact_ifpa_admin_request)
    - [A_Resolve_Website_Problem_Report](#a_resolve_website_problem_report)
    - [A_View_System_Health](#a_view_system_health)
    - [A_View_Audit_Logs](#a_view_audit_logs)
    - [A_Acknowledge_Alarm](#a_acknowledge_alarm)
  - [7.9 Group Management](#79-group-management)
    - [A_Create_Group](#a_create_group)
    - [A_Edit_Group_Properties](#a_edit_group_properties)
    - [A_Manage_Group_Roster](#a_manage_group_roster)
    - [A_Reassign_Group_Owner](#a_reassign_group_owner)
    - [A_Archive_Group](#a_archive_group)
- [8. Background System Jobs](#8-background-system-jobs)
- [9. System Administrator Stories](#9-system-administrator-stories)

# 1. Global Behaviors

The following are general rules for all User Stories, where applicable.

Authentication, roles, and sessions: All stories for Members, Event Organizers, Club Leaders, and Administrators roles assume the user is logged in, has a valid session cookie, and holds the required role(s), membership tier, Active Player status where applicable, or special flags. Visitor stories always represent unauthenticated users with no session. Background job stories, in the Background Jobs document, represent automated processes, not logged-in users.

Security and sessions: Authentication uses an HttpOnly, Secure, SameSite=Lax session cookie (JWT). Authenticated state-changing requests must be protected against CSRF and must not perform state changes over GET. The specific CSRF mechanism and request validation rules are defined in the Design Decisions document and must be applied consistently.

Input validation and sanitization: All user-entered text (names, bios, captions, comments, descriptions, etc.) is validated and sanitized to prevent abuse and visual spoofing while remaining usable for international content.

External links: a member-supplied external URL that fails validation is refused with a plain message and a retry option, so the member can correct it and try again. A club's website that nobody changed never stops a save: one already shown is left as it is, and a hidden one is checked again and shown if it passes. The messages are "This URL appears to use a disallowed protocol." for a non-web scheme, "URL could not be reached. Please verify the link." when the reachability check is on and the address does not answer, "Facebook links are not accepted here. Use another website or leave this blank." for a Facebook address anywhere except a member's own profile links, a message naming the fault for an address written wrongly (such as "URL needs a full website address, such as https://example.com."), and "This URL is not allowed." for every other refusal. Every external link opens in a new tab, shows its full URL on hover, and carries a small external-link icon except where the URL itself is the link text; the icon marks leaving the site, which is why it is exempt from the no-glyph rule for ordinary links.

Payment Processing Guarantees: The system does not grant paid access unless Stripe confirms success. Local payment state transitions are monotonic and keyed by Stripe object IDs; duplicates and reordering do not cause double-application. This ordering ensures the system never grants paid features without successful payment. Webhook event processing is idempotent: duplicate webhook deliveries with the same event_id are safely ignored and return 200 OK without reprocessing. This prevents double-processing when Stripe automatically retries webhook delivery. Two payment models are used and each has its own state machine keyed to the appropriate Stripe object:

- One-time payments (membership dues, event registrations, one-time donations): State transitions are keyed by Stripe's payment_intent_id. The enforced state machine is: pending to completed on payment_intent.succeeded; pending to canceled on checkout.session.expired; completed to refunded on charge.refunded once the whole charge has been returned (a partial refund is audit-logged and leaves the status as it is). A declined card is not a state transition: while the checkout session is open the buyer may try another card, so payment_intent.payment_failed records the attempt and leaves the record pending. The session, not the attempt, is the unit of failure. Each state transition is recorded in audit logs with timestamp and Stripe event_id; a checkout the platform itself closes has no event to name. The platform offers no refunds: no member or administrator surface issues one and no member-facing text promises one. A refund issued at the provider is recorded (`SYS_Process_One_Time_Payments`); any refund owed is arranged by the IFPA Treasurer outside the platform.

- Recurring donations (Stripe Subscriptions): State transitions are keyed by the Stripe subscription_id and invoice_id. The enforced state machine is: incomplete from the moment checkout opens; active or past_due, as Stripe reports, on customer.subscription.created; canceled on checkout.session.expired when the checkout was never completed; active (new payment record created) on invoice.paid or invoice.payment_succeeded, its settling payment intent recorded from invoice_payment.paid; past_due on invoice.payment_failed (increments a failure counter; Stripe's configured dunning schedule governs retries; a failure that arrives after a later status is still counted and reported without moving the status, and one a later successful charge has overtaken is dropped); canceled on customer.subscription.deleted (triggered after Stripe exhausts all retries, or when canceled by member or admin). Each subscription event that changes something is recorded in audit logs with timestamp and Stripe event_id. All webhook event types are deduplicated via the stripe_events table (keyed on Stripe event_id) regardless of payment model.

- << V2 SCOPE >> Choice of payment method: wherever the platform takes a payment (membership tier purchases, donations, paid event registrations), the member chooses card through Stripe or PayPal before being handed to the payment page, and the amount, currency and description are the same whichever they pick. Choosing PayPal sends the member to PayPal's hosted approval page, so PayPal credentials and funding details never touch IFPA servers, and the money is taken into IFPA's own PayPal business account, event registration fees included, which IFPA passes to organizers outside the platform exactly as for card payments. The local record is written before the redirect, carrying the provider and PayPal's order id, so every later PayPal notification can be matched to it. Approving at PayPal moves no money by itself: the platform captures the approved payment on PayPal's verified approval notification, and returning to the site only shows that the payment is being confirmed. The platform never initiates a PayPal refund; a refund, reversal or dispute raised in PayPal is recorded from its webhook, a dispute also raised as an administrator work item and decided in PayPal. If PayPal is unavailable, the member sees a clear message and can still pay by card.

- << V2 SCOPE >> PayPal payments carry the same guarantees, keyed to PayPal's own objects. One-time payments are keyed by the PayPal order id and capture id: pending to completed on PAYMENT.CAPTURE.COMPLETED; a capture PayPal reports as pending stays pending until it completes or is denied; pending to canceled when the order passes PayPal's order lifetime unapproved or uncaptured; completed to refunded on PAYMENT.CAPTURE.REFUNDED, with a reversal recorded the same way. Recurring donations are keyed by the PayPal subscription id: active on BILLING.SUBSCRIPTION.ACTIVATED; a new payment record on each collected renewal (PAYMENT.SALE.COMPLETED); past_due on BILLING.SUBSCRIPTION.PAYMENT.FAILED; canceled on BILLING.SUBSCRIPTION.CANCELLED, and on BILLING.SUBSCRIPTION.SUSPENDED once PayPal exhausts its retries. Every PayPal webhook event is deduplicated on its PayPal event id, in a store of its own, and recorded in audit logs with timestamp and that id.

Currency: The platform supports multi-currency payments via Stripe. Every price (membership, event fee, donation) is set in US dollars, and at checkout the member may pay in US dollars or in the local currency Stripe offers them. Every payment record holds the price and its currency; a one-time payment made in another currency also holds the amount and currency the member was charged, and the member's confirmation, history and receipt show both. A yearly donation's charges show the US dollar amount and say that it is converted if another currency was chosen. Reconciliation and reporting display currency alongside amounts. No currency conversion is performed by the platform; Stripe handles currency settlement.

<< V2 SCOPE >> A PayPal payment is recorded in its original currency in the same way, and PayPal handles its settlement; a currency IFPA's PayPal account does not hold is not offered for PayPal.

Security tokens: Email verification tokens and password reset tokens are stored in the database as SHA-256 hashes, never as plaintext. Email verification tokens expire after a configurable TTL (default 24 hours, keyed by `email_verify_expiry_hours`) and are marked used via a used_at timestamp after single use. Password reset tokens expire after one hour due to higher sensitivity. Password reset requests are rate-limited to five requests per email per hour, preventing enumeration attacks that reveal valid emails and token farming. The rate limit applies regardless of whether the email exists in the system, with consistent timing to prevent enumeration via timing analysis.

Privacy, visibility, and moderation: Profiles, club rosters, participant lists, and member search results are member-only unless explicitly stated otherwise. Media galleries and hashtag gallery pages are public. A member upload is publicly attributed by the uploader's display name linked to that member's public gallery (the `#by_<slug>` view); the uploader's contact fields (email, phone) and the link to their member profile stay member-only, except the link to a Hall of Fame or Big Add Posse honoree's profile, which anyone can open.

Historical imported people may appear in legacy event results and related read-only historical displays even when they are not current Members. This supports historical accuracy only. It does not imply authenticated-member capabilities, profile ownership, member-search inclusion, current club membership, or any other current-member behavior. See DD §2.4 for the foundational entity-type distinction between `members` and `historical_persons`.

Imported legacy member accounts are stored as rows in the `legacy_members` table, created during the one-time migration from the legacy site. They are not `members` rows: they cannot log in, do not appear in member search results or any current-member surface, and do not affect normal registration or password-reset behavior. A legacy member who wants to connect their historical identity and data to a modern account claims it in the onboarding wizard's claim step, or after onboarding asks an administrator to link it; the claim links their modern `members` row to the `legacy_members` row rather than converting it.

Moderation flows favor transparency and human oversight: when members flag content, flagged items remain visible until an administrator reviews and decides; no content is hidden or de-ranked automatically by secret algorithms.

File upload safety model: the platform does not run an antivirus scanner on member-uploaded files. All accepted file formats are sanitized by construction: the upload is decoded, re-rendered, or re-encoded through a format-specific transformation tool, and only the transformed output is stored; the original upload is discarded. This malware-by-design approach eliminates non-payload bytes (metadata trailers, embedded scripts, polyglot tricks) at the cost of strict format whitelisting and accepted fidelity loss. Each upload story (`M_Upload_Photo`, `M_Submit_Video`, `M_Upload_Routine_Music`) lists its own format whitelist and per-format sanitization pipeline.

The numeric limits (counts, sizes), time windows (expiry/grace periods), reminder offsets, and security thresholds listed under Configurable Parameters, and any other value a story names as Administrator-configurable, are defaults and are Administrator-configurable. Every other numeric value in this document is fixed.

Default values and source of truth: Unless explicitly labeled as Example, the numeric value given for an Administrator-configurable setting is its Default value. Defaults for Administrator-configurable system parameters are defined in this User Stories document and must be seeded into the corresponding database-backed configuration data store during initial database creation. The Design Decisions document may describe parameterization, ranges, and ownership, but does not define normative numeric defaults.

All UI labels and system-generated messages are English-only at launch. User-entered club and event descriptions and other club or event details may be authored in any language. News items and blog posts are meant to be in English, but the platform never checks the language of any text; it refuses only letters that a web address, slug or hashtag cannot hold. An item the platform writes from an event carries the event's own wording.

Name searches: every search by name (members, players, clubs, events, the hashtag suggestions and the administrators' lookups) ignores accents, special letters and apostrophes, so "zurich" and "Zürich" each find both spellings, "lodz" finds "Łódź" and "Mueller" finds "Müller"; a name in any other script is matched as typed, and names spelled as typed are listed first.

Reporting scope: Any dashboards/metrics described here are operational metrics (health, payment volume, job success/failure), not advanced BI or custom analytics.

Times: every timestamp the platform records is stored and displayed in UTC, and every page or email that shows one names the zone on the face of the figure (for example `2026-08-20 15:21:21 UTC`). An event's published dates and times, and the times a club says it kicks, are local to the place; each such time of day names its time zone (for example NZT for New Zealand) and shows its UTC time beside it, with the UTC date where that differs from the local one. The platform holds no per-member time zone and does not convert to a viewer's local clock: an admin reconstructing an incident, or reconciling against a payment provider's dashboard, must be able to read a time without knowing which clock produced it.

Admin work-queue notifications are routed by kind, never broadcast per event to every administrator, so the alert channel stays meaningful for a small volunteer team instead of training administrators to ignore it. Every task type declares one kind. A Team Alert (a security, data-integrity, or administrative-continuity event needing same-day action) sends an immediate email to the admin-alerts mailing list when enqueued. Someone Is Waiting (a person waits on an administrator's decision) and Housekeeping (the platform found something to tidy) are routine: they send no per-event email, administrators read them on the work queue, and a periodic digest emails each administrator a rollup of open routine items. An administrator who claims an item removes it from the other administrators' digests; an item unclaimed past a configured stale threshold escalates once, in a daily email to admin-alerts listing every item that newly went stale, so a batch of items going stale together sends one email, never one per item. A task type may also name a topic (finance, membership, platform, sanctioning, freestyle, moderation) with one accountable owner among the administrators; every administrator still sees and can act on every item, so the team covers for an owner who is away. A topic switched on receives a daily digest of its own open, unclaimed routine items at its queue address, and those items leave every administrator's own digest, so each item is emailed once; switched off, its items stay in the administrators' digests. A topic address receives only the daily digest; a task type that needs same-day action is declared a Team Alert instead, which emails every administrator when it is raised. Every such notification names the task type and links to the item, and carries no sensitive member data such as email addresses, payment amounts, personal information, or content details. Queue items can be viewed after resolution with status, admin who resolved, resolution timestamp, decision label, and reason text.

Member action items follow the mirror-image rule. Anything the platform is waiting on a member for surfaces on that member's dashboard (`M_View_Dashboard`), which is where every login lands, so a member is shown what they owe rather than having to remember where to look for it. Urgency is set by the part of the platform that owns the obligation, since only it knows its deadline: needs-attention-now items lead the dashboard's action block and put a compact banner on every other member page, while pending items sit quietly on the dashboard alone. Neither the block nor the banner carries private content; each item shows a headline, an optional non-private detail line, and its options, and anything private is read on the owner-only surface the item links to. Notification email is unchanged by this: each obligation keeps whatever reminder its own story specifies, and members receive no rollup digest. Every form a member submits that waits on an administrator (the contact form, the media flag, an announcement for approval, a sanction request, a video-hosting request) shows, above its submit button, that IFPA's administrators are volunteers and a reply or action can take several days. The wording is written once and shared by every such form.

## 1.1 Hashtags and Slugs

The website will provide organizational structure through explicit linking for uploaded media to club and event galleries based on standardized hashtags, while trusting members to self-organize through freeform hashtagging. No approval queues. No hidden algorithms. Immediate visibility with automatic discovery. These hashtags must always follow the de-facto social-platform standard (alphanumeric plus underscores allowed, but not special characters nor hyphens, except for the leading #.) Each # starts a new hashtag, and what a person types until they commit it (pressing Enter, typing the next #, or saving the form) is one hashtag, so a space never splits one.

Hashtags: Hashtags are short labels that follow the defined hashtag pattern: (with a leading “#”) that apply consistently across events, clubs, tutorials, news items, and media. Hashtag matching is case-insensitive (for example, Footbag and footbag are the same), and all hashtag-based views behave the same. Common patterns include event hashtags, club hashtags, skill or discipline hashtags, and tutorial. When a member uses a hashtag anywhere, it automatically contributes to the shared hashtag index.

*Standardized hashtags* create unambiguous, collision-free categories for media content. Event hashtags follow the pattern `#event_{year}_{event_slug}` (example: #event_2025_beaver_open). A World Footbag Championships takes the short form `#event_{year}_worlds_{host_country}`, the country folded by the one rule (example: #event_2026_worlds_japan). In a year with more than one Worlds in the same country, the host city replaces the country (#event_1982_worlds_portland); where two share a city too, the sanctioning body follows it (#event_1983_worlds_boulder_wfa). An online Worlds uses `online` for the place (#event_2021_worlds_online). Club hashtags follow the pattern `#club_{country}_{city}_{own_name}`, the country in its short form where it has one (example: #club_usa_portland_flop). The own name is what the club's name says beyond its place and words every club shares, such as footbag, club or association, and is added whether or not another club shares the city; a club named only for its city has none (#club_usa_dallas). A club in a suburb goes under the city it calls itself by. Where the hashtag is taken by a club in another state's city of the same name, the state goes before the city; and a club with no city uses its name. Two clubs are never told apart by a number alone. These patterns enforce globally unique identifiers. The system validates standardized hashtags during event and club creation, scanning existing entities to prevent duplicates. Once created, the standardized hashtag becomes the canonical identifier for that event or club. Members uploading photos or videos can apply this hashtag to content, and the system automatically links that media to the corresponding event or club gallery. This explicit linking solves the discovery problem: organizers create an event (or club) and its standardized hashtag, members apply it to their uploads, and galleries populate automatically. The connection is direct, predictable, and immediate. Once created, a standardized hashtag is reserved permanently and cannot be reused by anything else; a club can move back to one it held itself.

Standardized hashtags are stored and shown in lowercase; matching is case-insensitive for usability (#Event_2025_Portland and #event_2025_portland both match). A member's free-text hashtag is shown as typed. Teaching moments appear on the upload page when the member has no uploaded content, showing recent events, the member's club if applicable, and popular community hashtags to facilitate discovery. When creating an event or club, the UI pre-fills the hashtag field with a suggested value generated from name and location. Users can edit the suggested hashtag before saving. The system validates: format matches pattern, uniqueness via case-insensitive scan, length max 100 characters. Validation happens on save. If hashtag collides, user receives clear error with suggestion to append differentiator.

*Freeform hashtags* complement standardized hashtags by enabling personal organization without restrictions. Members can give content any set of hashtags they choose: #ripwalk, #spike, #tutorial. These hashtags require no validation beyond security checks (no scripts, no excessive length, no special characters). They create no automatic linking. They exist purely for member-driven discovery and organization. Freeform hashtags allow organic vocabulary to emerge. If multiple members independently give similar content the hashtag trick_tutorial say, then that becomes a community convention without centralized enforcement. If someone wants to give photos the hashtags #trick #double_around_the_world for personal reference, they can. The system imposes no taxonomy.

The distinction between standardized and freeform hashtags is semantic, not technical. Both are simply strings stored in the hashtags array of a media file. The difference lies in how they function: standardized hashtags create automatic gallery linking through event/club page scanning, while freeform hashtags enable browsing and member-driven organization. tutorial hashtags specifically will be important to complement the website's initial, curated footbag tutorial pages.

*Uploader hashtags* identify the source of a media item with a hashtag that matches the uploader's identity. Member uploads carry `#by_{member_slug}` automatically. Curator (FH) uploads carry `#curated`. The system auto-applies these hashtags on every upload and rejects them when supplied by anyone in input, so they cannot be forged. This makes per-uploader views (a member's Personal Gallery, the all-FH gallery) plain hashtag-criteria queries that share the same query path as event and club galleries. The slug pattern matches the member URL slug (lowercase letters, digits, underscores), so a member's Personal Gallery is just `criteria_tags = [#by_{member_slug}]`. Member-owned named galleries auto-include `#by_{owner_slug}` in their criteria-hashtag set on both create and edit, so the gallery's hashtag-AND filter scopes to the owner's content by default and that scoping cannot be lifted by editing. The bare `#{member_slug}` is an ordinary freeform hashtag: any member may apply it to mention another member, to mark historical or unsigned persons whose slug does not yet exist in the system, or to organize their own content.

*Player hashtags* credit the person performing in a media item. The form is `#player_{person_slug}` (example: #player_tuan_vu). For a member the slug is the member's own slug, the one their uploader hashtag carries; for a historical person who is not a member it is the name the historical-person record gives, made a slug by the slug rule below. Player hashtags are freely creatable like any freeform hashtag and never create an identity: one that matches a member or a historical-person record shows as a credit naming that person, and one that matches neither is an ordinary hashtag. The upload and edit forms offer a player credit: the uploader can credit themselves, and on edit can find a member or historical person through member search and credit them. A player hashtag is distinct from the uploader hashtag: `#by_{member_slug}` says who uploaded an item and scopes that member's gallery, while `#player_{person_slug}` says who appears in it, so one video can carry both. Media carries no credit field or column: credit is given only through hashtags, and where a curated item comes from is said by its source hashtag (example: #passback_records). The bare `#{member_slug}` remains an ordinary freeform mention.

*Slugs* are the part of a hashtag or an address made from a name. Every one on the site, typed by a person or made by the site, and every one the historical pipeline makes, follows one rule:

- Text is converted by the Unicode CLDR Latin-ASCII transliteration: accented letters become plain ones (Zoë becomes zoe), letters such as ß, Æ and Ł are spelled out (ss, ae, l), apostrophes are dropped (O'Brien becomes obrien), and any other run of characters becomes one underscore, trimmed from both ends.
- A hashtag or slug holding a letter or digit with no a to z form (in Han, Cyrillic or Arabic script, for example) is refused, never shortened. A display name may still be written in any script.
- Every field that takes a hashtag or a profile URL shows the finished value, prefix and year included, once the person presses Enter or leaves the field, or the reason the rule refuses it, before anything is saved. A value a person typed that the rule changes is shown to them before anything permanent is saved, and a hashtag they typed is named in the saved message when the rule changed it. One explanation of the rule sits, closed, under every field that takes a hashtag or a profile URL.
- A hashtag is at most 100 characters including its prefix, and an item or a gallery's hashtag set carries at most 30. A profile URL is 2 to 70 characters, and a club slug at least 2.
- Every standard hashtag is its prefix plus a slug by this rule: `#event_{year}_{event_slug}`, `#club_{country}_{city}_{own_name}`, `#by_{member_slug}`, `#player_{person_slug}`. A member's slug is also their profile URL, a club's slug the address of its page, and a gallery's address is made from its name the same way.

Rules that belong to one kind of slug stay in its story: a profile URL contains the family name and no reserved role word, every slug is unique, and an event key never changes once made.

Hashtag Discovery and Browsing: A hashtag links to its hashtag gallery wherever at least one media item carries it (the same lightweight existence check used for event and club gallery links, with no total computed), and clicking it navigates to a hashtag gallery page showing all photos and videos with that hashtag. On a surface that lists a media item every hashtag shown is on that item, so it always links; where a hashtag is shown apart from any media, such as a freestyle trick with no media yet, it renders as a plain non-clickable token. The media browse landing at /media/browse carries the hashtag index: Popular Hashtags and All Hashtags (community hashtags listed alphabetically). There is no separate hashtag index page.

A community hashtag is any hashtag used by at least two distinct members. The hashtag index on the browse landing helps new visitors explore user-uploaded content. Hashtags used only by a single member (even if that member uses the hashtag many times) are treated as personal hashtags and are not listed in the All Hashtags index. This browsing architecture turns hashtags into a navigation system, not just metadata. The browse landing and per-hashtag gallery pages are public.

The Share Media form (photos and video links) never blocks, never enforces. All hashtag fields start empty. Members can share media with no hashtags at all: it appears in their Personal Gallery and simply won't appear in event/club or discoverable galleries. This respects member agency while providing clear pathways to proper organization.

Gallery Auto-Linking: When a user loads an event or club media gallery page, the system scans all photo and video metadata looking for matches against that entity's standardized hashtag. This scan operates on metadata only, not full media files, keeping response time as quick as possible.

To keep gallery pages fast, the system may cache gallery scan results. As a result, newly uploaded media or hashtag edits may take a few minutes to appear on event/club gallery pages.

Gallery pages can lazy-load photos using JavaScript (an optional user experience enhancement). Initial HTML contains metadata and thumbnails. JavaScript requests full-resolution images on scroll. Without JavaScript, users see thumbnails and can click through to full images.

Event and club detail pages automatically detect and link to media galleries when content carrying the standard event or club hashtag exists. When content exists, the page shows the gallery link near the top: View Event Gallery or View Club Gallery. It shows no individual media items other than the page's own cover photo; the gallery holds them. The page's own hashtag is shown beside that gallery link, near the top of the page body and never in the page header; it links to the same gallery when content exists and is a plain token otherwise. A person's page shows no hashtag; it links the media crediting them as a player under Media Featuring the person and View Player Gallery, kept apart from the media they uploaded. Gallery listings mix photos and videos naturally. This unified approach simplifies the user experience.

Media gallery links appear from club and event pages when content exists (for example, 'View Event Gallery' or 'View Club Gallery'). The system must perform a lightweight scan that reads only the few newest media items carrying the event or club hashtag (it does not compute or display image or video total counts). We avoid scans where possible in the UI to keep things quick. All media galleries can include optional external web page URLs, security validated before publication using the full URL validation pipeline used for profile, event, and club URLs.

Content Ownership and Control: Event pages link to galleries showing all photos carrying that event's hashtag. Member profile pages link to that member's uploaded photos, which may appear in multiple event galleries. The same photo can belong to both the member's personal collection and multiple event/club galleries simultaneously. No duplication. No complex ownership tracking. Just hashtag matching.

Members own their content completely. They can delete photos, videos and named galleries at any time without approval (permanently, no soft delete). Deleting a named gallery removes the gallery itself, its saved query, and nothing else: the items it displayed stay published and keep appearing wherever else their hashtags match, because a gallery is a saved hashtag query rather than a container. Deleting an item is the separate, permanent action. Both deletions ask for confirmation first, since neither can be undone. Item deletion removes the content immediately; a page already open shows the change once it is refreshed.

If a member uploads inappropriate content, any member with Tier 1 benefits can flag it, triggering admin review. The admin can delete the content if it violates policies. Deletion is the only way to take an item down, logged as an admin decision with a reason; an admin can instead clear its caption or remove its external link or a hashtag and leave it up (`A_Moderate_Media`). No shadow banning. No selective visibility. This creates accountability: admins must justify deletions, and members know their content is either fully public or fully removed.

Members can edit hashtags after upload. Adding #event_2025_Beaver_Open to a photo three days after initial upload causes that photo to appear in the event gallery. Removing a hashtag removes the photo from that gallery. These changes typically propagate quickly, but may take a few minutes to appear due to caching.

Security and Validation: The hashtag system implements security at input validation. All hashtags (standardized and freeform) undergo processing before storage: must start with `#`, HTML tags stripped, Unicode normalized (preventing homograph attacks where visually similar characters create different hashtags), control characters removed, and folded and limited by the slug rule above (letters a to z, digits and underscores after the leading `#`, at most 100 characters). This happens regardless of whether the hashtag is standardized or freeform.

Photos (Hosted Content): Members upload photos (JPEG and PNG only; GIF not supported) with security processing in a way the eliminates the need for anti-virus scans as part of the system's tech stack. Each photo is re-encoded at 85% quality, stripped of all EXIF/ICC metadata, and generates two variants: a thumbnail bounded at 600 pixels on its longest edge, which keeps the photo's own shape, and an 800px-width display image (or smaller if the original image is narrower than 800px). Processing occurs synchronously.

Captions, Descriptions and other Text: All user-submitted text fields (captions, descriptions, names) undergo input validation before storage. Input sanitization removes HTML tags and normalizes Unicode to prevent homograph attacks; output encoding via Handlebars templates prevents script execution; length limits enforce practical constraints (captions 500 characters, descriptions 2000 characters (an event's 5000, since it may hold the schedule and prices), people's names per the registration limits, other names 100 characters (an event's title 150), all after normalization). This multi-layer approach prevents injection attacks (XSS, CSV formulas, template code) while maintaining usability for legitimate international content.

Videos (External Links): Members submit video links rather than uploading video files. A video link may point to YouTube, Vimeo, TikTok or Instagram and to no other host; the rule holds for every video link the site accepts or shows, members' and curators' media and freestyle record videos alike. YouTube and Vimeo videos play embedded on the site; TikTok and Instagram items are link-only, their page on the site linking out to the post. The system validates URL patterns (youtube.com/watch?v=, youtu.be/, vimeo.com/, tiktok.com/@user/video/, instagram.com/p/, instagram.com/reel/), extracts video IDs, and stores metadata only. Videos stream directly from their hosting platforms, eliminating storage and transcoding complexity.

Both photos and video links support:

- Hashtagging for discovery using standardized patterns: events use `#event_{year}_{event_slug}` clubs use `#club_{country}_{city}_{own_name}`. This standardized hashtag uniqueness is enforced via database UNIQUE constraints.
- Captions (plain text, max 500 characters after Unicode normalization; HTML tags stripped, special characters encoded, control characters removed).
- Personal galleries with optional naming.
- Event galleries via hashtag matching with automatic linking.
- Club galleries via hashtag matching with automatic linking.
- Identical problematic content flagging and admin review workflows.
- Members can organize photos and videos into multiple named galleries for custom content organization, as well as using hashtags.

## 1.2 IFPA Membership Rules Reference and Terminology

The authoritative IFPA membership policy is defined in the ifpa's IFPAMembershipStructure_2026.md doc. Membership-related user stories below must implement that policy. This section does not restate the policy; it defines the terminology used by the stories below so that "Tier 1 benefits", "Active Player", "Official IFPA Roster", and similar terms have a single meaning across the document.

Glossary:

- **Tier 0 (Registered Member):** Free lifetime registered footbag.org account.
- **Tier 1 (IFPA Member):** Purchased lifetime IFPA membership.
- **Tier 2 (IFPA Organizer Member):** Purchased lifetime IFPA organizer membership. Includes all Tier 1 benefits plus organizer privileges.
- **Tier 3 (IFPA Director):** Governance status assigned by IFPA governance. Includes all Tier 2 privileges while active. Reverts to the member's underlying membership tier when governance status ends.
- **Underlying membership tier:** The membership tier a Tier 3 member returns to when governance status ends. A Tier 0 member who becomes Tier 3 has Tier 1 set as the underlying membership tier and never reverts to Tier 0 from Tier 3.
- **Active Player:** Temporary status for Tier 0 members only. While current, gives the Tier 0 member Tier 1 benefits. Active Player does not change membership tier.
- **Qualifying event attendance:** Attendance at any event officially registered through the IFPA website. Grants or extends Active Player for Tier 0 targets only.
- **Vouch:** A Tier 2 or Tier 3 member granting or extending Active Player for a Tier 0 member. No-op against any Tier 1, Tier 2, or Tier 3 target.
- **One-time club-join grant:** A single Active Player period granted when a Tier 0 member who has never previously been Active Player joins their first existing IFPA club that has a co-leader. Not regranted on subsequent joins. Creating a club is not a qualifying join and grants no Active Player period. Confirming an old club during onboarding is not a join and grants none.
- **No-shorten rule:** An older qualifying event, club-join grant, or vouch must not shorten an existing later Active Player expiry date.
- **Tier 1 benefits:** Shorthand for "Tier 1, Tier 2, or Tier 3 member, or Tier 0 member with current Active Player status." Used in Access lines below where the gate is the Tier 1 capability set rather than strict Tier 1, Tier 2, or Tier 3 membership.
- **Official IFPA Roster:** Tier 1 members, Tier 2 members, Tier 3 members, and Tier 0 members with current Active Player status. Excludes Tier 0 members without current Active Player status, a member the board has suspended until the suspension ends, and a member it has expelled. Not public, and served on screen only. Tier 2 or Tier 3 members and administrators may view it for official IFPA event and organizer purposes.
- **Hall of Fame (HoF) and Big Add Posse (BAP):** Separate permanent honor badges. Each induction grants Tier 2 membership.
- **IFPA Board / Tier 3 governance status:** Set at the start of board service and removed at end of board service.

Implementation notes used by stories below:

- Membership tier and Active Player status are separate concepts; both must be queryable independently and shown distinguishably in any roster, report, or profile surface.
- Membership tiers do not expire. Only Active Player status expires. Numeric defaults (price, duration, reminder offsets) live in §7.7 Configurable Parameters.
- Canonical membership-tier database string values used in code and SQL: `tier0`, `tier1`, `tier2`, `tier3`. Display text ("Tier 1 IFPA Member", etc.) is formatted separately in UI templates. Active Player is represented by separate fields, not by a tier string.
- Site Administrators (the platform admin role) are granted Tier 2 on appointment when they hold less, and a Tier 3 removal or auto-link revert never leaves a sitting administrator below Tier 2.
- Feature access is controlled by membership tier, Active Player status where applicable, and contextual roles or flags (Event Organizer, Club Leader, Administrator, HoF, BAP). These values are fetched from the database on any authenticated request to check authorization rules; JWT tier or flag claims are cached for routing performance but are never authoritative for access control decisions.
- Member counts displayed to the public, where any exist, must clearly indicate whether they represent "all registered accounts" (including Tier 0 without Active Player status) or the "Official IFPA Roster."
- Every count, list and roster of people shown to anyone (member counts, club rosters and member counts, the Official IFPA Roster totals including "Total Registered Accounts", Needs Leader and Needs Organizer lists, admin dashboard counts) includes members only, except that a club roster also shows unconfirmed old-site names (`M_View_Club`), never counted; a prospective member is never counted, listed, or shown.

## 1.3 Release Scope

Everything in this document ships at launch (v1) except the items below. Deferral requires an
explicit maintainer ruling; the ruled list, with its dates and rationale, is `V2_SCOPE.md`
(private GitHub repo). Deferred work is built natively after launch, never left on the legacy
site, which shuts down at cutover. Where a deferred item's stories exist, they are written here
in full, marked `<< V2 SCOPE >>` or `<< V3 SCOPE >>`, because the design is settled even where
the build is not; the remaining deferred items are defined by their rulings on that list.

**v2**, built first after launch, in this order: voting and elections; then the Hall of Fame
nomination and voting flow, the first real consumer of that subsystem. Independent of that
order: IFPA rankings computed from sanctioned-event results, the curated net topic gallery,
per-division routine music on events, native groups and committees, and PayPal as a second
way to pay for every payment the platform takes.

**v3**, unordered: administrator authority split into named lanes of expertise rather than one
flat role; the Big Add Posse nomination and voting flow; and native tournament-day operations.

Two deadlines bind the deferred work, and the ruled list is the single home for their dates
and reasoning: the first vote on the new voting subsystem, the Hall of Fame vote, which fixes
the v2 order and its timing, and the fixed Worlds 2027 deadline on tournament operations,
whatever position it takes in v3.

# 2. Visitor Stories

Visitors are unauthenticated users. Visitors can browse public content including clubs, events, news, media galleries, and tutorials. To register for events, upload media, join clubs, view the historical archive, or vote, visitors must register for an account.

## 2.1 Content Discovery

### V_Browse_Static_Content

Access: Any visitor can browse the main Footbag website at footbag.org.

Story: As a visitor, I can browse the main Footbag website’s public content.

Success Criteria:

- The modernized Footbag website is served as the primary footbag.org site; visitors can access it without logging in.
- The legacy footbag.org content is preserved as a read-only static archive at archive.footbag.org for authenticated members only.
- Visitors can follow standard navigation (home, clubs, events, media) without leaving the modernized site. If they open the Legacy Archive, they see an access-denied page with a link to log in; only members can proceed to archive.footbag.org.
- The top-level sections are public pages readable without logging in, rendering identically for every viewer: the Net section (`/net`), the X-Square (`/x-square`), Golf (`/golf`) and Consecutives (`/consecutives`) landing pages, the Hack landing page (`/sideline`), the Hall of Fame landing page (`/hof`), and the Big Add Posse landing page (`/bap`). Their content is pipeline-authoritative and read-only on the running site.
- The Net section presents footbag net: the `/net` home page carries the introduction, a demonstration video and competition formats, and links the events pages, the net rules, the net section of the equipment page, and the Net media collection.
- `/x-square` presents X-Square (2-Square, 4-Square and 5-Square), and `/golf` presents footbag golf, each with demonstration clips and internal links to the matching rules pages and to the matching sections of the equipment page.
- `/sideline` is the Hack page, which the Hack menu entry opens at its top: open play, opening with getting a hack: circle kicking with its demonstration clip, placed within sideline play, and a link to the X-Square games (2-Square and 4-Square), which are also played as open play.
- `/consecutives` presents consecutives on one page: what it is, how it is contested, a featured demonstration video, and the official records (consecutive-kicks current world records, highest official scores, record progression, and milestone firsts). Freestyle passback records are freestyle records, not official IFPA records, and are not shown there. Record holders link per the standard person-link rule.
- Each sport page (`/net`, `/golf`, `/x-square`, `/sideline`, `/consecutives`) links to the browse page for its sport's hashtag once a live clip beyond the page's own demonstration clip carries that hashtag, so the link always leads to more media than the page already plays.
- `/hof` and `/bap` are editorial landing pages telling each honor's history and linking to its authoritative external home; in-site inductee rosters and per-person honor pages are out of scope by design, and honor badges on member and historical-person surfaces are governed by the Hall of Fame and Big Add Posse global behavior.
- The freestyle encyclopedia is a separate regime: its visitor surfaces are specified by the Freestyle Encyclopedia stories, and its content is curated in-app after cutover rather than served as read-only pipeline content.

### V_View_IFPA_Governing_Documents

Access: Any visitor can read the IFPA governing documents without logging in.

Story: As a visitor, I can read the IFPA's current governing documents, so that I know the rules a member agrees to uphold.

Success Criteria:

- The current IFPA Bylaws, Articles of Incorporation and 2026 Membership Rules are public pages at `/ifpa/bylaws`, `/ifpa/articles` and `/ifpa/membership-structure`, each linked from the IFPA page.
- Each document shows the year it was adopted, and the years it was amended where it has been.

### V_View_Community_Standards

Access: Any visitor can read the Community Standards.

Story: As a visitor or member, I can read one plain-language page of the standards for everything footbag.org publishes on members' behalf, so that I know what is welcome, what is removed, and what happens when someone breaks the rules.

Success Criteria:

- One public page, readable without logging in and rendering identically for every viewer, holds the Community Standards. The Terms of Use make the standards part of the terms, so breaking them is a breach of the terms. The IFPA CTO adopts the wording.
- General standards apply to all content: respect for other people, honesty about identity and records, safety, privacy, rights to what is posted (including music), keeping to footbag, and no spam or undisclosed commercial content.
- Additions per kind of content are ordered from lightest to heaviest: links to video hosted elsewhere (the hosting platform's rules apply too, and the site removes the link, not the video), member-written text (bios, descriptions, captions, hashtags, gallery names), photos, community announcements, and hosted video. Identifiable people under 18 shown in a photo or video need a parent's or guardian's consent, and their names stay out of captions and hashtags.
- One enforcement scale applies to every kind of content: removal of the item with a reason, a written warning, loss of the privilege involved for a period, and permanent loss of it, which for copyright is also the repeat-infringer policy, reaching the account itself in appropriate cases. The most serious harms (sexual content involving a minor, threats, publishing someone's private details) go straight to the last step. Account restriction, suspension and expulsion follow the account story and the bylaws.
- The page says how to report: the flag on media for members with Tier 1 benefits, the content category of the member contact form for anything else and for media when the member has no flag (`M_Contact_IFPA_Admin`), and the administrator address on the legal page for visitors.
- A member told of a decision on their content may appeal within 30 days through the member contact form; an administrator who did not make the decision reviews it and answers with reasons.
- The forms that publish on IFPA's behalf link to this page from a required agreement box: the community announcement form (`M_Send_Announce_Email`) and the video hosting request (`M_Request_Video_Hosting`).

### V_Browse_Clubs

Access: Any visitor can browse the public clubs directory. Only authenticated members can see club member rosters and contact details.

Story: As a visitor, I want to browse the clubs directory by country, then by state or province, so that I can discover local clubs (but I cannot see the list of club members).

Success Criteria:

- The system provides a clubs landing view with geographic drill-down navigation from country to a country page, which groups clubs by state or province when every club in that country has one, with club names, city labels, and member counts. A member count covers only members who have joined the club on this site, never names imported from the old site, and a club with none shows no number. City is a label on the club card, not a navigation level.
- A club carried over from the old site that no member has yet joined says so, on its page and in the country listing, until its first member joins.
- Only members can view club member rosters and contact details.

### V_Browse_Upcoming_Events

Access: Any visitor can browse upcoming events and open public event detail pages for publicly visible event statuses. Only authenticated members can register or see member-only organizer contact details. 

Story: As a visitor, I want to browse upcoming events and open their public detail pages so that I can plan participation. 

Success Criteria: 

- Main events landing page shows upcoming public events sorted by start date.
- Each upcoming event card shows the fields needed for public browsing: title, date range, location, host club, description when present, registration status, the event's hashtag (linked to its gallery when content carries it), and a small thumbnail of the event's cover photo when it has one.
- Each publicly visible upcoming event links to the canonical public event page at `GET /events/:eventKey`.
- The event page shows the start and end times when given, as the Times rule says. An event with no times shows its dates alone.
- Public canonical event pages are available only for events with status `reg_open`, `closed`, or `completed`.
- Events with status `draft`, `pending_approval`, or `canceled` do not have public detail visibility.
- Organizer contact details, registration actions, payment actions, and member-only state are excluded from this public slice.
- In place of the registration action, an event open for registration tells a visitor they must be an IFPA member to register, with a log-in link that returns them to the registration form and a link to create a free account; a signed-in registrant still onboarding is pointed to finish onboarding. The registration status reads open only when a member could register now.
- The public event page shows how many competitors are registered in each competition category and division, as counts only. Registrant names are member-visible rather than public, and appear to authenticated members per `M_View_Event`.

### V_Browse_Past_Events

Access: Any visitor can browse past events, view whole-year public results pages, and drill down to canonical public event pages. 

Story: As a visitor, I want to browse past events and their results by year, and then click through to a specific event when I want the event-focused page. 

Success Criteria: 

- The public events landing page shows archive-year links derived from past public events (public events that are `completed`, or whose last day has passed, except one marked "Event Not Held"), showing all years with events as a row of year buttons below the upcoming events, for easy access to a given year. Every year page has navigation between that year and previous or next years when those adjacent years contain past public events.
- All historic events are viewed grouped by year (one page per year), with events sorted by start date. The year page shows the full past public event list for the selected year even when some events do not have results. Each event there links to its results once they are uploaded, and until then says they are not yet available, unless the event owes none (`EO_Upload_Results`).
- The year page at `GET /events/year/:year` is a whole-year archive/results page. It is not paginated. The list of events for any given year is short enough that it does not need UI pagination.
- Each year-page event block shows the public summary fields required for browsing historic events: title, date, location, host club when known, description when present, and the standardized event hashtag / canonical key when available (linked to its gallery when content carries it).
- The year page shows event summaries only; results are on the canonical event detail page at `GET /events/:eventKey`.
- When no result rows exist for a past public event, the year page still shows the event; the event detail page explicitly indicates that no results are available yet.
- Each past public event also has a canonical public page at `GET /events/:eventKey` for event-focused viewing and direct linking.
- If a historical event page is opened and no result rows exist for that event, the page still shows the event and explicitly notes that no results are available yet.
- Public canonical event pages are available only for events with status `reg_open`, `closed`, or `completed`.
- Events with status `draft`, `pending_approval`, or `canceled` do not have public detail visibility.
- Legacy archive content at `archive.footbag.org` is a separate repository and the historical event and results data hosted there must not be conflated with the public event browsing pages described here. Everything on `archive.footbag.org` is irrelevant to the canonical event/results route contract.

### V_View_News_Feed

Access: Any visitor can read the main news feed.

Story: As a visitor, I want to read the news feed so that I stay informed.

Success Criteria:

- Auto-generated chronological feed of upcoming events, event results published, new clubs, new Hall of Fame (HoF) members, new Big Add Posse (BAP) members, vote results, and any other IFPA announcements.
- The system provides a news view grouped by year, with navigation between current and previous years and one year's news per page.
- `/news` shows the current year and `/news/year/:year` any other year; the current year's own year address redirects to `/news`. The current year shows an empty state when it has no items; any other year with no items, or a year that is not a four-digit number, answers the standard not-found page. The year navigation links to an adjacent year only when that year holds items.
- Within a year, items are listed newest first by publication date. Each entry shows its date, its label, its headline linking to the item's own page, and a short plain-text excerpt from the opening of its body. An entry about an event describes the event instead: the event's dates as its date, its registration status beside the label while it is upcoming, its location and host club, and its description as the excerpt when it has one; the event's hashtag is on the event's own page. Once an administrator has written or edited the text of an entry about an event, the excerpt is the opening of that text.
- Each news feed item is backed by a NewsItem record that links to its underlying entity when it has one (for example an event, club, member, vote, or announcement).
- NewsItems are created or updated automatically as side effects of those primary flows (e.g., when an event is published, results are posted, a club is created or archived, HoF/BAP/Board Member status is granted, or vote results are published). When an event's name, dates or place change, its automatic items change with it, except words an administrator has rewritten; an item keeps its address and publish date. Admins can create or edit news stories (see separate story below). A Tier 2 or Tier 3 member can submit a post through the announcement form (`M_Send_Announce_Email`), and can change the title and body of their own published Community post from the My Posts list on their profile; the change shows at once, keeps the post's date and label, and an administrator reads it afterwards (`A_Moderate_News_Item`). A hidden post cannot be changed.
- Every item carries one of two labels, set by whose voice it is and never chosen: News, for an item an administrator writes or the platform creates automatically, shown with no personal byline; and Community, for a member's post an administrator approved as news for the community, not opinion. No item shows a byline; an author who wants their name on a Community post writes it into the text.
- The automatic items at launch are four: a free public event opening for registration when it is created, unless its last day has already passed; a public sanctioned event opening on its sanction approval, or on the Board's award of a World Championships (one item, since the approval is what opens it); an event's results published for the first time; and the cancellation of a sanctioned event that was publicly visible. Each names the event and links to its page, except the cancellation, whose event has no public page. Automatic items for clubs, honors and vote results follow the same rules when their flows emit them.
- One source event yields at most one item of each kind, however often its flow runs: uploading results again or correcting them keeps the one item. An item about an event appears only while that event is publicly visible, so a cancelled event's items leave every public news surface, as the event itself does. For a sanctioned event that was publicly visible, one item takes their place, saying that the event is cancelled and dated the day of the cancellation. Deleting an event deletes its items with it. A private or unpublished event never produces an item.
- Each item's address is `/news/{date}_{title}`, its publication date and its title made a slug by the slug rule (example: `/news/2026_12_19_worlds_dates_announced`); an automatic item about an event uses the event's hashtag name. A second item with the same title on the same day ends in `_2`. The address is fixed once the item is public, and a later change of title leaves it alone. When a person submits or saves a news item or blog post, a title with letters that have no a to z form, or with no letter or digit at all, is refused with a field error that shows the offending text and says the address is made from it. The body may be in any language. An item the platform writes from an event is exempt.
- Each item has its own permanent page at that address, showing its title, label, publication date, its body, a link to the entity it is about when it has one, and a back link to its year's page. A hidden item, an item whose publication date has not arrived, and an unknown id each answer the standard not-found page.
- A post's body is text written in Markdown (headings, emphasis, lists and links) and cleaned against an allowlist before it is shown, so no script, style, frame or raw markup reaches a page. Its links may point to other pages on the site, such as a media gallery, a club or an event, or to outside pages, which open as external links. Photos and video reach a post as links to their gallery.
- The home page shows, directly under its hero, a band listing the three newest published news items, each drawn as on the news page, excerpt included. The band ends in a link to the news page, and with nothing to show it says so in one line.
- A hidden item, and an item whose publication date has not arrived, appear on no public surface: not the year pages, the item page, or the home page band. Every news surface renders identically for every viewer, signed in or not.

### V_View_Blog

Access: Any visitor can read the blog.

Story: As a visitor, I can read members' own writing about footbag under their names, so that I hear the community's voices beside IFPA's news.

Success Criteria:

- The blog is a public section of its own, separate from the news feed: news is IFPA's voice and a Community post is news for the community, while a blog post is a member's own writing, opinion welcome, under their name.
- A Tier 2 or Tier 3 member submits a post through the announcement form (`M_Send_Announce_Email`) by choosing the blog among its places. A post only on the blog goes up as soon as it is submitted, and an administrator reads it afterwards (`A_Moderate_News_Item`); one also sent to the announce list waits for an administrator's approval.
- The author changes the title and body of their own published blog post from the My Posts list on their profile, or from the Edit This Post button on the post's page, which only its author sees, and only while they hold Tier 2 or Tier 3. The change shows at once and keeps the post's date; an administrator reads it afterwards. A hidden post cannot be changed.
- `/blog` shows the current year and `/blog/year/:year` any other year, one year per page, with the news feed's rules for the current year's own address, the empty current year, an empty or malformed other year, and the year navigation (`V_View_News_Feed`).
- Within a year, posts are listed newest first by publication date as dated cards, the same look as events and news. Each entry shows its date, its author, its headline linking to the post's own page, and a short plain-text excerpt from the opening of its body.
- Each post has its own permanent page at `/blog/{author_slug}/{date}_{title}`, under the news feed's rules for an address and a title (`V_View_News_Feed`), the same title on the same day being counted per author; when an administrator corrects the author's slug, the author part follows it. The page shows its title, author, publication date, its body and a back link to its year's page. A hidden post and an unknown id each answer the standard not-found page.
- A post's body is Markdown, cleaned and rendered as a news post's body is; photos and video reach a post as links to their gallery.
- A post shows its author's display name; the name links to the author's profile when the viewer can open it.
- A blog post appears on no news surface (the year pages, the item pages, the home page band), and no news item appears on the blog. The blog carries no comments.
- Administrators moderate blog posts as they do Community posts (`A_Moderate_News_Item`).

### V_View_Tutorials

Access: Any visitor can view tutorials and informational content without logging in.

Story: As a visitor, I can view tutorials, rules, and other reference material so that I learn the sport.

Success Criteria:

- Initial educational pages (trick tutorials, rules, equipment guides, etc.) are static content.
- Developers provide initial content as static files for the website.
- Rules pages are served from the IFPA-governed `ifpa/rules/` content, which IFPA authors and maintains, and are listed in the rulebook's article order. A page is presented as official only when its rules have been through IFPA's rules process; those pages need no separate ratification notice. Rules that have not, currently the X-Square rules, are labelled unofficial wherever they are listed, titled or linked.
- The sanctioning guidelines page (`/ifpa/sanctioning-guidelines`) offers the IFPA logo for download at print quality, for sanctioned events to use in their publicity.
- The equipment page (`/equipment`) is the site's own practical guidance on footbags, shoes, and setting up each game's court or targets, a sibling of the rules rather than part of them, and it opens with a note saying so that links to the official footbag definitions in Article 1. Official equipment requirements live only in the rules: where the equipment page states an official figure, it states it as the rule does and links to the rule section that governs it. Vendors and brands are named for information only, not as an IFPA endorsement; a vendor's name links to its site.
- Rules and Equipment are sibling top-level sections in the site navigation.
- Members can create their own tutorial galleries freely using photo and video upload features with descriptive captions, hashtags, and named galleries (suggest hashtag tutorial among others). Visitors can view this content too.

### V_View_Gallery

Access: Any visitor can view media galleries.

Story: As a visitor, I can view media gallery pages for a given hashtag (or list of hashtags) so that I see all media matching the hashtag(s). The public View Media landing page will facilitate discovery of popular hashtags, recent events, and tutorials.

Success Criteria:

- Gallery built dynamically based on hashtag matching. One gallery page will display all photos and videos matching specified freeform or standardized hashtags. Every hashtag asked for must match, so one that no media carries gives no results, and the page names it.
- Gallery header page displays hashtag names with proper capitalization, count of total media items.
- Gallery grid shows standard photo/video layout.
- Each gallery item displays thumbnail, caption excerpt, all clickable hashtags, upload date.
- Opening a gallery item shows its detail (the full display image or a playable video, the full caption, all clickable hashtags, uploader attribution per the visibility rule below, and upload date) on a server-rendered page reached within the site, with a clear path back to the gallery it was opened from.
- From an item's detail view, the viewer can move to the previous and next item in the same gallery without returning to the grid first. Clicking a photo goes to the next item, the same as the Next control; a video's click plays it.
- Every surface that lists an item (gallery grid, item detail, browse results) shows that item's hashtags, each one clickable.
- Empty state displays "No photos or videos found." with suggestions of 5 popular hashtags platform-wide (a teachable moment). It never says the site holds nothing, and it does not restate the criteria: the set header above already names the set and shows a zero count.
- Media galleries are public, and everyone sees the uploader's display name, linked to that member's public gallery. The uploader's contact fields and the link to their member profile stay member-only, except the link to a Hall of Fame or Big Add Posse honoree's profile, which anyone can open.
- The public hub at `/media` presents a fixed set of collection cards: Browse by hashtag first, then one card for each sport whose videos carry that sport's hashtag (Freestyle, Net, Hack, Golf, X-Square, Consecutives, then Related Sports), then the Member galleries card, then for a signed-in member a Share your media card. A visitor can choose a sport's card without knowing or typing its hashtag; each sport card follows the has-content rule and leads to that sport's collection page where one exists, otherwise to the browse page for its hashtag. The Share your media card leads a member holding Tier 1 benefits to the same Share Media form as the profile's Share Media control, and shows a member without them the Tier 1 benefit text and upgrade link instead; visitors never see it. The Member galleries card follows the same has-content rule as the other collection cards: it appears once at least one member-owned named gallery has one or more matching items, linking to the member-galleries list page, and is not shown before then. Curated galleries have no card of their own, since every clip on the sport row is already curated: each curated gallery is reached through its sport's card.
- The member-galleries list page at `/media/member-galleries` lists every member-owned named gallery that has one or more matching items, most recently active first: galleries are ordered by the upload time of their newest matching item, newest first, so a gallery that just gained an item rises to the top and an abandoned one sinks. The list is paged at the same page size as media browse, with previous and next links. A gallery with no matching items is not listed, because a gallery is a saved hashtag query and an empty one offers a visitor nothing; it stays reachable from its owner's gallery management page and at its `/media/{gallery_id}` URL, and reappears on the list once an item matches. Each entry shows the gallery name, description, item count, owner attribution, linking to the owner's profile when the viewer can open it, and its cover photo; the gallery cards on a profile and the owner's own gallery list show the cover too. Auto-materialized per-member default galleries (Personal Gallery) are excluded from this list; they remain reachable at their `/media/{gallery_id}` URL for direct sharing.
- The curated-galleries list page at `/media/curated-galleries`, which no visitor page links and the sitemap omits, lists every FH-owned named gallery that has one or more matching items, in the same order, paging and entry layout as the member-galleries list, without owner attribution. A curated gallery with no matching items is not listed and stays reachable at its `/media/{gallery_id}` URL. A curated gallery that can only ever hold part of another listed curated gallery's items, because its hashtags include all of that gallery's and it excludes at least what that gallery excludes (such as the individual-shred era galleries within Individual Shred Videos), is not listed either and stays reachable at its URL.
- Named-gallery URL bookmarks live at `/media/{gallery_id}` (e.g., `/media/gallery_tricks_of_the_trade`). The `gallery_id` is the slug; the `member_galleries` row anchors a stable URL plus human-readable name, description, owner, item-ordering preference (`sort_order`), and cover photo, which is also the gallery page's share image. Content membership is computed at request time by hashtag-AND match against the gallery's `member_gallery_tags` set, minus any item carrying a hashtag in the gallery's `member_gallery_exclude_tags` set; an item appears iff it carries every criteria hashtag AND no exclude hashtag.
- Item ordering on a named-gallery page is governed by `member_galleries.sort_order`: `upload_desc` (newest upload first, the default), `upload_asc` (oldest upload first) or `caption_asc` (by caption). Caption order puts captions that begin with a number first, compared by the number's value so 2 precedes 10 with no zero padding, then every other caption A to Z ignoring letter case and accents. Use it for an ordered series, numbering its captions ("1 - <title>", "2 - <title>").
- Members can manage their own named galleries at `/members/{memberKey}/galleries`, including edit and delete; a gallery is created on the Share Media form (M_Organize_Media_Galleries). Member-owned galleries are public, reached from the `/media` Member galleries card and its list page, but are stored in the database only (no `/curated/` JSON sidecar); the named-gallery hero links the owner display name to the member's profile when the viewer can open it.
- Bookmark slug convention: `gallery_` followed by a slug made by the slug rule: `gallery_{member_slug}_{name}` for a member's gallery, and `gallery_{slug}` for a Footbag Hacky gallery, the slug made from its name unless the curator gives a shorter one. The slug pattern keeps `/media/gallery_*` URLs distinguishable from S3-keyed media paths under `/media/{member-id}/...`, which matters at the CDN cache-behavior layer.
- All content surfaces in a named gallery purely via hashtag-AND match against the gallery's criteria-hashtag set, minus the exclude set; both curator URL-reference content and member-uploaded content use the same mechanism. One media item can appear in many galleries when its hashtags satisfy each gallery's filter.
- Dynamic hashtag galleries carry an editable, context-aware filter. The active hashtags (a named gallery's topic criteria plus any refinement) prefill two chip-input fields, one to include and one to exclude, each rendering its hashtags as removable chips and offering type-ahead autocomplete; the visitor refines or broadens the initial set by adding or removing chips and applies every change at once with an "Apply hashtag filters" control, so nothing changes until applied. Context-aware suggested hashtags (co-occurring in the current results, each narrowing them) are offered as quick-add chips. `#curated` is an ordinary include/exclude hashtag (include it for the curator-published subset, exclude it for community). The only locked hashtag is the owner-scoping `#by_*` (it cannot be lifted by editing); every other hashtag, including a club/event/trick context arrived at via `?context=`, is editable. Applying submits to `/media/browse`, so refining or broadening a named gallery continues on the dynamic surface. The bar appears whenever there is an active hashtag, a suggestion, or a set large enough to be worth filtering. Every filter state is a shareable `?tag=`/`?exclude=`/`?context=` URL and works without JavaScript. A saved named gallery (`member_galleries` row) is never mutated by a visitor's refinement, which is transient and lives only in the URL.
- A named gallery's filter applies on the paginated `/media/browse` surface: the gallery's topic criteria carry as `?tag=` (editable), its owner `#by_*` scoping as locked `?context=`, and its excludes as `?exclude=`, so applying or editing the filter carries the same set onto browse. The saved gallery row is not mutated.
- Every media result page, Browse Media and a named gallery alike, shows its whole matching set with no item limit, paged at the page size set by `media_page_size`. When the set spans more than one page, a notice above the grid on every page reads "This is a large result set: {N} items on {P} pages. To narrow it, add more hashtags to include or exclude in the hashtag filters." Below the grid, numbered page links always show the first and last page, mark skipped pages with an ellipsis, carry "Previous" except on the first page and "Next" except on the last, and state "Page {X} of {P}"; a one-page set shows no page links. From page 2 onwards the browser tab title ends "(page {X} of {P})". A page number past the last page is not found. From an item's detail view, previous and next walk the whole set in the gallery's order.

### V_View_Trick_Reference_Videos

Access: Any visitor can view freestyle trick reference videos. No authentication required.

Story: As a visitor browsing a freestyle trick page, I can open a gallery of reference videos for that trick, both curator-published and member-uploaded, with an editable hashtag filter so that I can narrow to what I want, for example curator clips only, and watch demonstrations, tutorials, and competition record clips relevant to the trick.

Success Criteria:

- The trick detail page at `/freestyle/tricks/{slug}` shows a media line near the top of the page: the trick's hashtag beside a View Trick Gallery link, both opening the trick's reference-video gallery (the dynamic hashtag-set gallery for its bare-slug hashtag), covering both curator-published assets (carrying `#curated`, `#freestyle`, `#trick`) and member-uploaded clips. Videos are watched and filtered in the gallery, not embedded on the trick page.
- When the trick has no videos carrying its hashtag at all, the media line shows the hashtag as a plain token and no gallery link.
- The page browser-tab title follows the convention `Footbag Trick #{slug}` (e.g. `Footbag Trick #ripwalk`), parallel to the event-page title convention.
- The trick's gallery link opens its full video gallery at `/media/browse?context=<slug>`, with the trick slug as its starting hashtag, which the visitor can remove to broaden the set; member-uploaded videos carrying the trick's hashtag appear there by default alongside curator-published clips, and all narrowing happens in that gallery.
- A trick alias tag is stored under the canonical trick slug on every save path, so one trick never has two galleries.
- Navigation from a trick hashtag and from the Detail link are distinct and unambiguous. On a trick page, a trick's media hashtag (`#ripwalk`, the same token as the slug `ripwalk` and the `/freestyle/tricks/ripwalk` segment, differing only by the leading `#`) opens that trick's media gallery at `/media/browse?context=<slug>` when the trick has media, and renders as a plain non-clickable token otherwise; it does not open the trick detail page. The plain-English trick name links to the trick detail page at `/freestyle/tricks/{slug}`, and a separate "Detail" link beside it resolves to the same page; a "Media" link beside it opens the same gallery as the hashtag, appearing only when the trick has media. The gallery path and the detail path never have to be guessed from one control, and media presence is signalled twice rather than once.
- Only a trick has a hashtag, `#{slug}`. A set, an operator or modifier, and a trick family have no hashtag of their own, and their pages show none; each one's page links to a curated gallery where one exists. Because a modifier or operator is not a trick, `/freestyle/tricks/{slug}` redirects it to its modifier detail page at `/freestyle/modifier/{slug}`, and trick search lists tricks and family pages, not sets or operators.
- On the trick dictionary at `/freestyle/tricks`, the family filter and the by-family, by-ADD, by-set, and by-modifier views open the filtered dictionary, and the search box opens search results. Each hashtag, filter, Detail control, and Media control is a real link the visitor can follow directly or deep-link to.

### V_Browse_Hashtags

Access: Any visitor can browse standardized and freeform hashtags on the public browse landing at /media/browse and see public content carrying them. The landing always highlights popular hashtags, highlights recent events whenever any of them carry media, and links to the trick tutorials.

Story: As a visitor, I can browse all freeform and standard hashtags so that I discover content vocabulary without searching.

Success Criteria:

- Popular Hashtags section displays up to 10 public hashtags, community-popular hashtags first and curator-published hashtags filling the remaining slots. Every chip is a hashtag that content already carries, so each one leads to media; while no public hashtag exists the section says so in place of the list.
- Recent events have a section of their own, holding only the hashtags of public events. Buttons at the top of the page lead to the freestyle trick tutorials and to the page's own guide to how hashtags work.
- This feature lists public hashtags. A hashtag is public when at least two distinct members have used it (a community hashtag) or it appears on curator-published content (the curated catalog is public even though one system account owns it). A hashtag used by a single ordinary member is a personal hashtag and stays out of the public hashtag index; the items carrying it and its hashtag gallery page are public all the same. A background job recomputes hashtag usage statistics, recording both total usage and the distinct-member count per hashtag. The Popular Hashtags section composes up to 10 chips in two tiers: community-popular hashtags first, then curator-published hashtags. Both tiers are drawn from recorded usage, so a hashtag reaches the section only once content carries it. The All Hashtags list shows only community hashtags, those at least two distinct members share, in alphabetical order.

### V_Access_Denied
Access: Any user. This is an exceptional error user story. It should only happen if there is a system bug, because no User Interface field should ever be available for any user to click on if they are not both authorized and authenticated (active session).

Story: As a user, if I attempt an action I’m not permitted to perform, I see a clear Access Denied page so I understand what happened and recover.

Example authorization flags are: Tier0, Tier1, Tier2, Tier3, Admin, Event_Organizer, Club_Leader, HoF, BAP. This list is not exclusive, as other User Stories may define other critera for accessing content.

Success Criteria:

- Returns an Access Denied page with a short explanation and a link back to a safe page (e.g., dashboard or home).
- Does not reveal private data.

### V_Not_Found

Access: Any user. This is an exceptional error user story. It should only happen if there is a system bug, because no User Interface field should ever lead to an unknown URL.

Story: As a user, if I navigate to an unknown URL (404 HTTP code), I see a clear Not Found page so I can I understand what happened and recover.

Success Criteria:

- Returns an Not Found page with a short explanation and a link back to a safe page (e.g., dashboard or home).
- Does not reveal private data.

### V_Error_or_Maintenance_Mode
Access: Any user. This is an exceptional error user story.

Story: As a user, if the system is down or encounters an internal error (50x HTTP code), I see a clear error/maintenance page so I know the issue is not my fault.

Success Criteria:

- Shows a friendly error message that invites the visitor to try again shortly, and offers one control: a link to the home page. Where the refusal is an authentication one, a missing or expired session, that control is the sign-in page instead.
- The status code shown on the page is the status the response carries.
- Does not reveal stack traces or sensitive internals.

### V_Register_Account

Access: Visitors who are not logged in can create an account. A successful registration creates a prospective member (Tier 0, free lifetime), who becomes a member once their email is verified and the three onboarding tasks are answered.

Story: As a visitor, I can register with email, password, real full name, and display name so that I can become a member. Registration also serves as the data-cleanup funnel for legacy identity linking and club questions.

Success Criteria:

- New account registration with email verification.
- **Name model:** Registration collects two name fields:
  - **Family name** (`family_name`): required. It is the anchor every claim path matches on, so it is the part that must always be there. A member whose legal name is a single word, which is ordinary in much of the world, records that one name here; requiring both parts is what would refuse those members.
  - **Given name(s)** (`given_names`): optional. No digits in either field, and no restriction on script, accents, apostrophes, hyphens or internal spaces. The two are stored as given, except that a name typed entirely in capitals or entirely in lower case is saved with a capital at the start of each word and after a hyphen or apostrophe ("JOHN O'BRIEN" becomes "John O'Brien"); a name in mixed case is saved exactly as typed, so "McDonald" or "van der Berg" is never altered. The same rule applies to the display name and to an administrator's name correction. The two are assembled into `real_name` with the given names first. The fields are labelled given and family rather than first and last, which encode an ordering that is wrong for the many members who write their family name first.
  - **Display name** (`display_name`): optional. Defaults to `real_name` if left blank. Must end with the member's recorded family name, after suffix stripping (Jr, Sr, II, III, IV, PhD, MD), so a member whose family name is several words is held to the whole of it. The member cannot change their display name after registration, and the registration form must make this clear; an administrator can correct it on request.
  - **Slug selection:** The member's URL slug is generated from display name by default but the member can customize it during registration. Both follow the slug rule in 1.1, and a typed slug the rule changes is shown to the member before the account is created. The slug must contain the final word of the recorded family name, because a profile URL carries no spaces and a family name of several words could never be contained in one. Both sides fold to letters and digits before that comparison, so a family name carrying an apostrophe or a hyphen is satisfiable by a slug that can hold neither. A family name written in a script with no Latin form folds to nothing: the containment rule does not apply, any slug passing the pattern is accepted, and the member must choose one during registration, because no readable address can be generated from such a name and a permanent public address should not be a machine's guess at how its owner spells their own name. Two members may share the same display name; slug uniqueness is enforced. The member cannot change their slug after registration; an administrator can correct it on request.
- This registration MUST use the human’s real and full name, spelled out, with no initials or abbreviations. Bogus registrations that do not follow this rule, upon discovery, will be deleted.
- Registration requires ticking "I agree to uphold the IFPA Bylaws and to the Terms of Use", whose words link to those two pages; a line under it links to the Privacy section. An unticked box refuses the form with the error under the box, and the account records the date the member agreed.
- Location is not collected at registration. City, region, and country are collected in the onboarding wizard's personal-details task, which every prospective member must complete to become a member. The rules apply there: city and country are required; the state, province or territory is picked by name from a list, never typed, and is required for the USA and Canada, optional for Australia, and not asked for any other country; a picked region is stored as its official code (eg: CO, ON, VIC), validated server-side; and a region already on file that the form does not ask for is kept while the country stays the same. A country the member chooses or changes must be one the picker offers, and is stored as that single canonical name, so one country cannot reach the Official IFPA Roster under several spellings; an alias or ISO code is folded to the canonical name rather than refused. A country already on file from a legacy import is left alone until the member changes it, so a migrated profile is never blocked over a value its owner never chose.
- System sends verification email.
- After clicking the link the prospective member is signed in and routed to the onboarding wizard; there is no profile page until all three tasks are answered.
- Email must be unique across all members including accounts in their deletion grace period (reuse only after the grace period completes and PII is cleared).
- Registration enforces email uniqueness without disclosing account existence. The form responds identically whether or not the submitted email already belongs to an account (active or in its deletion grace period): the same generic "check your email" confirmation, with no inline indication that the address is already registered, so registration cannot be used to probe which emails have accounts. When the address already has an account, the platform emails that address an "account already exists" notice telling them how to log in or reset the password from the site (never a link), so the legitimate owner is helped through a channel only they control. Rate limiting and the server-side CAPTCHA apply regardless of match.
- An email address barred by an expulsion (`A_Record_Membership_Discipline`) cannot register. The form responds exactly as it does for any other address, no account is created, and the address is emailed that it belongs to a membership the IFPA board ended under Article X of the IFPA bylaws and cannot be used to register, throttled as the "account already exists" notice is.
- Registration submissions are gated by a Cloudflare Turnstile CAPTCHA verified server-side before any DB read.
- Name lengths follow the UK Government Data Standards Catalogue person-name standard: family name at most 35 characters, given names at most 35, and the assembled name and the display name at most 70, counted after normalization; a display name has at least 2 characters.
- Display names are constrained to prevent homograph and impersonation attacks. Each display name is NFC-normalized, must carry no invisible or control characters, and must draw its letters from a single writing system, so a name that mixes Latin and Cyrillic letters is rejected.
- Registration refuses a real name, display name, or member-chosen profile URL that claims platform or role authority. Words are compared whole, case-insensitively, with accents and digit-for-letter substitutions folded away, so a name whose own word is a reserved role or platform word is rejected, while a longer name that merely contains one, such as the surname Stafford, is accepted. The rejection names the failed check without listing the reserved words.
- Every new account is automatically assigned Tier 0 (free lifetime) status.
- **Legacy-link check:** Registration itself links nothing. Matching runs in the onboarding wizard's claim step, after the personal details (including date of birth) are on file, per `M_Claim_Legacy_Account`; the member answers every card there and is the authority on their own identity.
- **Post-verify onboarding:** After email verification, the member is routed to `M_Complete_Onboarding_Wizard` with applicable outstanding tasks. The wizard owns the club affiliation flow (Stages 1A, 1B, and the wrap-up landing). `gender`, `first_competition_year`, and `show_competitive_results` are collected as fields within the `personal_details` task. A member becomes a full member by completing all three tasks: `personal_details` (its required fields saved), the `legacy_claim` decision, and the `club_affiliations` answer; an account is pending until all three are answered, and a prospective member holds a session but no member authorization: every member, club, and admin capability routes them to their next outstanding task, and they reach only public browse as an anonymous visitor sees it, the wizard and its claim affordances, and logout. A prospective member has no profile page for any viewer and does not appear in member search. Completing the club task never requires joining a club: the explicit no-club answer completes it. Signing in resumes the wizard: the prospective member is routed to their next outstanding task from wherever they land.
- The prospective member sees a clear success message after registration: "Registration successful! Please check your email to verify your account."
- The prospective member sees clear error messages for validation failures with hints about what to fix.
- Passwords are stored securely using one-way hashing; they are never stored or logged in plaintext.
- Password Requirements: Minimum 8 characters, maximum 128 characters, no complexity requirements to allow passphrases.
- Password Validation: Client-side validation provides immediate feedback, server-side validation provides authoritative enforcement.
- If registration validation detects rule violations at registration time (invalid format, prohibited characters, not using a full name), the system rejects registration immediately with clear error message. Admin deletion authority is for cases where invalid registrations pass initial validation and are discovered later through manual review or reports.

## 2.2 Freestyle Encyclopedia

The freestyle encyclopedia is the public, read-only projection of the curated freestyle corpus: the trick dictionary, its reference and learning layers, sets, families, records, emerging vocabulary, and media. Every surface is public with no authentication; depth is controlled by page structure (views, disclosure, deep links), never by login or role, except that an administrator's trick page adds a panel showing the trick's recorded base and modifiers. Content curation happens through the admin stories (A_Browse_Freestyle_Content, A_Edit_Freestyle_Trick, and their siblings). Hashtag and media-link semantics shared across the site are defined in V_View_Trick_Reference_Videos and are not restated per story.

### V_Browse_Trick_Dictionary

Access: Any visitor can browse the trick dictionary without logging in.

Story: As a visitor, I can browse the canonical trick dictionary through multiple structural views so that I can explore the vocabulary along the axis that suits me: difficulty, family, set, or modifier.

Success Criteria:

- The dictionary index at `/freestyle/tricks` lists every active canonical trick. Every browse view renders the same shared trick row, so a trick reads identically whichever axis the visitor arrived by. The row carries what a visitor needs to recognise a trick and act on it: its plain-English name, its difficulty value, its hashtag, a Detail control, and a Media control. Movement notation sits beside that identity as reference material and never displaces it. Statements about our own authoring progress, such as notation not yet written or a decomposition under review, do not appear on a browse row.
- Browse views are selected with a `?view=` query parameter, so every view is a shareable deep link that works without JavaScript. Supported views: by ADD (the default), family, set, and modifier. An unrecognized view value renders the default view rather than erroring.
- Canonical browse excludes tracked external vocabulary that has not been adjudicated into the canon (see V_View_Emerging_Vocabulary). A canonical trick whose authoring is incomplete stays visible rather than being hidden.
- Each view groups tricks by data derived from the canonical corpus itself (stored notation, family, modifier links); views are projections of one corpus, never separately maintained lists.

### V_View_Trick_Detail

Access: Any visitor can view any trick detail page without logging in.

Story: As a visitor, I can open a trick's detail page so that I understand its identity, structure, difficulty derivation, lineage, records, technique notes, and media in one place.

Success Criteria:

- One canonical URL per trick: `/freestyle/tricks/{slug}` renders at the trick's canonical slug, and the page is titled by the trick's canonical name.
- An alias slug (historical name, abbreviation, or folk spelling) permanently redirects (301) to the canonical trick URL. Internal links always use canonical slugs, so the redirect is a safety net for external links.
- An operator or modifier slug permanently redirects to its modifier detail page at `/freestyle/modifier/{slug}`; a slug for a set that migrated out of the trick corpus permanently redirects to its set detail page; an unknown slug returns 404.
- The page opens by orienting the reader: what the trick is, in plain words a beginner can read, before any notation or taxonomy. It then presents the trick's identity (canonical name, hashtag, ADD), its notation, its ADD derivation (the scoring-component breakdown), and its structural facts (family base, modifiers, and dex count). That structural material is always present and never gated; its placement is below the plain-words opening, not above it.
- A trick whose definition has one open question shows a notice first under the hero, headed "Definition under review", with one line naming the open aspect: ADD accounting, canonical identity, positional interpretation, or exact notation. Every settled fact on the page renders unchanged, and no browse row carries the notice.
- Known aliases in community use are listed on the page. Search resolves every alias; display surfaces the helpful ones.
- Relationship blocks have strict ownership: the trick page lists the related tricks (conceptual and structural neighbours together) and links to the family page for the same-family progression rather than repeating it, and each related trick links to a canonical trick page that renders (never an alias URL, never a dead link).
- Freestyle world records set on the trick render on the page.
- Technique Notes, the trick's curated coaching (cues, common mistakes and drills, written in the site's own voice), are the page's single teaching surface and render in their own section.
- The media line and the browser-tab title follow V_View_Trick_Reference_Videos.

### V_Search_Tricks

Access: Any visitor can search without logging in.

Story: As a visitor, I can search tricks and family pages by name so that I reach the right page without knowing the exact canonical spelling.

Success Criteria:

- `/freestyle/search` is a server-rendered search page that works without JavaScript; `/freestyle/search/suggest` is the JSON endpoint backing the typeahead.
- The page intro reads "Find a trick or family page by name."
- Matching covers canonical names, slugs (a spaced query matches an underscore slug), and alias text. An alias hit resolves to the canonical trick and surfaces the matched alias alongside the result when the Dictionary displays that alias; an alias kept for search only still finds the trick, without being shown.
- Inactive tricks never appear in results or suggestions.
- Family-page results render in their own band with a Family label, and only for family pages that actually render, so a search result never links to a page that would 404. The suggest endpoint prepends family items with a type label while trick items keep their own shape.
- A query shorter than 2 characters yields a min-length notice; an over-long query yields no results; the page renders usably with no query at all.
- The no-results state reads "No tricks or family pages found matching" the query, and links to the Emerging Vocabulary page's Name Archive searched for the same text.

### V_View_Trick_Records

Access: Any visitor can view freestyle records and leaders without logging in.

Story: As a visitor, I can view freestyle world records and their leaders so that I see the sport's documented achievements and who holds them.

Success Criteria:

- `/freestyle/records` lists the curated freestyle world records, the passback records among them, and names who holds the most of them.
- A record links to a canonical trick detail page when its recorded trick name resolves to a canonical trick, directly or through an alias; a legacy name that resolves to nothing renders as plain text, never a broken link.
- The trick dictionary is the authority on ADD. A record linked to a canonical trick shows that trick's ADD only; a record linked to none shows the ADD it was recorded with, if any. The recorded figure stays stored with the record for provenance.
- Provenance and verification status are stated plainly. Unknown data stays unknown: no fabricated dates, names, or values, and placeholder source dates are never displayed as real dates.

### V_View_Freestyle_Reference

Access: Any visitor can read the reference layer without logging in.

Story: As a visitor, I can read the freestyle reference layer (the A–Z glossary, Freestyle Concepts, operators, notation article, scoring analysis, combos and strings, corpus statistics) so that I can learn the movement language and how difficulty is derived.

Success Criteria:

- `/freestyle/glossary` is the alphabetical A–Z term lookup: one entry per freestyle term with a concise plain-English definition and, where deeper material exists, a link to it. Entries are ordered alphabetically and deterministically; the page coins no doctrine of its own.
- `/freestyle/concepts` (Freestyle Concepts) is the short conceptual reference: it explains the movement vocabulary (tricks, sets and modifiers, surfaces, dexterities, timing, notation and ADD, runs) as pedagogy layered over the canonical data, linking to the page that holds each topic's detail; it never contradicts or redefines canonical facts.
- `/freestyle/tricks` explains how to read a trick's row (its ADD, its notation, and the Detail and Media controls) in the collapsed "How Tricks Are Built" panel above the browse controls, not on the Concepts page.
- Deep links into Freestyle Concepts (term and section anchors) land on content the reader can see; a link into a collapsed region opens it.
- `/freestyle/operators` presents the operator and modifier reference: what each operator is, from the operator registry, and each ADD value, from the modifier registry.
- `/freestyle/modifier/{slug}` renders a modifier's detail page: a visitor can open it to read its definition, scoring and structural role, and related examples.
- `/freestyle/notation-article` presents Ben Job's notation in the site's standard page format and credits his original message once, at the end.
- `/freestyle/add-analysis` walks hand-written worked examples of difficulty scoring, whose trick links resolve against the live dictionary. Every trick reference links to an active canonical page, resolves through an alias to the canonical page when the referenced name is superseded, or renders as plain text; it never links to a page that would 404.
- `/freestyle/combo-analysis` (Combos and Strings) defines terms for strings, runs and run quality and presents illustrative combos with their ADD totals, clearly distinguishing them from recorded runs; `/freestyle/by-the-numbers` presents corpus statistics computed from the live dictionary, so counts reflect the loaded data rather than hand-maintained numbers.

### V_View_Set_Encyclopedia

Access: Any visitor can browse the set encyclopedia without logging in.

Story: As a visitor, I can browse the set encyclopedia so that I understand the sets that begin tricks, as first-class pages distinct from tricks and operators.

Success Criteria:

- `/freestyle/sets` is the set encyclopedia index; `/freestyle/sets/{slug}` renders a set's detail page; a legacy set alias slug permanently redirects to the canonical set URL; an unknown slug returns 404.
- `/freestyle/sets` lists each set once, by name with a one-line description linking to its detail page; the set notation lives on the detail page, not in the list. Below the list it explains how sets are built, shows how some named sets relate to other moves, and reproduces the historical community compilation of set notation verbatim with its source credited.
- Set detail pages carry no hashtag, per V_View_Trick_Reference_Videos; a set's page links to its curated gallery where one exists. A name that is both a trick and a set (pixie, fairy) has both pages.
- Classification follows compositional role: a set launches a trick, an operator modifies one. A set page never presents its subject as a trick.

### V_Learn_Freestyle

Access: Any visitor can use the learning and orientation surfaces without logging in.

Story: As a visitor new to freestyle, I can start from the freestyle landing page and follow the learning and orientation surfaces so that I find my way into the sport before I can read notation.

Success Criteria:

- `/freestyle` is the landing page: it previews and links into the encyclopedia's surfaces (dictionary, search, records, learning, media, reference) without embedding any of them wholesale, and links the freestyle rules.
- `/freestyle/start` is the novice entry page targeted by the landing page's "Start here" call to action, and ends with six short lessons, in order, as its next steps.
- `/freestyle/families/{slug}` renders a family detail page for each official family. A family in the minor-lineage tier has no page (404), and no other surface links to it.
- Family pages own same-family progression: ladders and next-step guidance within a family live on the family page, and trick pages link into them rather than duplicating them.
- `/freestyle/history`, `/freestyle/competition`, and `/freestyle/partnerships` present editorial orientation content. `/freestyle/competition` is the one home for the competition formats, each under its common name; the retired `/freestyle/about` answers with a permanent redirect to its formats section.

### V_View_Emerging_Vocabulary

Access: Any visitor can view the emerging-vocabulary page without logging in.

Story: As a visitor, I can view tracked emerging vocabulary so that I see what the community is naming, clearly separated from the canonical dictionary.

Success Criteria:

- `/freestyle/emerging-vocabulary` lists externally observed, not-yet-canonical vocabulary. `/freestyle/observational` redirects to it permanently.
- The page frames tracking honestly: tracked entries are observations, not official tricks, and tracking is not canonization.
- Emerging entries are excluded from canonical browse views and from search.
- Open work is listed as investigations: each open question or decision appears once, with the names waiting on it, and the section counts investigations, not names. The page explains the decision-making and recording roles once. An investigation adds a next step where it has one of its own.
- Every recorded name is kept in a Name Archive, collapsed by default and searchable by name or source and by outcome. Each name carries one outcome (another name for a Dictionary trick, a set or term, a community name on record, under investigation, or set aside after review), and a name that maps to a live Dictionary trick links to it. A name still being checked against the Dictionary is not shown until that check is done. Another name the Dictionary keeps for search only stays listed, even though its trick's page does not show it.
- The dictionary's `?view=emerging` parameter redirects here, so the vocabulary is reachable but never mixed into canonical browse.

### V_View_Freestyle_Media_Hub

Access: Any visitor can browse the freestyle media hub without logging in.

Story: As a visitor, I can browse the freestyle media hub so that I find the curated freestyle video collections in one organized place.

Success Criteria:

- `/freestyle/media` presents the curated freestyle collections as a structured set of sections and folders, each folder linking to its named gallery or to its own section of the page.
- A folder whose gallery does not exist yet or holds nothing is left off until it has something to watch.
- `/media/freestyle-tutorials` permanently redirects to `/freestyle/media` (the former tutorials index folded into the hub).
- Per-trick media semantics (bare-slug hashtag galleries, the media line on trick pages) are owned by V_View_Trick_Reference_Videos; this hub is the collection-level entrance.

# 3. Member Stories

A **prospective member** is someone who has registered an account but not yet answered all three onboarding tasks, whether or not their email is verified yet. Once verified they can sign in and work through the onboarding wizard, but they are not a member: they have no member authorization, no profile page, and no presence in member search or on any administrator surface. A **member** is someone who has completed email verification and all three onboarding tasks. All new members start at Tier 0 (free, lifetime). Members can upgrade to Tier 1 or Tier 2 to unlock additional features. Members can hold multiple contextual roles simultaneously: a member can organize events (Event Organizer) and lead a club (Club Leader) without separate accounts. Tier 3 is governance status assigned by IFPA governance.

Important note: All stories below (except for M_Login, M_Verify_Email, M_Reset_Password and M_Unsubscribe_One_Click) assume an active authenticated session. Every story that assumes a session also assumes member authorization, except M_Claim_Legacy_Account and M_Complete_Onboarding_Wizard, which a prospective member performs, and M_Logout, which a prospective member may also perform.

## 3.1 Account Lifecycle

### M_Login

Access: Anyone with a verified email, prospective member or member, can log in with email and password.

Story: As a prospective member or member, I can log in and receive a secure session cookie so that I can use member features.

Success Criteria:

- Logging in is only allowed after email verification is complete.
- Login attempts are rate-limited using a simple fixed-window limiter keyed by IP address and email/account identifier. Thresholds, windows, and cooldown durations are Administrator-configurable (safe defaults).
- Login submissions are gated by a Cloudflare Turnstile CAPTCHA verified server-side before any DB read; identical UX whether credentials are valid, invalid, or unverified.
- Member sees clear error message for failed login: "Invalid email or password. Please try again.".
- Member sees success confirmation after login.
- On successful login, the system issues the authenticated session (HttpOnly, Secure, SameSite=Lax session cookie).
- Individual failed login attempts are not persisted to the audit log. When the login rate limit threshold is crossed for a member's address, a single audit log entry is created recording that the threshold was exceeded for that member's id (no IP address stored); an address that belongs to no member writes no audit row. This preserves the privacy-first audit log design while retaining security traceability.

### M_Verify_Email

Access: Prospective members whose address is not yet verified can request and consume a verification link. Logging in is blocked until verification is complete.

Story: As a newly registered visitor, I can open a verification link delivered to my email address so that I can prove mailbox control before my account becomes usable.

Success Criteria:

- On successful registration the system enqueues a verification email containing a unique single-use link with an Administrator-configurable TTL (default: 24 hours). The registration response does not include a session cookie; the visitor lands on a generic "check your email" page.
- The verify link is a single-use, unguessable token stored hashed at rest (SHA-256); the raw token is never persisted.
- Opening the verify link verifies in one click: it marks the account's email as verified, issues the authenticated session (HttpOnly, Secure, SameSite=Lax cookie), and takes the prospective member to the onboarding wizard's first outstanding task. A newly verified account is pending, not yet a member: it has no profile page and no dashboard to land on, so the wizard is the single post-verification destination, and the member reaches their profile once all three tasks are answered. Any legacy-record match the platform found for their email surfaces inside the wizard's claim task rather than as a separate destination.
- Consuming a valid verify link writes no audit row: the account is a prospective member's, and the audit log records a person once they are a member.
- Opening a link again that already verified the account shows "Your email is verified. Log in to continue." and starts no session. Unknown or expired tokens render the generic "invalid, expired, or already used" response (enumeration-safe).
- A prospective member whose email is not verified cannot log in. The login failure response is identical to the wrong-password response (enumeration-safe).
- A prospective member who has lost the verification email can also recover through the password reset, which verifies the address when completed.
- A prospective member, verified or not, never appears in member search, on any profile page, or in any admin view.
- A prospective member can request a new verification email by submitting their email address to a resend form. The response is identical regardless of whether an unverified account exists for that address. Resends are rate-limited per normalized email address (safe default).
- Resend submissions are gated by a Cloudflare Turnstile CAPTCHA verified server-side before any DB read; identical UX whether an unverified account exists for the address or not.
- If an email is submitted to the registration form and an account already exists for that address, the web response is identical to a successful new registration and gives no indication that the address is already registered. No verification email is sent; instead an "account already exists" notice is emailed to that address telling the owner how to log in or reset the password from the site, with no link, so the real owner is assisted without the web response revealing account existence.
- A verification email or an "account already exists" notice is sent at most once a minute per address.
- Admins are not involved in verification and have no view of prospective members; the flow is self-service.

### M_Reset_Password

Access: Anyone with an account can request a password reset, whether or not its email has been verified yet.

Story: As a member, I can request a password reset so that I can recover access.

Success Criteria:

- Reset link valid for an Administrator-configurable duration (default: one hour).
- Reset link implemented as a single-use, unguessable token that is invalidated after use or expiration.
- Opening a reset link that is unknown, expired or already used shows a refusal with a way to request a new link, never the password form.
- Password reset responses do not reveal whether an email is registered (enumeration-safe message such as "If an account exists for this email, a password reset link has been sent.").
- The reset link proves the person controls the address, as the verification link does. Completing a reset on an account whose email is not yet verified marks it verified, exactly as opening the verification link would, and logging in afterwards resumes onboarding at the wizard's first outstanding task.
- Completing a reset on a bounced address clears the bounce and turns back on every list it paused, because the link proves the address receives mail.
- Completing a reset does not sign the person in. It sends them to the login page with a notice that the password has been reset, and they log in with the new password, following the OWASP Forgot Password Cheat Sheet's advice not to log the user in automatically.
- Completing a reset ends any wait that too many failed logins had started for the account, on every device, and restarts its count of attempts, so the new password works at once.
- Password reset requests are rate-limited per email address to mitigate abuse (Administrator-configurable threshold and window; safe defaults).
- Password reset submissions are gated by a Cloudflare Turnstile CAPTCHA verified server-side before any DB read; identical UX whether the email is registered or not. The one exception is a repeat of a reset that already landed, recognised before the CAPTCHA because it carries the CAPTCHA token its first submit spent; it changes nothing and shows the first submit's success.
- Once used, old password invalidated.
- Passwords are stored securely using one-way hashing; they are never stored or logged in plaintext.
- passwordVersion field incremented for immediate token invalidation.
- Reset token is single-use and invalidated immediately after successful reset or after expiration.
- Completing it cancels every other unused password reset link for the account.
- Member receives a confirmation email that their password has been changed.
- New password must meet the same security requirements as registration (V_Register_Account).
- A reset accepts any password that meets the requirements, including the one the account already had.
- Reset flow follows the same validation and session security assumptions defined in Global Behaviors and Constraints (sanitization, secure session handling, etc.).

### M_Change_Password

Access: Logged-in members can change their password while authenticated (different from M_Reset_Password which is for forgotten passwords).

Story: As a member, I can change my password while logged in so that I can update my credentials for security reasons.

Success Criteria:

- Change password form requires: current password (for verification), new password, confirm new password.
- System validates that current password is correct before allowing change.
- New password must meet the same security requirements as registration (V_Register_Account).
- System validates that new password matches confirmation field.
- The new password must differ from the current one; the member is told so if it does not.
- On successful password change: passwordVersion field is incremented (invalidates all existing JWT sessions immediately), new password hash replaces old password hash, member receives confirmation email at verified email address, member sees success message.
- Current device stays logged in because the system issues a new session JWT (with updated passwordVersion) immediately after the password change; all other sessions become invalid.
- All other active sessions on other devices are immediately invalidated (due to passwordVersion increment).
- Completing it cancels every other unused password reset link for the account.
- On failure: clear error messages guide the member: "Current password is incorrect" (if current password wrong), "New password does not meet requirements: specific requirements" (if validation fails), "Passwords do not match" (if new and confirm don't match).
- Failed change password attempts are rate-limited per member account to prevent brute-force attacks on current password verification (Administrator-configurable threshold and window; safe defaults).
- All password changes audit-logged with member ID, timestamp (but never log actual passwords).
- Passwords are stored securely using one-way hashing with argon2id; they are never stored or logged in plaintext.

### M_Logout
Access: Anyone logged in, member or prospective member.

Story: As a member, I can log out so that my current session ends and the site no longer treats me as authenticated.

Success Criteria:

- Logout action clears the authentication session cookie and the legacy archive's signed cookies.
- Logging out happens on a POST and there is no GET route that reaches it, so a link on another site cannot log a member out. A page that submitted such a form for the visitor would be the same defect wearing a disguise, because the submission would carry this site's own origin.
- Logging out from a page that needs a login lands on the home page; logging out from a public page stays there.
- After logout, any attempt to access member-only pages redirects to login page.
- Member sees a clear confirmation message that they are logged out.

### M_Delete_Account

Access: Members can request to delete their own account. Notable exception: HoF and BAP members will always be preserved on the site to preserve history. These members will be allowed to delete their accounts for personal and data privacy reasons, but special rules will apply to their names, countries, profile photos and brief bios.

Story: As a member, I can delete my account so that I can leave the platform.

Success Criteria:

- Member can request account deletion from their profile page.
- An account holding the administrator role cannot be deleted until another administrator removes the role, and the deletion page says so.
- System explains the deletion consequences and the grace period before the member's personal details are erased (account enters a grace-period deletion state; Administrator-configurable grace period length).
- After confirmation, the account enters a deleted state and the member cannot log in or use the site again. The state is not a window to return in; it is the interval before the anonymising purge.
- After deletion, member no longer appears in member search results or active member lists. The member row is retained so historical records (past event results, archives, and logs) keep their references intact. The retained row carries the placeholder name “Deleted Member”, which serves referential integrity alone.
- **Person-link reversion:** When a member deletes their account, any historical person links (in event results and other historical surfaces) that were pointing to `/members/:slug` must revert to `/history/:personId`. The `personHref()` helper handles this automatically when `member_id` is cleared or the member row is soft-deleted. HoF and BAP honorees are the exception: their links are never cleared and their profile keeps publishing, so those links stay pointed at `/members/:slug`.
- **Declared-anchor purge:** PII purge clears the member's declared former surnames and declared old emails (see M_Edit_Profile) alongside `members.historical_person_id` and `members.legacy_member_id`. Declared anchors are member-asserted personal data; they do not persist past the member's account.
- **Outbound mail:** the messages the platform sent or queued to the member are erased alongside the rest of their personal data. The recipient address and the message body are cleared and the subject is replaced with a placeholder, while the row itself is kept so the send record stays complete.
- **Mailing-list subscriptions:** PII purge hard-deletes the member's mailing-list subscription rows, bounce and complaint state included, alongside the rest of their personal data.
- Members with HoF or BAP flags receive special treatment during deletion. Admin-configurable soft-delete grace period applies. After this grace period expires: email/phone/passwordHash removed like all members, but displayName and bio fields are always preserved regardless of deletion. Deleted HoF/BAP profiles continue showing: special status badges (HoF or BAP flag), preserved displayName (not changed to "Deleted Member"), preserved country, profile photo and bio text, memberId for referential integrity. Everything else on the profile that only signed-in members could see, contact details, links, gender and city included, stops showing at the deletion request, not at the purge. Historical event results, leadership records, and community contributions remain attributed to these members by preserved displayName. This preserves community history and honors that are meant to be permanent regardless of account status.
- Financial records anonymized after the configured grace period. Transaction IDs retained for a configurable compliance period (default: 7 years).
- Audit log rows are kept for a configurable period (default and minimum: 7 years) and then deleted by a daily job; they name people by member id, and account erasure does not reach a row inside that period.
- Attempts to access the profile of a member in the deletion grace period, other than an HoF or BAP honoree whose profile keeps publishing, answer as a page that does not exist: the standard not-found page for a signed-in viewer and the sign-in page for a signed-out one. This would be an exceptional error case, as links to deleted members should not be shown.
- Media uploaded by the deleted member (photos, videos, and galleries) is deleted immediately and permanently at the deletion request (no soft delete for photo data). The media is gone at the moment of the request and nothing brings it back. An HoF or BAP honoree's profile photo is the exception: it stays with their honor record.
- The member's Community posts in the news feed and their blog posts are deleted immediately and permanently at the deletion request, as their media is. A post that was also mailed to the announce list keeps its broadcast record, with the sender cleared at the purge.
- Member receives email confirmation that the account is deleted, stating that the deletion is permanent, how long their personal details are held before erasure, how long the email address stays reserved, and that anyone who did not ask for this should contact IFPA.
- Member sees a confirmation screen before deletion that asks whether they are sure and states plainly that deletion is permanent, that their photos, videos, galleries, Community posts and blog posts go now, that any recurring donation is cancelled and no further charge is made, that upcoming event registrations are withdrawn, that their personal details are erased within the configured grace period, and that the email address cannot be reused for that long. An HoF or BAP honoree is also told that their honor record (name, country, profile photo, honors, results and bio) stays on the site.
- Member sees a confirmation after deletion stating that the account is deleted, that it cannot be undone from the site, and how long their personal details are held before erasure.
- If the member was the club's only co-leader, the club becomes leaderless, a tolerated state (see the Club Lifecycle section): the club persists, stays listed, and stays joinable by members with Tier 1 benefits, and surfaces on the low-priority "could use a leader" admin list (label "Needs Leader") as an opportunity, not a remediation obligation. If the member was the only event organizer, the event is added to the admin work queue with the "Needs Organizer" label for reassignment.
- Photo deletion from S3 occurs synchronously during the account deletion request. If S3 deletion fails, the deletion request fails and the member account is NOT deleted (transactional consistency: the account is only marked deleted after all photos being deleted are confirmed removed from S3).
- Named gallery records belonging to the deleted member are hard-deleted when the member's photos are deleted. Gallery rows have no downstream referential integrity concerns (they are leaf nodes). Gallery deletion is part of the same atomic operation as photo deletion.

### M_Restore_Account

Not offered. Account deletion is permanent from the member's side: there is no
restore flow, no confirmation screen at sign-in, and no self-service way back.
A member who deletes by mistake asks IFPA outside the platform, and an
administrator decides what to do about it by hand.

The grace period before the anonymising purge is retained for the reasons
DESIGN_DECISIONS gives it, which are administrative rather than member-facing:
it lets an administrator reconcile audits and payments before the personal data
is gone. Members are told how long their details are held, never that the window
is a way to come back.

Two consequences the member-facing copy must state, because the platform enforces
both: a deleted account cannot be signed in to again, and its email address
cannot be used to register again until the purge releases it.

### M_Download_Data

Access: Members can request a download of their own personal data and account records.

Story: As a member, I can download all my personal data as JSON so that I can exercise my data rights (provided by GDPR data privacy rules).

Success Criteria:

- Member can download a personal data export from their own profile page.
- The system generates a JSON export that includes: Member profile data (identity, contact, membership tier, Active Player status, etc.). Payment history associated with the member. Event registrations and participation data. Media metadata uploaded by the member (e.g., file names, timestamps, captions, hashtags). Audit log entries where the member is the actor or the subject (action type and timestamp only).
- Vote data in the export: Indicates which votes the member participated in and relevant metadata (vote title, vote ID, submission timestamp). Does not include raw ballot content, receipt tokens, or receipt token hashes. Members who need to verify a ballot must use the receipt information from their original vote-confirmation email; the system does not store plaintext receipt tokens.
- The data export is delivered as a human-readable JSON file with a documented structure.
- Export contents include: member profile, membership tier and Active Player status, email subscription settings, club memberships/roles, event registrations, uploaded media metadata owned by the member (including hashtags/captions/links), the member's announcements and their published Community posts and blog posts, payment history entries that reference the member, vote participation records (but never vote selections), and audit log entries where the member is the actor or the subject (action type and timestamp only).
- What other people recorded about the member (a flag on their media, an administrator's message or note, a work-queue item, a vouch, the reason given for a grant) is included, with the other person's identity and personal details left out. Mail sent to the member is listed by subject, kind and time, without its body.
- A section cut off at the per-section ceiling is named in the export, so the member knows the file is incomplete.
- Delivery: Member presses a "Download my data" button on their own profile page, and the system builds the JSON file and returns it as a download in the same response. Only the signed-in member can download their own export, and it is built fresh on each request.

### M_Browse_Legacy_Archive

Access: Members can access the read-only legacy content at archive.footbag.org. Visitors cannot access the archive because it contains private member data.

Story: As a member, I can browse the historical archive of the old footbag.org site so that I can access content (especially media) that has not been migrated into the new system.

Success Criteria:

- After logging into the main site, a member can click a clearly labeled "Legacy Archive" link.
- The member is transparently authenticated to the legacy archive and can browse historical content without re-entering credentials.
- Legacy archive access is a member capability: it is granted at main-site login, or at the next session refresh, to a member, never to a prospective member, and expires with the main-site session. The session duration is Administrator-configurable (default: 24 hours, keyed by `jwt_expiry_hours`). No separate archive login exists; the archive edge checks the access the main site granted at sign-in.
- A visitor without valid archive access, whether never signed in, still a prospective member, or with an expired session, sees an access-denied page explaining the archive is for members, with a link to log in on the main site; after logging in, a member can return to the archive; a prospective member can once onboarding is finished.
- The legacy archive is read-only, static HTML content (no DB or JavaScript).
- The archive preserves the historical structure and content of the old footbag.org site as closely as practical (pages, articles, event reports, and media that were mirrored). Notably however, all videos (many of which had old, obsolete video formats) have been converted to .mp4 format, and all images have been converted to .jpg or .gif.
- Archive search is not provided and no new content is added to the archive (it is strictly historical).
- From the member's perspective, the main site is the primary place for new content and participation; the archive is explicitly presented as historical reference only.
- A member whose account is linked to an old footbag.org account sees, on their own profile and only there, a link to their old member profile page in the archive. No page links to another person's old archive page.
- << V2 SCOPE >> Where the archive holds one, the member's own profile also links to their old gallery page.
- A platform page may link a specific archive page where the old content helps a member; every archive link is labelled as for signed-in members.
- Security note: Archive access does not perform the passwordVersion check used by the main site (this check requires a database query unavailable at the CloudFront edge). A password change does not immediately revoke archive access; archive access expires naturally when the JWT expires (up to jwt_expiry_hours, default 24 hours). This is an accepted operational trade-off.

### M_Claim_Legacy_Account

Access: Prospective members, inside the onboarding wizard.

Story: As a prospective member, I can find and confirm my pre-existing identity on the new platform (an old website account, a competition record, or both) so that my historical identity, honors, migrated profile data, competition history, and relevant club affiliations are associated with my real modern account, with the platform doing as much of the discovery work as possible and admin involvement reserved for the cases the platform cannot resolve.

Success Criteria:

- A claim confirmed in the wizard is recorded when the prospective member completes the wizard; until then no one holds the record through them.

This story is the umbrella for the member's claim experience. It is one step of the onboarding wizard, the `legacy_claim` task, and it runs once: matching happens there and nowhere else, and no page outside the wizard carries a claim control (the historical-record pages offer none to any viewer, and the member's profile routes to the administrator request instead). Self-serve claiming ends with onboarding; afterwards only an administrator links records, on the evidence the platform recorded.

Matching evidence:

- Email: the member's verified login email and each old email address they declare, matched against all three addresses an old account carried. An old address is a matching key only: the platform never mails it and never asks the member to prove they can still read it. An address that more than one old account carries after the legacy-data validation matches nothing.
- Name: the member's name, its curated variants and nickname pairs, and each declared former surname, matched against competition records and old accounts alike. A name is compared as its first given name plus its possible surnames, which are every later word: a middle name never blocks a match, and because a middle name is often a maiden name, it can make one. Two names agree when their first given names agree, exactly or as a nickname pair, and they share a possible surname.
- Surname plus date of birth: the member's surname or a declared former surname together with their exact date of birth, matched against old accounts, so an account is found even when the first name on it differs.
- Old member IDs, old usernames and record aliases are not matching keys.

Identity-reconciliation cases covered:

- Case A: Fresh player. No pre-existing record; this story is a no-op.
- Case B: Old website account only. Linking the modern account to a `legacy_members` row applies the blanket annual-to-lifetime tier mapping.
- Case C: Competition record, with or without an old account the pipeline linked to it. Linking the modern account to a `historical_persons` row through its confirmation page.
- Case D: Both, pipeline did not link them. The member claims one in the wizard; an administrator links the other through the identity-link request on their profile after onboarding (see A_Review_Member_Link_Help_Requests).
- Case E: Both, pipeline linked them. Claiming either claims both in one transaction.

What a member may claim:

- The surname rule binds every self-serve claim: one of the member's possible surnames, or a declared former surname, must be among the possible surnames on the old account or the record, and on an account and record the pipeline linked, either side's name is enough. Accents, hyphens, apostrophes and punctuation are folded the same way on both sides before comparing. A matching email alone never suffices. Only an administrator's vetted evidence on an applied link stands in for the rule.
- An old account must be corroborated by the member's own evidence on that account, however the member reaches it, alone or through the competition record linked to it: one of their email addresses matching it, or their date of birth matching it exactly. A name alone never makes such an account claimable, because a name is the easiest thing to assert and the account carries tier standing. An account found only by name is shown without a claim control, with a note that adding the email address used on the old site links it here.
- A competition record with no account behind it is claimable on the name and the surname rule alone, at the weakest evidence strength, with the first-name warning on its confirmation page. Claiming a record that has a linked old account claims that account in the same transaction, tier grant included.
- A record flagged deceased, a record or account held by another member, and anything that would give the member a second old account or a second record are never offered.
- A date of birth the legacy data uses as a placeholder (before 1930, within the last five years, or 1 January) corroborates nothing, on the member's side or the account's.
- City, region and country are filled from an old account or record as one place, only when the member has given none of them.
- A record's public page shows name, country, official honors, results, event links and world records. It shows no contact detail or date of birth, and it is not a member profile.
- The member's recorded family name counts as a surname in full, even when it is one word or a name particle such as Le or Do.

Match confidence:

- Every candidate carries a confidence, set the same way everywhere by how much independent evidence agrees: an email match; the name, exact or a variant; an identical date of birth; and the pipeline's link tying together an account and a record that different evidence reached. Two or more agreeing is a strong match; one email, one date of birth or one exact name is a possible match; a name variant alone is the weakest possible match. Confidence orders the cards, strongest first, sets their wording, and is recorded on the claim. It never blocks a claim and never links anything, and a date of birth or country that disagrees never lowers it.

Cards:

- The claim step shows every candidate the member's evidence reaches as a card showing the display name, country, year of first competition (if available) and how it was found. The card never echoes a matched email or any other anchor value.
- The cards lead the claim step. A claimable card offers one claim control: "This Is Me, Link My History" for an old account, or "Review and Claim These Results" for a competition record, which opens its confirmation page. A candidate the member's verified login email reaches but whose surname differs from theirs says so and offers "This Is Me, I Used the Surname X", which records X as a declared former surname and claims in one step. A candidate reached through a curated name variant, which administrators vet, offers the same one-step claim. A candidate whose surname differs from the member's and that only a declared old email reaches is not shown, because a declared address is never proven and the card would hand over the surname that satisfies the rule; declaring that former surname on the claim step brings it back as an ordinary claimable card. A card has no per-card "not me" answer: a member who claims none of the cards answers the step instead, and passing over a card is the answer that it is not theirs. The step is answered once, while signing up, and its copy tells the member this is their one chance to link.
- A claim is checked on the server when it is confirmed and again inside the transaction that completes onboarding, that the member's own evidence still reaches the target. A forged or stale target is refused at confirmation with the uniform unavailable response; a held target no longer available at completion is not applied, and the member can ask an administrator.
- A confirmed claim is held on the member's own task row. When the prospective member answers the last onboarding task, the completion transaction applies it atomically: writes `members.legacy_member_id` and / or `members.historical_person_id`; marks the legacy row claimed (`claimed_by_member_id` + `claimed_at`); merges allowed profile fields, filling only where the member's own value is empty and taking the curated historical record ahead of the legacy dump wherever both carry a value; fills a blank `first_competition_year`, and replaces the member's year when the claimed competition record shows an older one; writes a single tier grant per the tier-grant mapping in this story; preserves the `legacy_members` row as the permanent archival record. Club affiliations and leadership are confirmed in the wizard's own club task, which asks the member about each candidate club; those answers, with the activity answers and notes, are written in the same completion transaction.
- A claim is race-safe: when two prospective members hold a claim on the same legacy account or the same historical person, completion decides: exactly one is applied, the other held claim is not, and no partial effects (tier grant included) persist.
- A repeated claim (a double click, a back-button re-post) after the claim already landed for this member reports the success it already had, never an "already claimed" refusal.
- Showing the cards records nothing.
- The `legacy_claim` task must be completed before onboarding can finish. It completes in one of three ways: claiming a candidate, stating that they never held an old-site account, or stating that they held one but cannot find it. The last two are separate answers because they are different facts, and a prospective member who did have an account must never be made to assert that they did not in order to finish signing up, nor pushed into claiming a record that is not clearly theirs. A claim completes the task; the platform does not then search for the other source. The two non-claiming answers sit below the cards and record the cards the member passed over. Choosing the cannot-find-it answer also opens one last attempt at the match, once: the date of birth on file may be corrected and a former surname and an old email added, then the search runs again and its cards can be answered there. That attempt never gates completion, which has already happened. The last attempt ends when the wizard is completed.

Tier grant on claim:

- A claim applied at completion writes one `member_tier_grants` row (`reason_code = 'legacy.claim_tier_grant'`) for the standing the legacy account held at cutover, under the IFPA-approved blanket policy that maps each legacy standing to its 2026 equivalent (annual maps to lifetime). The bases are evaluated together in precedence order; the first match sets the tier:
  1. Hall of Fame or Big Add Posse → `tier2`.
  2. Held Tier 2 standing at cutover (lifetime or annual, expired or not) → `tier2`.
  3. Paid Tier 1 Lifetime → `tier1`.
  4. Tier 1 Annual active at cutover (attendance or vouch within 365 days) → `tier1`.
  5. Anything else, including expired Tier 1 Annual and no IFPA history → `tier0`.
- Board / Tier 3 standing is inherited at claim like any other legacy standing. A legacy account listed on the legacy Board of Directors roster at cutover, when that roster is current (it lists the CTO seat), is granted the IFPA Board flag and Tier 3 by the claim when it is applied at completion, per `A_Grant_HoF_BAP_Board_Status`; the bases above set the underlying tier the Board flag reverts to. An administrator maintains board standing after cutover.
- A member is granted on whatever standings their legacy record carries; a record showing only honors is granted on that basis. This is one outcome of the single mapping, not a separate mode. Honors are validated against the public rosters before go-live, so an honor-driven grant never rests on a wrong flag.
- The grant is written once, inside the completion transaction; concurrent claims resolve to exactly one grant, with no partial tier grant persisting.

Declared-anchor entry:

- Within the wizard's claim task, which is the surface for declaring anchors and is reached during onboarding only, the prospective member can declare optional anchors: one or more former surnames and one or more old email addresses. The member's date of birth, a matching anchor, is collected earlier in the required personal-details task, which precedes and gates this claim task; it is not collected here. Anchors are self-asserted; no proof required for the declaration itself. Anchors are always private (member-and-admin only) per M_Edit_Profile. An administrator sees them only once the account is a member.
- When the member declares a new anchor, the platform re-runs candidate matching synchronously within the same wizard task; any resulting cards surface in-screen. Declared anchors are add-only: an anchor that helped a match stays visible to an administrator, and a mistyped one matches nothing. Every addition is audit-logged, in the transaction that completes onboarding.
- The claim step always carries plain prompt copy inviting the member to add a surname they used before or an old email address they used on the old footbag.org, because either helps find their history. Saving an anchor confirms the save and the re-check with a state-independent notice; neither the prompt nor the notice ever states whether a given value matched.

Direct historical-record claim:

- Entry point: the wizard's claim task. A record card carries a claim control opening the confirmation page (`GET /history/:personId/claim`), reachable from that card and nowhere else; the record's own public detail page (`GET /history/:personId`) carries no claim control for any viewer. The confirmation page's Cancel returns to the wizard's claim step, and no administrator surface completes or answers a claim step for anyone. The confirmation proceeds only when the member's evidence still reaches the record under the rules of this story: the surname rule passes, the record is unclaimed and not flagged deceased (`historical_persons.is_deceased = 0`), and any linked old account is corroborated on that account.
- The confirmation page shows the record's country, honor status (HoF / BAP if any), and a first-name warning whenever the member's first name differs from the record's, ignoring case and accents, so a common variant such as Dave for David still shows it; the warning never blocks the claim.
- On confirm, the claim is held. When the prospective member completes the wizard, the system writes `members.historical_person_id`, carries forward `historical_persons`-sourced fields (country, honor flags, induction year, first competition year) under fill-if-empty merge semantics, except that a first competition year older than the member's replaces it, and (in case E) transitively claims the back-linked legacy account, applying the full legacy-account claim effects in the completion transaction, including the tier grant.
- A confirmed honors-bearing direct claim carries the honor forward as part of the single tier mapping. The claim is gated by the identity-link matching rules (the surname rule with the first-name warning on the confirmation page, plus corroboration by email or date of birth wherever the record has a linked old account), and the honor flag is validated a priori against the public rosters, so the grant rests on a matched claim and a correct flag. A wrong claim is reverted through the dispute path in `A_Review_Member_Link_Help_Requests`.
- A record flagged deceased (`historical_persons.is_deceased = 1`) is not self-claimable: the wizard offers no claim control for it and the claim-confirm route (`/history/:personId/claim`) returns the standard non-claimable response, because a living member cannot claim a deceased person's identity as their own account. A member who believes a record was wrongly flagged uses the member-initiated admin help request (`A_Review_Member_Link_Help_Requests`).
- A historical record that is still linked to a deceased member is likewise not open for another member to claim: the deceased member keeps the historical-person link through the contact scrub (the record goes on honoring their contributions), so the record is treated as already held. The wizard offers no claim control for it, and the claim-confirm route answers it as it answers any record another member holds (see Anti-enumeration below); a member who believes the record is genuinely theirs uses the member-initiated admin help request (`A_Review_Member_Link_Help_Requests`).
- A member whose legal name changed between their legacy identity and current account declares the former surname in the wizard's claim task; the claim path then resolves normally. A mismatch the platform cannot resolve through declared anchors routes to the member-initiated admin help request.
- A refusal names the two self-serve remedies, a former surname and an old email address used on the old site, rather than naming an administrator, and never points a prospective member at a surface only members can reach.
- Opening a record records nothing: only an attempted confirmation is recorded, because a member reaches a record by following a link or by clicking a card the platform itself composed. An attempted confirmation that is refused carries the date-of-birth comparison on its audit row and is classified by it: a date that actively contradicts the claim is the only case recorded as evidence against the member, a date that matches reads as a name change, and where the record carries no date nothing is corroborated either way and the row says so.

Conflict prompt when claiming:

- When the prospective member actively navigates to a historical-record claim page (`/history/:personId/claim` or the wizard's claim task surface) and the platform detects that the prospective member's own evidence reaches an already-claimed record under the matching rules of this story, the wizard surfaces an inline "we already have a claim under this name, is one of these you?" prompt. The prompt is reactive (triggered by the prospective member's navigation), not a proactive survey at signup. It names no one who holds the claim and offers no way to write to an administrator; the prospective member answers the step as usual, and once a member they can raise a dispute through the identity-link category of M_Contact_IFPA_Admin.

Anti-enumeration and rate limiting:

- The claim step shows only what the member's own evidence reaches. A record or account their evidence does not reach, and one that is deceased, held or otherwise never offered, is indistinguishable from none, and no message reveals which.
- The one exception: a record another member holds that the member's own evidence reaches is answered as already claimed, naming no one, because the person it reaches may be its rightful owner and needs to know so they can raise a dispute once a member. The remaining risk is that someone who registers under a record's published name can learn that it is held, never by whom.
- Claim confirmations are rate-limited per requesting account, per target record, and per IP address; declared-anchor additions, which name no record, per requesting account. A member may change their date of birth at most three times before onboarding completes, so the date cannot be used to probe old accounts.

Stuck recovery:

- The claim step is the member's one chance to link, and its copy says so. An administrator's link is the rare exception for a case the step genuinely could not serve (a mistake or a gap in the matching), never a route the onboarding copy encourages: the claim step names an administrator exactly once, in a short note at the bottom of the page, telling a member who has tried everything there that they can ask an administrator once they are a member, through the identity-link category of `M_Contact_IFPA_Admin`. No other onboarding or claim page, refusal or completion screen points at an administrator, except the completion page when a held claim could not be applied, because the person is a member by then. Registration never waits on a human: a prospective member can always complete onboarding alone, and the wizard offers no way to write to an administrator, because a prospective member cannot reach the surface an administrator would answer on. Once they are a member the request enters the admin queue per `A_Review_Member_Link_Help_Requests`, where the administrator adjudicates it on the evidence recorded against the attempted claims and holds the tools to apply the link.

Every claim, refused claim, non-claiming answer, anchor addition, dispute and revert is audit-logged with the evidence it rested on and the original-claim audit row identifier where applicable: which keys reached the candidate (an email, with which of the old account's three address slots; the name, exact or variant; surname plus date of birth); the surname basis (the member's current surname, a middle name, or which declared former surname); whether an old account's corroboration was present; the date-of-birth comparison outcome; the country signal; the confidence; how many times the member changed their date of birth during onboarding; and the other candidates shown alongside. Email addresses are recorded only as keyed hashes and declared anchors by identifier; names and dates of birth are never written to the ledger, which erasure cannot reach, and the administrator's review surfaces read them live. A prospective member's rows are held on their claim task and written in the transaction that completes onboarding. A claim records one of three evidence strengths: `currently_controls_modern_email_matching_legacy` when the member's verified login email matches the claimed old account; `declared_anchor_only`, the weakest, for everything else a member claims (a declared old email, a name, a surname with a date of birth); and `admin_vetted_evidence` for a link an administrator applies through the link-help request, naming the approving administrator as the actor on every row the claim writes (the claim, and the tier grant where the claim changes the member's tier). The evidence strength is derived from the live match when the claim is applied at completion. The date of birth is the strongest identity signal the archive holds. Every prospective member supplies one before any matching runs, so the member's side is always present; a record's side is reachable only through a linked old account, and not every old account carries one. An identical date corroborates a match and raises its confidence; a date that does not match simply fails to corroborate, however near it is, and never counts against the member or raises work for an administrator; a record carrying no date settles nothing and is recorded as settling nothing. The administrator's claim-review surfaces render all of this evidence, uncapped, including declines and refused claims, because an administrator adjudicating a doubtful or disputed link needs it in front of them. The ledger entry is what a disputed link is reconstructed from.

### M_Complete_Onboarding_Wizard

Access: Newly verified prospective members reach the wizard immediately after email verification. The wizard is the primary entry point for the onboarding task list managed by `MemberOnboardingService` and the primary cleanup channel for legacy club data.

Story: As a newly verified prospective member, I am routed through outstanding onboarding tasks in fixed order (personal details, legacy account claim, club affiliations) so my required details are on file before any matching runs, my account is bound to my pre-existing identity if any, my club affiliations are confirmed or corrected, the legacy club data I have authority over is cleaned up, and my profile is ready to use.

Success Criteria:

- After email verification, the member lands on the first wizard task without an intermediate landing page.
- The onboarding task rows are created in the same transaction that verifies the email, and each task row completes in the transaction that saves its answer; the effects that reach beyond the member's own account are written when the last task is answered; opening a wizard page only reads them.
- The `legacy_claim` task is **universal** (always rendered): the task shows every candidate the member's own evidence reaches (their verified email, declared anchors, name and date of birth), plus a prompt to declare optional anchors (former surnames, old emails) so the platform can look harder. Brand-new players with no pre-existing identity see the task and resolve it in one motion, by stating that they never held an old-site account; a prospective member who did hold one but cannot find it says that instead, which finishes the task just as completely and opens one last attempt at the match. Returning members whose evidence found nothing see the prompt as an invitation to declare. Card-level UX and the claim mechanics are specified by `M_Claim_Legacy_Account`.
- The `club_affiliations` task is universal (always rendered), like `legacy_claim`. Its content covers Stages 1A, 1B, and the wrap-up landing, whose no-match exit is the explicit no-club answer. The wizard asks Stage 1 club questions only about the member's own mirror-suggested affiliations; a member with no suggested affiliation has no Stage 1 card and lands directly on the wrap-up landing, which states that no legacy club affiliation was found and that clubs can be joined or created from the clubs pages once onboarding is complete.
- On submission, personal details are written to the account via the owning service; a claim or club answer is held on the member's own task row; the row transitions to `completed`.
- `gender`, `first_competition_year`, and `show_competitive_results` are collected as fields within the `personal_details` task. The task is required to become a member and is completed by saving its fields: city, country, and date of birth are required; region is picked from a list, required for the USA and Canada, optional for Australia, and not asked elsewhere; a changed country must be one the picker offers and is stored as that canonical name; gender defaults to `undisclosed`. The same field rules apply on the profile edit form, so nothing the wizard refuses can be stored by editing the profile afterwards: city, region, and country are capped at 64 characters on both, and a first-competition year outside 1972 to the current year is refused on both rather than silently cleared. A city entered entirely in lowercase is stored with each word capitalized; a city containing any capital letter is stored as entered.
- The date-of-birth field carries plain helper copy saying it is used to match the member's old footbag.org records and stays private, never shown publicly. It serves as a private matching anchor and is the strongest one the platform holds: it corroborates a match and separates same-name candidates, reaching a competition record through the old-site account that record is linked to, since the archive itself holds no dates. It is required here so it is on file before any matching runs (posture per DATA_GOVERNANCE), and it never alters an anti-enumeration response.
- The three tasks are answered in order: personal details, then the legacy claim, then club affiliations. The order is enforced on every request, not merely offered, so a task cannot be answered before the one ahead of it has been. This is what keeps the matcher from running before the disambiguation anchors exist: no candidate matching, card claim, direct historical-record claim, or continue-without-linking decision runs until the required personal details (including date of birth) are on file. The legacy claim is answered by a claim or by one of its two non-claiming answers. It also fixes which answer completes signing up, since the last task in the order is always the last one answered.
- Applicability is computed against the claiming member's own account state, not against any historical-persons record the member has claimed. `members.is_deceased` and `historical_persons.is_deceased` are two independent fields: claiming a historical record never propagates the record's deceased flag to the living member's account, and the member runs the wizard normally.
- The `club_affiliations` task is optional to fulfil but not to answer: the member never has to end up in a club, but the task completes only on a recorded explicit answer in the wizard, never on a bare page render. Confirming a club completes it, and so does the explicit no-club answer, which also resolves any still-unanswered suggestion card in the same transaction, so the task can never finish with a card left open, mirroring how the `legacy_claim` attestation resolves open candidate cards. All three tasks therefore complete instead of skipping: `personal_details` by saving its fields, `legacy_claim` by an explicit decision (claiming a record, or one of the two continue-without-linking answers: that they never had an account on the old footbag.org, or that they had one and cannot find it), and `club_affiliations` by a confirmed club affiliation or the no-club answer. An account is pending until all three are answered, and a prospective member holds a session but no member authorization: every member, club, and admin capability routes them to their next outstanding task, and they reach only public browse as an anonymous visitor sees it, the wizard and its claim affordances, and logout. A prospective member has no profile page for any viewer and does not appear in member search. Every task completes only when the prospective member clicks an answer inside the wizard; no administrator action, import, or other path completes a step on their behalf. A prospective member cannot contact an administrator, and no administrator surface shows, counts, or acts on one. Everything the wizard asks that reaches beyond the prospective member's own account (a claimed old account or competition record, club affiliations, club leadership, club activity answers and notes) is recorded together when they complete the wizard; until then no record is held by them and no club counts them. A prospective member's account left unfinished for 90 days (configurable) is deleted by a daily cleanup.
- Resume needs no separate affordance: a prospective member has no profile page to carry one, so any request they make to a member capability routes them to their lowest-position outstanding task, which is the same task UI used at registration (identical service contract regardless of entry point). Every answer is given inside the wizard task itself. The transition that answers the last task writes the one-time membership-completion row.

Club-affiliation task acceptance criteria:

- When mirror-derived club affiliation, leadership, or candidate suggestions exist for the member, the `club_affiliations` task presents them.
- Each suggestion shows the club name, city, country, and the member's inferred role (contact, member, leader, co-leader).
- Stage 1A (listed contact) and Stage 1B (affiliated but not listed contact) present two orthogonal questions per card, each in its own clearly-labeled fieldset: (1) membership confirmation, asked as "Were you a member of {clubName}?" with Yes / No options, and (2) activity signal, asked as "Is {clubName} still active?" with Still active / Not active anymore options. Both answers are required; either may be answered first. The card submits via a dedicated "Save answers" button rendered once, below both questions, so the member reaches the action having already read what it submits. The wizard carries no outward links, so a member never leaves it to research a suggestion, and a member who returns later is routed to the first un-signaled card. Yes with Still active makes the person a member of the club. Yes with Not active anymore makes them a member of nothing, gives no leadership and creates no club. The activity question also feeds the `crowdsource_club_viability` predicate (see `A_Periodic_Club_Cleanup`). Co-leaders edit club content directly (`CL_Edit_Club`); other members report inaccuracies to a co-leader out of band.
- When several suggestions plausibly describe the same membership, the wizard groups them on one disambiguation card that resolves which club, if any, the member belonged to. The club the member confirms there then presents its standard card, so its activity signal is still collected; clubs declined on the grouped card record no activity evidence.
- The wizard does not offer in-wizard club search. After every Stage 1 card resolves, the task completes if a club affiliation was confirmed during the run; otherwise it advances to the wrap-up landing. The wizard never creates a `clubs` row except by promoting a confirmed candidate.
- Per-card answers are saved at once on the member's own task row; on resume, the task re-renders only the cards with no signal recorded yet, starting at the first. The no-club answer is offered only on the wrap-up landing, where no card is left open, so a member with a suggestion answers it on its own card and every answer carries an activity signal; the answer still resolves any remaining un-signaled card in the same transaction.
- Bootstrap leadership candidates carry a strong / weak / none classification derived at read time from structural signals recorded per (member, club): `listed_contact` (the legacy club page names the person as contact), `affiliation` (a legacy person-club affiliation row links them), `hosting` (the club hosted IFPA-registered events during the person's active competitive years), `roster` (the legacy member roster lists the person), and `mirror_text` (the club page narrative mentions the person by name or known alias). Strong requires `(listed_contact AND affiliation)` or `(hosting AND roster)` or `(listed_contact AND hosting)`; weak is any structural signal set that satisfies no strong gate; none is zero structural signals. Context modifiers (`tier_signal`, `recent_activity`, `geographic_alignment`) display alongside the signals but never change the classification. The classification is display-only: it labels the candidate badge and audit metadata and never gates promotion.
- Confirmed (or corrected) leadership is recorded when the prospective member completes the wizard: only then does it promote the bootstrap row (if any) into a live `club_leaders` co-leader row, because only a member can lead a club. Co-leaders are a flat equal set, capped at five per club; a member co-leads at most three clubs, so a prospective member who already co-leads three other clubs is affiliated to this club but not made a co-leader. Cap-hit or already-co-leading claims still affiliate the member but insert no `club_leaders` row. A co-leader is always a current member of the club, so a prospective member already holding three other current clubs is made neither: the claim is recorded as a former membership, and the card says so rather than reporting the club added. Leading takes Tier 1 benefits held before the claim. Confirming an old club is not a first-time join and grants no Active Player period, so a Tier 0 member without a current Active Player period becomes a club member and not a co-leader. A prospective member whose email is hidden and who does not agree to show it to members becomes a club member and not a co-leader. A successful claim of an inactive club returns the club to `'active'` in the same transaction, audit-logged as a revival. Archiving is final, so an archived club's leadership is never offered or claimed.
- Completing the wizard creates, for each club confirmed as still active, a new `member_club_affiliations` row with `source='legacy_claim'`. A member may hold at most three current club affiliations, exactly one of them primary; the first confirmed club is primary and each later one is secondary. When the prospective member has already confirmed three clubs as current, the cap is hit: no `member_club_affiliations` row is written, and the confirmed Yes is recorded as former membership (the legacy affiliation row resolves `'former_only'`, keeping the answer and its activity signal), so the card resolves and never blocks completing the task. The card surfaces a cap message ("You are at the three current-club limit; this club is recorded as a former membership"). A member who wants this club current instead swaps affiliations themselves through the explicit `M_Join_Club` / `M_Leave_Club` surface after onboarding.
- The wizard carries no path to `M_Join_Club` or `M_Create_Club` and no outward links at all: joining and creating clubs are member capabilities, fenced until onboarding completes, so the wizard never links a prospective member to an action they cannot yet take. A prospective member who navigates away on their own leaves the task `pending`; unsignaled cards remain unsignaled, signaled cards retain their signals, and their next request to any member capability returns them to the first un-signaled card.
- Club cards derive from the member's whole claimed identity, not one anchor of it: a suggestion anchored on the member's historical record surfaces even when they hold no old-site account, so a member who claims a competition record still resolves that record's club data. The claimed identity includes a claim held in the wizard. A card is the member's own only when an anchor on the row matches the member's own anchor of the same kind, or the anchor the held claim would give them.
- One club, one question: while a leadership card for a club is open, the membership suggestion for that same club is not also shown. Confirming leadership answers the relationship and collects the club's activity signal, and the membership suggestion no longer shows; its status becomes superseded when the wizard is completed; declining leadership leaves it pending, so the membership question then surfaces on its own card.
- The wrap-up landing renders no join, create, or browse action: it explains that joining or creating a club happens from the clubs pages once onboarding is complete. The tier requirement for creating a club is `M_Create_Club`'s own and is enforced there, not previewed in the wizard.
- At the end of the `club_affiliations` task, if no club affiliation was confirmed during the wizard run, the wizard's final screen displays the wrap-up landing described above, whose single completing action is the explicit no-club answer, which completes the task with no affiliation. Rendering the landing completes nothing; the member must answer. A member who wants a club joins or creates one from the clubs pages after onboarding.
- The `club_affiliations` task is `pending` while cards remain unsignaled or the landing awaits its answer, and a prospective member returning to the site is routed to the first un-signaled card; it is `completed` by a confirmed affiliation or by the no-club answer.
- Promotion of onboarding-visible or dormant candidates to live `clubs` rows happens when the prospective member completes the wizard, for each candidate they confirmed as still active.
- When a confirmed old club may be one already listed, the same card asks whether they are the same club. "Same" records the member in the listed club. Otherwise the old club becomes its own club where its name and hashtag allow; where they do not, sign-up continues and the member's answer is applied when an administrator settles the two records.
- All outcomes (current, former, rejected, historical, reported-inactive) are held on the member's own task row so the member is not repeatedly prompted, and are written as records when the wizard is completed.
- Alongside the two fixed answers, the club step invites one optional free-text note: on the member's last club card, asking what else they know about that club or any club in their area, and on the wrap-up landing, asking what they know about clubs in their area, so a member with no suggested club can still contribute local knowledge. It is asked once per member and never required. Notes are held with the answers and recorded in `club_insight_notes` when the wizard is completed, keyed to the club, to the candidate when no live club exists yet, or to neither when the note concerns the member's area. They are evidence for `A_Periodic_Club_Cleanup` and render on that admin surface only.
- Wizard activity signals are held and, when the wizard is completed, recorded as structured rows in `club_viability_signals`; membership confirmations and rejections are written then as `legacy_person_club_affiliations` and bootstrap-row status transitions. The onboarding wizard is the only surface that collects activity signals. A club page carries one feedback affordance, a member's report that the club is no longer active (`M_Report_Inactive_Club`), which is recorded apart from activity signals and reaches an administrator only through its own cleanup-queue item. Activity signals feed the `crowdsource_club_viability` predicate in `A_Periodic_Club_Cleanup`, counted one signal per member (a member's latest signal for a club supersedes their earlier ones), combined with legacy classification and operational state; the cleanup queue lists the clubs whose own record leaves nothing to decide, which the rules make inactive when an admin presses "Apply the rules", and surfaces for review only the clubs whose record contradicts the member who reported them inactive.
- Junk candidates are never shown in any stage, and neither are candidates an admin has archived: archiving is a terminal decision, so a card must never offer one back to a registrant.

Personal details field acceptance criteria:

- `first_competition_year`: collected as a field within the `personal_details` task alongside city, region, country, and date of birth. When a held claim of an HP record is applied at completion, it takes the earliest year that record shows if the member's value is empty or later than that year; otherwise it is left as entered. The value is editable later via M_Edit_Profile.
- `show_competitive_results`: collected as a checkbox within the `personal_details` task. Default on. The toggle is editable later via M_Edit_Profile.
- `gender` (competition eligibility): collected as a Male / Female / Prefer-not-to-say field within the `personal_details` task, alongside date of birth, stored as `male` / `female` / `undisclosed` and defaulting to `undisclosed`. Owner-and-admin by default; a member may later opt in (via M_Edit_Profile) to show it to signed-in members on the profile, in member search, and on club rosters. Used only for gender-based division eligibility. The value and its visibility are editable later via M_Edit_Profile.

## 3.2 Profile Management

### M_Edit_Profile

Access: Members can edit their own profile information, subject to validation rules.

Story: As a member, I can view and edit my profile (bio, avatar, contact prefs, competition history, external URLs) so that others see accurate info.

Success Criteria:

- Member profile creation and editing (photo, bio, contact preferences).
- Avatar upload: JPEG or PNG up to 5 MB, with the same size limits as M_Upload_Photo (at least 200×200, at most 16.8 megapixels (4096×4096 pixels)) and an aspect within 4:1, since an avatar is cropped square. The photo is saved with the rest of the profile by the one Save. A rejected image, or one that cannot be processed because the photo service is down or busy, saves nothing and re-renders the profile-edit form with a clear inline error and everything the member typed.
- A biography is at most 1,000 characters. A longer one brought over from an old account stands until the member changes it.
- **Name display:** Display name is set at registration and the member cannot change it. The surname constraint is enforced at registration: the display name must end with the member's recorded family name. Contact IFPA admin for corrections.
- **Date of birth:** editable, entered as three labelled parts (day, a month chosen by name, and a four-digit year). It is owner-and-admin private and never appears on any other surface. It is editable because it is the private matching anchor that ties a member to their old footbag.org account and their competition records, so a member who registered with a wrong one must be able to put it right. A change is audit-logged, naming the field but never the value, and raises nothing for an administrator: the member owns this field, so putting it right is an ordinary profile edit.
- City and country are mandatory fields; phone is optional.
- **Contact fields and per-field visibility:** `phone` and `whatsapp` are optional, both editable here (`whatsapp` format-validated, rendered as a chat link). Each contact field (contact email, phone, WhatsApp) has its own visibility toggle, default off. When toggled on, the field is shown to authenticated members only (Sensitivity 2), never on public surfaces. A member agrees to show their contact email to authenticated members before taking a club co-leader or event organizer role, and its toggle is locked on while they co-lead a club or organize an event that is not over (its last day has not passed and it is not canceled) (see DATA_GOVERNANCE §3). Changes are audit-logged.
- **Gender (competition eligibility):** editable (Male / Female / Prefer not to say; stored `male` / `female` / `undisclosed`). Owner-and-admin by default; a member may opt in via a "Show my gender on my public profile" toggle (default off) to make it visible to signed-in members on the member profile, in member search, and on club rosters. Only Male / Female render when opted in (Prefer not to say stays hidden), and it is never shown to an unauthenticated visitor. Used only for gender-based division eligibility (see M_Register_For_Event). The value and the visibility toggle are both editable here; changes are audit-logged.
- **Discoverable in member search** (`searchable`, default on): a self-service toggle labeled "Allow other members to find me in member search." When off, the member and any historical record they claimed are excluded from `M_Search_Members` results (the member by the `members_searchable` view), but their profile remains reachable by direct link and they still appear to club co-members on rosters; the toggle governs search inclusion only. Changes are audit-logged.
- **Competition history fields:**
  - `first_competition_year` (optional): editable integer field. Shown as "Competing since {year}" on profile. Leave blank to hide (opt-out by clearing). A claim of a competition record sets it to the earliest year that record shows when the member gave none or gave a later one; the member can change it afterwards, and their change stands.
  - `show_first_competition_year` (default on): a "Show first competition year on my public profile" checkbox that hides the "Competing since" line without deleting the year.
  - `show_competitive_results` (default on): toggle controlling whether competition results appear on the member's public profile. The member's own profile view always shows their results regardless of toggle state.
  - These toggles hide the year and the results from the profile only; published results stay on event and history pages, so their labels and help text say what is hidden from the profile and never that anything is removed.
- **Declared identity anchors (always private; declared in the onboarding wizard's legacy-claim task, shown here read-only and not edited inline):**
  - `former_surnames` (optional, multi-valued): zero or more surnames the member previously used (e.g. before marriage). Participates in legacy-claim matching alongside the current real-name surname. Never displayed on public surfaces, member search, or any cross-member listing. Visible only to the member and to admin. An administrator sees them only once the account is a member.
  - Declared old emails (optional, multi-valued): email addresses the member previously controlled. Participate in legacy-claim matching against every email a legacy account carried (the primary `legacy_email` plus up to two secondary addresses). A declared address is a matching key only; the platform never mails it. Never displayed on public surfaces. Visible only to the member and to admin. An administrator sees them only once the account is a member.
  - Declared anchors are cleared along with claim back-links during PII purge (see M_Delete_Account).
- Member search is authenticated members only, never public. Search results show display name and country, the name on the member's competition record when only that name matched, plus gender when the member has opted in to gender visibility; email and contact fields are never exposed in search results.
- Public visibility (visible to all including visitors): Events list, news feed, media galleries.
- Members-only visibility (visible to logged-in members): Member profiles (a Hall of Fame or Big Add Posse honoree's is also open to visitors, `M_View_Profile`), club rosters, event participant lists, member search results.
- Private visibility (visible only to owner or admins): contact email, phone, and WhatsApp (each unless the member opts that field in to authenticated-member visibility, or, for the email, agreed to show it before taking a co-leader or organizer role), payment history, audit records.
- Membership tier badges and current Active Player badges visible to logged-in members on: profiles, club rosters, event participant lists, search results, media author info.
- Membership tier badges and Active Player badges NOT visible to anonymous visitors.
- External URLs on profiles (maximum 3) are validated before publication and presented safely (e.g., clearly labeled and protected against malicious links).
- Key actions are recorded in the audit log.
- Member profile will automatically show club affiliation, media galleries, and links to event results, if participated.
- Display names are constrained to prevent homograph attacks (for example: no mixed scripts or invisible characters, and the name length limits set in `V_Register_Account`).

### M_Contact_IFPA_Admin

Access: Authenticated members can submit a structured contact request to the IFPA administrator for issues the self-service tools do not handle (display-name corrections, profile-URL corrections, tier-status questions, identity-link disputes, anything else that requires admin action). A prospective member cannot reach this form, and no other channel to an administrator exists for them (link-help requests and disputes are raised here).

Story: As a member, I can submit a structured contact request to the IFPA administrator from my profile edit page so that I can resolve account issues without leaving the platform and so the administrator sees my request alongside other admin work.

Success Criteria:

- The form is available to members only; a prospective member is routed to their next outstanding onboarding task.
- The profile edit page surfaces a "Contact IFPA admin" link next to the read-only identity block, and the member's dashboard lists the same link in its Account section.
- The link opens a slug-scoped owner-only form (`/members/:slug/contact-admin`) with: a category dropdown (Display name correction, Profile URL correction, Club hashtag correction, Question about my membership, Linking my old footbag.org account or past results, Content that breaks the community standards, Other), a free-text message textarea (required, up to 2000 characters), and a submit button.
- << V2 SCOPE >> The dropdown gains Group creation request and Vote creation request, shipping with native groups and with voting respectively; each is answered through `A_Create_Group` or `A_Create_Vote`.
- The Content that breaks the community standards category is how a member reports a profile, club, event, caption, gallery name or other text on the site that breaks the Community Standards (`V_View_Community_Standards`); media has its own flag (`M_Flag_Media`), and a member without Tier 1 benefits, who has no flag, reports a photo or video through this category. The member names the page and what is wrong. The administrator acts through the admin correction or clearing action that reaches that content, and the resolution reply tells the member the outcome. It reaches the work queue as a content report in the moderation topic; every other category is a contact request in the membership topic.
- The Tier-status question category covers a member's report that a held Hall of Fame or Big Add Posse honor, or a membership tier, is not reflected on their account (the case of an honoree with no claimable legacy or historical record). The admin resolves it through the honor grant in `A_Grant_HoF_BAP_Board_Status` (which auto-grants Tier 2) or a tier correction. The form routes the request for admin review and never lets a member self-assert an honor or tier.
- On submit, the member sees a confirmation banner: "Your request has been sent to IFPA's volunteer administrators. We will reply by email, usually within a few days."
- Submitting writes one `work_queue_items` row with `task_type='member_contact_request'` (`content_report` for the Content that breaks the community standards category), `entity_type='member'`, `entity_id=<requesting_member_id>`, `status='open'`, `reason_text=<category-label>: <first 200 chars of message>` (operational summary), and `detail_text=<full message body>` (the admin reads the whole request from this purgeable column).
- Submitting writes no `audit_entries` row: the work-queue row is the record of the request. The full message body is held in its purgeable `detail_text` column (cleared on account erasure), keeping member-authored free text out of the append-only audit ledger.
- The old account or competition-record link category is the one exception to the work-queue row above, because an administrator answers it by applying a link rather than by writing back. It raises the link-help item instead (`task_type='member_link_help_request'`) and is governed by that workflow's own limits: one open request per member, a re-submission replacing the payload on the row already on file rather than stacking a second, and its own per-member rate limit. Whether the request is a conflict dispute is detected from the records at submission, never declared on the form, so the records an administrator's later revert is bound to are the ones the platform saw. Everything else about the submission is unchanged: the same form, the same confirmation banner, the same free text held in a purgeable column and kept out of the audit ledger.
- A member can hold at most 3 open requests at a time, counted across every request the member raised themselves, whichever queue answers it, and freed as each one is answered. Work the platform raised about a member never counts toward it: those items are not theirs to clear, so counting them would let a run of system-raised tasks silence someone who has asked for nothing. A 4th submission returns HTTP 429 with a clear error message that points to the member's open requests. The one submission the cap does not refuse is a second identity-link request from a member who already has one open, because it replaces the payload on that row rather than opening another; refusing it would strand a member at the cap who came back to correct the very request an administrator most needs to understand.
- Anonymous visitors do not see this form. The visitor-facing contact path remains the `admin@footbag.org` address surfaced on `/legal`.
- The form is not exposed on any other member's profile: slug mismatch returns 404 (anti-enumeration), matching the owner-only-slug pattern used elsewhere.
- HTML, unicode, and other adversarial input in the message body is cleaned like every other member request, held in the purgeable `work_queue_items.detail_text` operational copy, and escaped when rendered on the admin queue view. The templated resolution email does not echo the member's message back.

### M_Report_Website_Problem

Access: Members can report a website problem: a bug, a technical fault or unexpected behaviour on footbag.org. A signed-out visitor following a link to the form is sent to log in and returned to the form; a prospective member is routed to their next outstanding onboarding task.

Story: As a member, I can report a problem with the website to IFPA's volunteer administrators, with enough detail for them to reproduce it, so that it gets investigated and fixed.

Success Criteria:

- The form lives at `/report-problem`. Every page's footer carries a "Report a Problem" link to it, and the Contact Admin form (`M_Contact_IFPA_Admin`) links to it; both open the same form.
- A link from the footer carries the page the member was on, and the form prefills the affected page address with it. The member can edit or clear it. Only an address on this site is prefilled.
- The form explains that the site is run by volunteers and asks for courtesy and detail, and shows the shared volunteer notice above its submit button.
- Fields: a problem summary (required, up to 2000 characters), the affected page address (optional, up to 500), the exact error message (optional, up to 2000) and the steps to reproduce it (optional, up to 4000). The steps hint says the field may be left blank when the problem cannot be repeated or only affects the member's own account, and asks a member reporting for someone else to name that member.
- The form shows the member's login email, says a confirmation will be sent there, and says an administrator can correct it.
- Submitting writes one `work_queue_items` row with `task_type='website_problem_report'`, `entity_type='member'`, `entity_id=<reporting_member_id>`, `status='open'`, `reason_text=Website problem: <first 200 chars of the summary>`, and `detail_text` holding every field the member entered plus the browser's own description of itself (its user-agent string). It writes no `audit_entries` row, and the browser description is never written to the audit ledger or the logs. Account erasure and the deceased contact scrub redact the row's free text with the other member requests.
- The report counts toward the member's limit of open requests (`M_Contact_IFPA_Admin`). Submitting the same report again while the first is open returns the item already on file rather than opening a second, and the page's double-submit guard applies.
- On submit the member sees a confirmation banner and is sent a confirmation email that does not echo the report back. A failed submission redisplays the form with everything the member entered.
- HTML, unicode, and other adversarial input is cleaned like every other member request, held in the purgeable `detail_text`, and escaped when rendered on the admin queue view.

### M_Search_Members

Access: Members can search for other members within the visibility and privacy rules.

Story: As a member, I want to search for other members by name so that I can find and connect with other players in the community.

Success Criteria:

- Search by Display Name.
- Support substring matching (e.g., "foot" matches "Jane Footbag").
- Minimum 2-character query length; maximum 20 results per page.
- Members may opt out via `searchable: false` profile flag. `searchable` means eligible for authenticated member lookup only; it does not mean publicly discoverable or contactable. Members set this via the "Discoverable in member search" toggle in M_Edit_Profile.
- Search results exclude: (a) members with `searchable: false`, (b) members in the deletion grace period (account deleted but not yet purged), (c) deceased members, and (d) prospective members. Alongside the members it returns, the search also returns matching canonical historical-person records that have a page, except one claimed by a member with `searchable: false`, each marked as historical and linking to its public history page rather than to a member profile, so a member searching for someone who competed before the platform existed finds the historical record. A record claimed by a member the search can return is listed as that member instead, under their current display name, with "Results under the name: {historical name}" beside it when only that name matched. A historical result carries only the name, country, honors and that link; it does not make the person a member, a searchable current member, or contactable.
- Broad queries return a capped result set with a "refine your query" prompt; no exhaustive browse-all or full pagination.
- This is the only member search feature, and every form where a member or an organizer chooses a member by name finds only the members it finds, apart from a doubles partner who has named them or whom the entry already holds; an administrator's lookup finds every member (`A_Override_Member_Data`). Member search is authenticated-only and deliberately narrowing; not a member directory.

### M_View_Dashboard

Access: An authenticated member sees their own dashboard on their own profile page. It is owner-only and slug-scoped, matching the owner-only-slug pattern used elsewhere; another member's profile never shows it.

Story: As a member, I see everything the platform is waiting on me for in one unmissable place the moment I log in, so that a request, a deadline, or an expiring standing is something I am shown rather than something I have to remember to go looking for.

Success Criteria:

- Signing in lands the member on their own profile page, which serves as their dashboard. A prospective member lands on their next outstanding onboarding task instead.
- When the platform is waiting on the member for anything, the dashboard renders an action block above the profile content, styled so it cannot be missed. Each entry shows a short imperative headline, an optional single line of detail, and the options that resolve it.
- Every action item carries one of two urgency levels, set by the part of the platform that owns the obligation because only that part knows its deadline: needs attention now, or pending. Needs-attention-now items lead the action block; pending items follow in a quieter list beneath.
- While the member holds any needs-attention-now item, every other member-facing page carries one compact banner line linking back to the dashboard. A member holding only pending items sees the dashboard block and no banner.
- The action block is advisory: the member keeps full use of the site while an item is outstanding, and the item stays until it is resolved.
- With nothing outstanding, the action block and the banner render nothing (no empty-state panel, no "all caught up" message), and the dashboard is the member's profile as usual.
- The action block and the banner carry only non-private content: a headline, an optional detail line, and the options. Private content, including an administrator's message body, is read on the owner-only surface the item links to.
- Ordering is needs-attention-now before pending, then soonest deadline first, then a stable order among items with no deadline.
- Every item resolves in exactly one of two ways, and its options follow from which one it is.
- **Resolved by acting.** Each option does what the item asks for, or leads to where it can be arranged, and there is usually one. The item clears when the underlying record changes, with no separate dismissal step: an unanswered administrator message, "Answer" (`A_Message_Member`); an event the member organizes that has ended and still owes its results, "Upload results" or, for an unsanctioned event with no results uploaded, "Event Not Held" (`EO_Upload_Results`), or, when sanctioned, its summary, "Send the event summary", or "Manage Event" for an organizer without Tier 2 or Tier 3 benefits, who cannot send it (`EO_Request_Sanction`); routine music missing on a registration before its upload deadline, "Upload music" (`M_Upload_Routine_Music`); a membership purchase whose card was declined and whose checkout then closed unpaid, "Try again" (`M_Purchase_Tier_1`, `M_Purchase_Tier_2`); an approved Hall of Fame nomination with no affidavit while the nomination window is open, "Submit affidavit" (`M_Submit_HoF_Affidavit`).
- **Resolved by acting, or by time.** Active Player status approaching or past expiry appears from the first reminder offset through 30 days past the expiry date, pending while the status still stands and needs-attention-now once it has lapsed (`M_Active_Player_Expiry`). It offers the two routes back the member can take for themselves: an upgrade naming both paid tiers, which removes the dependence on the status altogether and points at the membership block that sells them, and the events list, since attendance earns the status again. A vouch is the third route the rules allow and is stated on the item's detail line rather than offered as a control, because a Tier 2 or Tier 3 member gives a vouch and it is not this member's action to take. The one-time club-join grant is not offered, because it reaches only a member who has never previously been an Active Player and every member this item can appear for already has been. A recurring donation whose charge failed stays pending, offers "View your recurring donation" on the payment-history page, and clears when Stripe collects or cancels, since retries run on Stripe's dunning schedule (`M_Donate`).
- An open vote the member is eligible for and has not cast appears as a pending item with a "Vote" option (`M_Vote`). It never escalates to needs-attention-now and carries no decline option, so the platform creates no record of a member's abstention; it clears when the member votes or the vote closes.
- An event that has ended and still owes its results, or its summary when sanctioned, raises one item for each of that event's organizers, and the item clears when nothing is owed (`EO_Upload_Results`, `EO_Request_Sanction`).
- Actions the member takes from the dashboard are audit-logged by the stories that own them.
- Each obligation keeps whatever reminder email its own story specifies; appearing on the dashboard changes no email behaviour.

### M_View_Profile

Access: Members can view other members' profiles according to each profile's visibility settings. Hall of Fame and Big Add Posse honorees are the one exception: an anonymous visitor can open an honoree's profile and sees the honor record only (display name, country, avatar, bio unless it holds a contact detail, honor badges, the historical competition name, and the member-controlled competing-since year and competition results), with everything else member-only as on any other profile.

Story: As a member, I can view member profiles so that I learn about other members or see how my own profile appears to others.

Success Criteria:

- A prospective member has no profile page for any viewer: not for a member, not for an administrator, not for an anonymous visitor even if the account carries an honor.
- Member can view any member profile (own or others).
- Profile displays: photo, display name, city, country, bio, tier badge, external URLs, club affiliation (if any), and gender when the member has opted in to gender visibility (shown to signed-in members only).
- **Historical name:** When a member has a linked historical person whose name differs from the member's current display name, the historical name is shown among the profile's identifying facts, below its header (e.g., "Competition record: {historical name}"); on the member's own profile page those facts open the Identity & History section instead.
- **Claimed historical record:** Opening the public history page of a historical person a member has claimed lands on that member's profile when the viewer can open it, so one person has one page; a visitor stays on the history page of an ordinary member, which names no account. The redirect is temporary, because a claim can be undone. Until the claiming account is a member the history page stays as it is and names no account.
- **Merged historical record:** The history page address of a record merged into another player leads to that player's page by permanent redirect, so an old link still reaches the person.
- **Competition history:** If `first_competition_year` is set and `show_first_competition_year` is on, display "Competing since {year}" on the profile. If `show_competitive_results` is on (or the viewer is the profile owner), display the member's competition results section. Results section includes the caveat text: "Published event results only. Historical records may be incomplete."
- Email address shown only if: (viewer is profile owner) OR (profile owner opted in to email visibility).
- Membership tier badges and current Active Player badges visible to logged-in members only on profiles, club rosters, event participant lists, search results, media author info. Honor badges such as Hall of Fame (HoF), Big Add Posse (BAP), and Board Member are visible to all users (including visitors) wherever the member appears.
- Profile shows the member's galleries as cards with cover images.
- When viewing own profile: link to edit profile, clear indication of current membership tier and Active Player status with expiry date (if applicable).
- When viewing other profile: no access to private information (payment history, audit logs).

## 3.3 Club Membership

### M_Join_Club

Access: Members can join up to three clubs.

Story: As a member, I can join a club so that I appear on its roster.

Success Criteria:

- A member may hold at most three current club memberships, exactly one of them primary. The first club joined is primary; each later one is secondary. Joining another club does not affect the clubs already held. Attempting to join a fourth current club is blocked with a clear message directing the member to leave an existing club first.
- Club roster retrieved by aggregating members (never prospective members) where clubId matches.
- Club member roster visible to all logged-in members (not visitors).
- In place of the Join control, a club page tells a visitor they must be an IFPA member to join, with a log-in link that returns them to the club page and a link to create a free account; a signed-in registrant still onboarding is pointed to finish onboarding. The same pointer replaces the log-in link that gates the club's member list, and until onboarding is complete the site header shows Finish Onboarding in place of the member's name.
- Roster shows member display name, membership tier badge, current Active Player badge where applicable, any special flags (HoF, BAP, Board), and city/country.
- Roster links each member's name to their profile and shows no member email address.
- Joining sends an email notification to the member, and all current co-leaders. The co-leaders' email asks them to tell an IFPA admin when they do not know the new member or the name does not look like a real full name, and says how: from their own profile, choose Edit Profile, use the Contact IFPA admin link and choose the topic Other.
- A member without Tier 1 benefits cannot join a club that has no current co-leader. In place of the Join control the club page tells them why and names every way through, linked where the site has a page: upgrade their membership, attend an event listed on the site, ask a Tier 2 or Tier 3 member to vouch for them, or ask a member with Tier 1 benefits to volunteer as the club's co-leader; a member below the three-club limit is also told they can join any club that has a co-leader. A join attempt anyway is refused with nothing written.
- When joining a club, the member sees the club's current description and external URL. Co-leaders edit these directly via `CL_Edit_Club`; other members report inaccuracies to a co-leader out of band (a co-leader's contact email is visible to authenticated members). Club content has no in-app suggestion or review queue. A member who believes the club no longer exists reports that from the club page (`M_Report_Inactive_Club`), and the report reaches administrators through the club cleanup queue.
- If the joining member is Tier 0 and has never previously been an Active Player, the first IFPA club join grants one 730-day Active Player period.
- The one-time club-join Active Player grant does not change membership tier.
- Joining additional clubs does not grant additional Active Player periods.
- The club-join Active Player grant is audit-logged with member ID, club ID, grant date, old Active Player expiry if any, new Active Player expiry, and reason `club_join_one_time_active_player_grant`.

### M_Leave_Club

Access: Members can leave a club they belong to.

Story: As a member, I can leave a current club to be removed from the roster.

Success Criteria:

- Leaving sets `member_club_affiliations.is_current=0` and `is_primary=0` for the member-club pair.
- A member who holds any current club affiliation holds exactly one primary. If leaving the primary club leaves one or more current affiliations, the one the member joined earliest becomes primary in the same transaction; the member can change it with Make Primary. A member holding two or more current affiliations makes any one of them primary through the Make Primary control beside that club, and the site never moves a primary the member holds.
- A member who is the club's only co-leader is warned before leaving ("You are the only co-leader; the club will have no member-visible contact until someone steps up") and may proceed. Leaving as the last co-leader leaves the club leaderless, a tolerated state per the Club Lifecycle section, not blocked.
- Leaving a club where the member also held a `club_leaders` row removes that co-leader row in the same transaction.
- Leaving sends an email notification to the leaving member and to all current co-leaders.
- The leave action is audit-logged with actor identity, club id, before and after affiliation state, and timestamp.

### M_View_Club

Access: Members can view full club details and rosters. Visitors see only public club information.

Story: As a member, I can view club details and member roster so that I learn about clubs and see who belongs. Also I can find the contact information of the club's co-leaders.

Success Criteria:

- Club page displays: club name, description, city, country, external URL (if provided), standardized hashtag, and its cover photo when it has one. To authenticated members it also shows each co-leader's contact email (and that co-leader's WhatsApp where they opted in).
- The club page shows the kicking days, time and place when given, as the Times rule says; the UTC time shown is that of the next session. A kicking place that holds a contact detail is shown to members only.
- A club carried over from the old site that no member has yet joined says so, on its page and in the country listing, until its first member joins.
- Member roster shows all members where clubId matches the club.
- The roster also lists unconfirmed affiliations imported from the legacy site in the same member-visible list; each carries a per-entry "unconfirmed" label and is never presented as current membership. This holds for every imported name, contacts and leaders included, until that person holds a membership of the club on this site.
- Roster displays: member display name, membership tier badge, current Active Player badge where applicable, city, country, and gender when the member has opted in to gender visibility.
- The roster shows no email address; each member's name links to their profile, which shows one if they opted in.
- Roster sorted alphabetically by display name.
- Club detail page includes a link to the club media gallery (for example, "View Club Gallery") when at least one media item exists, without showing image or video counts in the link text.
- Co-leaders array displayed on club detail page showing all current co-leaders.
- Only a member who co-leads the club on this site is shown or counted as its leader. Nobody from the old records is, whatever role those records give them.

### M_Report_Inactive_Club

Access: Members with Tier 1 benefits who are not one of the club's co-leaders can report an active club as no longer active. A co-leader makes the club inactive directly (`CL_Mark_Club_Inactive`).

Story: As a member, I can tell the administrators that a club no longer meets, so that the club list stays true between the two-year quiet-club review and the next onboarding answer.

Success Criteria:

- The club page of an active club offers the member a report with one fixed meaning, that the club is no longer active, and an optional note to the administrators of at most 500 characters.
- One report per member per club. Reporting again refiles the same report with the new note; a resubmission of the report already on file is answered as the first one was. A member whose report stands sees when they made it and can withdraw it, after which they can report again.
- Where the club has shown a sign of life from anyone other than the reporter within the last year (the signs `quiet_club` counts in `A_Periodic_Club_Cleanup`, apart from the club's creation and a member confirming an old footbag.org affiliation), the member is told so and asked to confirm before the report is kept. A confirmed report is kept and held until that activity is more than a year old.
- A report never changes the club, its page or its listing. It reaches an administrator through the `member_report` item of `A_Periodic_Club_Cleanup` and never takes part in the `crowdsource_club_viability` rules.
- Reporting is rate-limited per member; the limit is admin-configurable via `club_report_rate_limit_per_hour` (default: 10 reports per member per hour). A repeat of a report already on file uses none of it.
- The reporter's identity and note render on the admin cleanup queue only, never on the club page or to its co-leaders. The note is purgeable and clears on account erasure and on the deceased contact scrub; the member's data download carries their reports.

## 3.4 Event Participation

### M_Register_For_Event

Access: Members can register for events.

Story: As a member, I can register for an event so that I can participate.

Success Criteria:

- Event registration with participant tracking.
- Registration confirmation email sent to member.
- System confirms registration and sends reminder email one week before event.
- After the tournament, the member's profile automatically links to the event's page, for every event where they have a published result.
- Registration includes a required selection of registration type: Competitor or Spectator (if the organizer has enabled both; otherwise the single available type is implied).
- If Competitor: member selects one or more of the competition categories and divisions the organizer offers.
- Only members compete. If a selected competition category is doubles/team: the partner is a member, found by searching members by name and chosen from the results; the member never types a member ID or profile address.
- A doubles entry is a pair only when both partners hold confirmed registrations naming each other in that division. A competitor may instead enter a doubles division looking for a partner. A member named by another member's entry is emailed once, and their registration form starts with that member chosen and says who named them; they remain free to choose someone else, and both entries then show as unconfirmed to the organizer.
- Until registration closes, a competitor can choose or change the partner on their own doubles entry from the event page, at no charge. A partner they leave, whose entry named them, is left looking for a partner and is emailed.
- A division's gender eligibility is enforced at registration from the division's own gender part. A women's division requires every member on the entry to have declared female. A mixed division requires one member with gender Male and one with gender Female. An open division admits anyone, and is where men and women both play. A member whose gender is "Prefer not to say" (stored as undisclosed) enters open divisions; recording a gender in their profile at any time unlocks the women's and mixed draws. Gender validation applies between the two member profiles on the entry. Class is self-selected: the competitor chooses the division whose class fits them, and the entry records that division.
- In a division that offers prize money, the competitor chooses whether to enter as an Amateur. An Amateur takes no prize money and earns the same placing and ranking points as any other entrant. The choice appears on the registration confirmation and on the organizer's participant list, and is carried into the results so the organizer knows who is eligible for prize money; the organizer pays prize money outside the platform.
- When a member selects a gender-gated division while their stored gender is `undisclosed`, the registration surface warns them that the gendered draw requires a declared gender and points them to set it in their profile; the member may still register for Open divisions.
- If Spectator: no competition categories or divisions are required; optional fields may be collected if configured by organizer (e.g., t-shirt size).
- Confirmation email includes registration type and selected competition categories and divisions and/or partners (if any).
- Some events are free and others are paid.
- For paid events, the member must complete the Stripe checkout process to be officially registered. Changes are applied only after webhook-confirmed success.
- << V2 SCOPE >> The member may pay the registration fee with PayPal instead of a card, under the Payment Processing Guarantees; the registration is confirmed only on PayPal's webhook-confirmed capture.
- Event registration payments affect registration status only and do not directly change membership tier.
- A registration reaches `confirmed` once payment is webhook-confirmed (paid events); until then it is `pending`. A member can withdraw their own registration up to the registration deadline, and an organizer or admin can cancel a registration with a reason; a canceled registration is excluded from participant counts, exports, check-in, and event email. When a checkout session expires, the pending registration it belongs to is canceled with it.

<< V2 SCOPE >> The five criteria below ship with routine music in v2. They are design
intent for that build and are not part of the v1 launch.

- A registration in a division that requires routine music additionally reaches `confirmed` once the required upload is attached.
- If the registrant selects a division where the event organizer has set `requires_routine_music=true` (a boolean on the division's `event_disciplines` row, settable in `EO_Edit_Event`), the registration is marked incomplete until the member uploads an mp3 routine-music file via `M_Upload_Routine_Music` for that registration entry.
- If the registrant has not uploaded the required routine music by the event registration deadline, the registration remains incomplete and is treated as not-confirmed for participant counts, exports, and check-in.
- Registrants receive an email reminder at admin-configurable offsets before the deadline (`routine_music_reminder_days_1` default 7 days, `routine_music_reminder_days_2` default 1 day) when a required upload is missing.
- For doubles routine categories, the registering member uploads on behalf of the entire entry, and the partner plays the attached track back for verification.

### M_Withdraw_Registration

Access: Members can withdraw their own registration from an event up to that event's registration deadline.

Story: As a member, I can withdraw from an event I registered for so that the organizer knows I am not coming and my place is released.

Success Criteria:

- Member can withdraw a registration they hold while the event's registration deadline has not passed. After the deadline, withdrawal is handled by the organizer (see `EO_Cancel_Registration`).
- Withdrawal sets the registration to `canceled`, so it is excluded from participant lists, exports, check-in, and event email.
- The organizer is notified by email that the member withdrew.
- For a registration paid online, the withdrawal screen states that any refund is arranged by the IFPA Treasurer outside the platform.
- Withdrawing a registration still waiting for payment ends its open checkout first.
- A withdrawn member can register again while registration remains open; withdrawal is not a bar to re-entry.
- Withdrawal is audit-logged with member ID, event ID, and timestamp.
- Withdrawing a doubles or team entry withdraws the whole entry, and the registering member's partner information is retained on the canceled row for the organizer's reference.
- A partner whose own entry named the withdrawing member keeps their registration, is left looking for a partner, and is emailed.

### M_Upload_Routine_Music

<< V2 SCOPE >> Routine music is version-two scope, shipping with the freestyle routine
categories it serves. This story is design intent for that build and is not part of the v1
launch.

Access: Members registered in a division of an event with `requires_routine_music=true` can upload, attach, replace, detach, and play back their own routine-music files. Members manage their personal routine-music library outside any single event via `M_Manage_Routine_Music_Library`. For doubles or team routine entries, the non-uploading partner(s) can play back the attached track for verification but cannot upload, replace, detach, or delete.

Story: As a freestyle competitor registered in a routine category, I can upload my routine music as an mp3 file so that the event organizer can play it during my performance, I can verify my upload before the event, and I can reuse the same track for future event registrations without re-uploading.

Success Criteria:

- The form is available to members with a registration in a division where `requires_routine_music=true`, and only before the event's registration deadline.
- The form offers two paths: (a) upload a new mp3 file, or (b) attach an existing file from the member's personal routine-music library on S3 without re-uploading.
- Accepted format at launch: mp3 only. Other audio formats are rejected with a clear error message. Support for additional formats is a future addition, admin-configurable when added.
- Sanitization (per the Global Behaviors file upload safety model): the audio is processed through FFmpeg with arguments `-map 0:a:0 -map_metadata -1 -c:a libmp3lame -b:a 128k -ar 44100`, which selects only the audio stream, drops all metadata and embedded album art, and re-encodes to a normalized 128 kbps / 44.1 kHz mp3. The re-encoded output is stored; the original upload is discarded. This eliminates any non-audio payload (id3-tag malware, trailers, polyglot tricks) by construction.
- Future scope (proposed, not at launch): screen uploaded tracks against third-party copyright-block matchers (for example YouTube Content ID) and warn or reject uploads likely to trigger blocks when event video is later published.
- Maximum file size is admin-configurable (`routine_music_max_size_mb`, default 20 MB), measured against the original upload before transcoding. Oversized files are rejected with a clear error message.
- Files are stored in private object storage (S3) as durable member-owned media, on the same storage pipeline as member-uploaded photos. Files persist permanently in the member's library; there is no auto-purge.
- Files are served via short-lived signed URLs only to (a) the uploading competitor at any time, (b) the non-uploading partner(s) on any joint registration the file is attached to, and (c) the event organizer(s) of any event the file is attached to via a registration entry, through and after event end. Files are never publicly accessible.
- At upload, the member supplies a short library label (required, max 60 characters, for example "Worlds 2026 routine"). The label is stored on the library row as that file's default.
- Each upload creates one row in the member's routine-music library. Attaching a library file to a registration entry creates a separate join row tying the file to that registration's (event_id, discipline_id) pair. A single library file may be attached to many registration entries across events. Each attachment row points at one of the event's own `event_disciplines` rows, a division of a competition category as the EO defines it in `M_Create_Event` and `EO_Edit_Event` (freeform per event).
- At attachment time the member may override the library file's default label for that specific attachment. The override is stored on the attachment row; the library default is unchanged.
- Within a single registration entry, replacement swaps which library file is attached; replacement does not delete the previously attached file from the member's library.
- After the registration deadline closes, the competitor can no longer attach, replace, or detach the file for that event; the attachment is locked for the event.
- Competitor can delete a library file at any time. Deletion removes the file from object storage and all attachment rows for past, current, and future events. Past-event registration records retain a tombstone reference noting the file was deleted by the competitor.
- All upload, attach, replace, detach, delete actions are audit-logged with member ID, event ID (if applicable), division (`event_disciplines`) ID (if applicable), file ID, action, timestamp.

### M_Manage_Routine_Music_Library

<< V2 SCOPE >> Ships with routine music in v2; not part of the v1 launch.

Access: Any member can view, play back, upload, label, and delete their own routine-music library files at any time.

Story: As a member who uses routine music for footbag events, I can manage my personal routine-music library so that I can reuse tracks across events, replace stale uploads, update labels, and remove tracks I no longer want stored.

Success Criteria:

- Library view lists all routine-music files the member has uploaded, showing label, filename, file size, upload date, and the list of past/current attachments rendered as (event name, EO-defined category and division) pairs.
- Member can play back any library file via a short-lived signed URL.
- Member can upload a new library file independent of any event registration, supplying a label at upload.
- Member can edit a library file's default label at any time. Editing the default does not retroactively change per-attachment label overrides; those remain on the attachment rows.
- Member can delete any library file. Deletion follows the cascade defined in `M_Upload_Routine_Music`: file removed globally, past-event registration records show a tombstone.
- Library is private to the member. Not visible to other members. Event organizers see only files attached to events they organize, via `EO_Play_Routine_Music`. Doubles/team partners see only files attached to joint registrations they are also on.
- All library actions are audit-logged with member ID, file ID, action, timestamp.

### M_View_Event

Access: Members can view their full event details, including their own registration status and member-only information.

Story: As a member, I see my own events in two sections: the upcoming events I am registered for, and the past events where I have a result.

Success Criteria:

- Upcoming Events section shows events where member is registered AND endDate on or after today AND status in (reg_open, closed).
- The Competitive Results section shows the past events where the member has a published result.
- Each upcoming entry shows event title, date, location and registration status; each past one shows event title, year, location, competitions and placements.
- One-click access to event details, results, and media galleries.
- For events the member is registered for, the event detail view displays the member’s registration type and selected competition categories and divisions/partner info (if applicable).
- On any event detail page, an authenticated member sees who else is registered: display name, registration type, the competition categories and divisions each competitor entered, and partner or team information where the entry is a doubles or team entry. Only confirmed registrations are listed. Entering a competition is a public act within the community, so registrants appear on this list without an opt-out; the list carries no contact details.
- Each doubles division lists the registrants looking for a partner, and the member's own entry shows whether their partner has named them back.

## 3.5 Payments

### M_Donate

Access: Members can make one-time or recurring donations using the site's Stripe-powered checkout.

Story: As a member, I can make a one-time or recurring annual donation to support IFPA and its activities, optionally including a short comment that will be stored with my donation, so that I can financially support the community and, if I want, include context or a personal note with my contribution.

Success Criteria:

- From my member account, I can open a donations page that clearly shows suggested donation amounts, an optional custom amount field in US dollars, and whether this donation is one-time or recurring annual before I proceed to payment.
- I can enter an optional short comment or note with my donation. The form shows examples to guide me: "Worlds", the name of a tournament, "General fund" or "In memory of…". This comment is stored as part of the structured payment record. It is admin-only and never published: it appears on no public page, in no acknowledgement, and in no donor listing. The one reader beyond administrators is the IFPA Treasurer, whose periodic reconciliation summary lists each commented donation (`A_Reconcile_Payments`) so that a donor's stated purpose is seen by the officer who handles the money. It is retained permanently and no erasure path clears it, because it is the gift's own meaning (often a dedication), so erasure severs the donor from the record rather than removing the words; it is the one member-authored free-text field that is not purgeable.
- Every member starts with an empty comment, a Hall of Fame or Big Add Posse member included: the donations page prefills no fund or designation. A comment naming a purpose is the donor's own words, recorded like any other comment.
- One-time donations use Stripe Checkout so that card details never touch IFPA servers. The payment record stores Stripe payment_intent_id, amount, currency, status, and the amount and currency charged when I paid in another currency.
- Recurring annual donations use Stripe Subscriptions via Stripe Checkout (with the subscription mode parameter). The system creates or reuses a Stripe Customer object for the member (storing the resulting stripeCustomerId on the member record) and creates a Stripe Subscription billed yearly. The platform stores the Stripe subscription_id and the associated stripeCustomerId in the donation record. The platform does not manage the billing schedule itself; Stripe owns the renewal cycle and retry logic.
- For a recurring donation the comment is stored in Stripe Subscription metadata as well as in the local record, so it survives across all subsequent billing cycles; a renewal is generated by Stripe with no checkout behind it, and the metadata is what carries the context to each one. A one-time gift needs no such carrier, so its comment stays in the local record and is not sent to the payment provider at all.
- For recurring donations, the local database stores: stripeSubscriptionId, stripeCustomerId, status (incomplete, active, canceled, past_due, where incomplete is the opening state held while the member is at the payment provider), the donation amount, currency, interval (yearly), start date, and the donation comment. The platform records each successful charge as a new payment record when the invoice.paid or invoice.payment_succeeded webhook is received, whichever arrives first. No next_charge_date field is maintained by the platform; Stripe owns the schedule.
- After a successful donation setup, I see a clear confirmation message in the UI and receive a confirmation email with amount, date, interval (one-time or yearly recurring), and basic reference information, but not full card details.
- If the payment fails or is canceled during checkout, I see a clear error or cancellation message. A donation record does exist: it is written before the redirect to Stripe because it carries the checkout-session id and the platform's own correlation key, which webhook lookups match on until the provider's payment id is known, and a webhook cannot be matched to a donation that was never recorded. An abandoned or failed checkout settles that record as `canceled`, and my payment history shows it as such rather than hiding it.
- I can cancel an active recurring donation from my Payment History page at any time. Cancellation sets the Stripe Subscription to cancel_at_period_end=true so I retain the current period's donation intent and no further charges occur. A gift whose latest charge failed (past_due) ends at once instead, so the failed charge is not retried. I see a clear confirmation message and receive a cancellation confirmation email. The local subscription status updates to canceled when the customer.subscription.deleted webhook is received.
- All donation records (including comment, amount, recurrence info, Stripe subscription_id, and stripeCustomerId) are stored in a way that can be aggregated later for reporting, reconciliation, and tax-related exports where applicable.
- << V2 SCOPE >> I can make a one-time or recurring annual donation with PayPal instead of a card, under the Payment Processing Guarantees. A one-time PayPal gift stores PayPal's order and capture ids in place of the Stripe ones. A recurring PayPal gift is a yearly PayPal subscription at the amount I chose: PayPal owns the renewal schedule and its retries, each collected renewal is recorded as a new payment, and the local record stores the PayPal subscription id with the same status, amount, currency, interval, start date and comment. No PayPal customer record is created and none of my PayPal account details are stored. Cancelling a PayPal recurring donation from my Payment History page ends the PayPal subscription at once, which stops further charges and keeps the gifts already made, and the confirmation message and email say so. A PayPal gift I abandon at PayPal settles as `canceled` once PayPal's order lifetime has passed.

### M_View_Payment_History

Access: Members can view their own donation and payment history.

Story: As a member, I can see a history of all my payments to IFPA (donations, membership purchases, and event registration fees), including key details and any comments provided for donations, so that I can keep track of what I have paid, reconcile my own records, and confirm that charges are correct.

Success Criteria:

- From my account area, I can open a Payment History page that lists my payments in reverse chronological order.
- The history includes at least: date, type (Donation, Membership, Event Registration, etc.), amount, payment status (succeeded, pending, etc.), and a concise descriptor (for example “Membership: Tier 2 IFPA Organizer Member”, “Recurring Annual Donation”, “Event Registration: Worlds 2027 – Singles”). A donation descriptor never carries the donor’s note, which renders in its own field beside it.
- For donation entries, any comment I provided in the donation flow is visible to me as a “Note” or similar field in the history, so I can confirm that the note was recorded correctly.
- Each payment entry includes a stable payment reference (for example a truncated Stripe payment intent ID or a friendly reference) so that support or admins can correlate my view with internal reconciliation tools.
- Recurring donations are clearly labeled as such, and it is straightforward to distinguish the original subscription setup from subsequent annual renewal charges. Active and past_due recurring donations show a Cancel Recurring Donation action. canceled or past_due subscriptions are clearly indicated with their status. The Payment History page does not allow me to edit historical payments, but provides links or obvious instructions for how to get support if I find a problem.
- << V2 SCOPE >> Each entry shows which provider took it, card or PayPal, and a PayPal entry's payment reference is drawn from PayPal's ids. A PayPal payment PayPal reports as pending shows as pending until PayPal settles it.

## 3.6 Membership Tiers and Flags

Refer to IFPA Membership Rules Reference and Terminology in section 1.2 above, as all those rules must be enforced in all User Stories given below.

In user stories below, "Access: Tier X+" means the authenticated member's current tier is X or higher. Tier 1 includes all Tier 0 privileges. Tier 2 includes all Tier 1 privileges. Tier 3 includes all Tier 2 privileges.

### M_Purchase_Tier_1

Access: Logged-in members at Tier 0 can use this flow to purchase Tier 1 IFPA Member lifetime membership. Members who are already Tier 1, Tier 2, or Tier 3 do not see this option.

Story: As a Tier 0 Member, I can upgrade to Tier 1 IFPA Member lifetime membership by paying the configured Tier 1 price through Stripe Checkout so that my account reflects my lifetime IFPA membership.

Success Criteria:

- Member must be logged in (Tier 0 members can purchase, visitors must register first).
- Member sees a clear "Upgrade to Tier 1" option from their account/dashboard when eligible.
- The configured Tier 1 price is shown beside that option, so the member knows the amount before being handed to the payment page.
- System creates Stripe Checkout Session with configurable amount.
- Member redirects to Stripe-hosted payment page.
- << V2 SCOPE >> The member may pay with PayPal instead of a card, under the Payment Processing Guarantees; the tier changes only on PayPal's webhook-confirmed capture.
- After successful payment confirmation via Stripe webhook, the account membership tier changes to Tier 1 and this is visible in the profile and dashboard. Tier changes are applied only after webhook-confirmed success. If the buyer was a Tier 0 Active Player, Active Player status ends because Active Player applies only to Tier 0 members.
- If payment fails or is canceled, tier does not change and member sees a clear error message explaining that the upgrade did not complete.
- Payment confirmation email sent to member.
- Payment appears in member's payment history with note to explain.
- All payment events are audit-logged.
- Member sees a clear success message when the action completes successfully, including next steps: Tier 1 IFPA Member activated! You can now share photos and videos, create a club, and create free events on footbag.org.
- Member sees a clear error message when the action fails.

### M_Purchase_Tier_2

Access: Logged-in members at Tier 0 or Tier 1 can purchase Tier 2 IFPA Organizer Member lifetime membership. Visitors must register for an account before purchasing. Members who are already Tier 2 or Tier 3 do not see this option.

Story: As a Tier 0 or Tier 1 member, I can purchase Tier 2 IFPA Organizer Member lifetime membership through Stripe Checkout so that I can access Tier 2 organizer benefits.

Success Criteria:

- Member must be logged in (Tier 0 or Tier 1 members can purchase, visitors must register first).
- Eligible members see a clear "Upgrade to Tier 2" option.
- The configured Tier 2 price is shown beside that option, so the member knows the amount before being handed to the payment page.
- System creates Stripe Checkout Session using the configured Tier 2 price.
- Member redirects to Stripe-hosted payment page.
- << V2 SCOPE >> The member may pay with PayPal instead of a card, under the Payment Processing Guarantees; the tier changes only on PayPal's webhook-confirmed capture.
- Tier changes are applied only after webhook-confirmed payment success.
- After successful payment confirmation via Stripe webhook, the account membership tier changes to Tier 2 and this is visible in the profile and dashboard. If the buyer was a Tier 0 Active Player, Active Player status ends because Active Player applies only to Tier 0 members.
- Tier 2 status is lifetime and has no expiry date.
- If payment fails or is canceled, membership tier does not change and a clear error message is shown.
- Payment confirmation email sent to member.
- Payment appears in member's payment history labeled "Membership: Tier 2 IFPA Organizer Member".
- All payment events are audit-logged.
- Member sees a clear success message when the action completes successfully, including next steps: Tier 2 IFPA Organizer Member activated! You can now access organizer features, including applying for event sanctioning, vouching for Active Players, sending community announcements to [announce@footbag.org](mailto:announce@footbag.org), and accessing organizer-only areas of footbag.org.
- Member sees a clear error message when the action fails.

### M_View_Tier_Status

Access: Members can view their current membership tier, Active Player status if applicable, and Active Player expiry date.

Story: As a Member, I can view my current lifetime membership tier, Active Player status if applicable, tier-related benefits, and any upgrade options in one place so that I understand my IFPA status.

Success Criteria:

- Page shows current membership tier with badge display: "Tier 0 Registered Member", "Tier 1 IFPA Member", "Tier 2 IFPA Organizer Member", or "Tier 3 IFPA Director".
- Page shows whether the member holds Active Player status. If current, the page shows the Active Player expiry date and explains that Active Player gives a Tier 0 member Tier 1 benefits while current. If expired, the page indicates that Tier 1 benefits and Official IFPA Roster inclusion have ended.
- Page describes, at a high level, the benefits associated with the current membership tier and, separately, Active Player status.
- Page provides a clear "Upgrade to Tier 1" or "Upgrade to Tier 2" button (where applicable) that initiates Stripe Checkout flow. Tier 0 members see upgrade options for Tier 1 and Tier 2; Tier 1 members see an upgrade option for Tier 2; Tier 2 and Tier 3 members do not see upgrade prompts.
- << V2 SCOPE >> The upgrade button leads to the choice of card or PayPal before the member is handed to the payment page.
- Membership tiers have no expiry date.
- Tier 3 members see their underlying membership tier, which is the tier they will revert to when Tier 3 governance status ends.
- Membership tier badges and current Active Player badges visible to logged-in members on: profiles, club rosters, event participant lists, search results, media author info.
- Membership tier badges and Active Player badges NOT visible to anonymous visitors.

### M_Active_Player_Expiry

Access: Tier 0 members with current or recently expired Active Player status.

Story: As a Tier 0 Active Player, I can understand when my Active Player status expires and what access changes when it expires, so that I know whether I still have Tier 1 benefits and Official IFPA Roster inclusion.

Success Criteria:

- Active Player expiry affects only Tier 0 members; membership tier is never changed by Active Player expiry.
- When Active Player status expires, the member remains Tier 0, loses Tier 1 benefits, and is no longer included in the Official IFPA Roster.
- Existing event registrations remain valid for that event regardless of Active Player expiry timing.
- Member receives email notification at Administrator-configurable offset(s) before Active Player expiry (defaults: 30 and 7 days) reminding them how to regain Active Player status (later qualifying event attendance, or a vouch from a Tier 2 or Tier 3 member). They do not describe the one-time first-club-join grant, which reaches only a member who has never previously been an Active Player and so can never apply to anyone receiving one of these reminders.
- Member receives a built-in day-of expiry notification (T+0; not separately administrator-configurable) confirming Active Player status has ended and explaining which features are now restricted.
- The one-time club-join Active Player grant cannot be repeated after Active Player expiry; it is consumed by first use.
- Active Player expiry events are audit-logged with member ID, previous Active Player expiry date, expiry processing date, and reason `active_player_expired`.
- The actual expiry processing is performed automatically by the SYS_Check_Active_Player_Expiry system job; no manual admin action is required.
- Event Organizer continuity: If the member is serving as an Event Organizer for events in `reg_open`, `closed`, or `completed` status when Active Player status expires, the member retains Event Organizer role permissions for those specific events. This prevents organizers from being locked out of managing active events mid-lifecycle.

### M_Vouch_For_Active_Player

Access: Tier 2 or Tier 3 members can vouch for Tier 0 members to receive or extend Active Player status.

Story: As a Tier 2 or Tier 3 member, I can vouch for a Tier 0 member so that they receive or extend Active Player status and gain Tier 1 benefits while Active Player status is current.

Success Criteria:

- Vouching action is available to Tier 2 and Tier 3 members at any time. There is no time-windowed direct-roster-access mechanism and no admin-approval workflow.
- The target member must be Tier 0. If the target is Tier 1, Tier 2, or Tier 3, the action is a no-op and the UI displays "No change needed - Active Player status applies only to Tier 0 members." A member who has deleted their account, is marked deceased or is under a board suspension cannot be vouched for.
- If the target is Tier 0 with no current Active Player status, vouching grants Active Player for the configured duration (default: 730 days from the vouch date).
- If the target is Tier 0 with current Active Player status, vouching extends Active Player only if the new expiry date (vouch date + 730 days) would be later than the existing expiry date. An older vouch must not shorten an existing later Active Player expiry date.
- Vouching never changes membership tier.
- Vouching action is audit-logged with: voucher member ID, target member ID, target tier at vouch time, old Active Player expiry, new Active Player expiry, timestamp, reason `tier2_vouch_active_player`.
- Vouched member receives an email notification: "You have received Active Player status from Voucher Name. Your Active Player status is now active until expiry date. As an Active Player you have Tier 1 benefits while current."
- Vouching submissions are rate-limited per voucher to prevent abuse (Administrator-configurable; safe defaults).

## 3.7 Voting

<< V2 SCOPE >> Voting and elections are version-two scope. The stories in this section are
design intent for that build and are not part of the v1 launch.

The following stories are for (non-admin) Members. More voting-related stories are given as Admin stories below (primarily A_Create_Vote).

### M_View_Vote_Options

Access: Different specific votes have different access rules (based on inclusion list, Tier status, HoF or BAP or Board flag). Therefore this workflow must mimic these access rules exactly. If the member can not vote for a given topic then they cannot see the options.

Story: As an eligible member, I can view the details of an active or upcoming vote (election or issue vote) so that I understand what is being decided and what my options are.

Success Criteria:

- Vote detail contains: title, description, eligibility rule summary, nomination window (optional), voting window, and background materials per option.
- Eligibility to vote is determined by the vote's configured rules (as defined in A_Create_Vote), not hard-coded in this story. For example, a HoF election is typically configured by the admin to restrict eligibility to members with the HoF flag, but this is a configuration choice, not a system constraint. Admins may configure any combination of tier, flag, or explicit inclusion list per A_Create_Vote.
- HoF elections also require that members be nominated during the nomination window, and that every candidate submits an affidavit to be included in the ballot, which will be included in the background materials.
- Page shows the list of choices (candidates or issue options) once the vote is open (or earlier if configured by admins).
- If the member is not eligible, then they will not see this option in the UI.
- Only eligible members can see voting details and submit a ballot.
- Member can submit exactly one ballot per vote.
- Ballot is stored in a way that preserves voter privacy and supports later tallying and cryptographic receipt verification. The server generates a random receipt token at submission time, emails the raw token to the member (and includes the SHA-256 hash in the email for reference), and stores only a SHA-256 hash of that token, never the raw token itself.
- Member receives a verification receipt by email after voting.
- Once a vote's status is 'published', vote results are visible to all members regardless of eligibility. The eligibility restriction applies only during the active voting period. This provides maximum transparency.

### M_Vote

Access: Different specific votes have different access rules (based on inclusion list, Tier status, HoF or BAP or Board flag).

Story: As an eligible member, I can cast an encrypted ballot in any active vote, so that my vote is recorded privately and counted in the final tally.

Success Criteria:

- Eligibility determined at vote opening time with a snapshot frozen for vote duration (UTC timestamps).
- After a ballot is accepted, the server generates a cryptographically random receipt token (UUID v4), emails the raw token to the member (and includes the SHA-256 hash in the email for reference), and stores only SHA-256(token) in the database. The raw token is never persisted. The member must retain this email to use receipt verification; the system cannot recover a lost token.
- Ballots are encrypted before storage and remain secret. Admins can only decrypt aggregated results via an automated process; nobody can see how an individual member voted. All decrypt operations are fully audit logged.
- Member sees a clear success message when vote is successfully recorded.
- Member sees a clear error message if voting fails, including a short explanation.

### M_Verify_Vote_And_View_Results

Access: Different specific votes have different access rules, and therefore this verification workflow must mimic these access rules exactly. If the member did not vote then they cannot verify that (non-existent) vote, but they can see the results if they were eligible.

Story: As a member who voted (or was eligible to vote) for a given topic, I can see the aggregated results. I can also verify that my ballot was included in the final tally using my verification receipt, so that the result is transparent and trustworthy.

Success Criteria:

- Voter submits the raw receipt token from their email to the verification page. The system computes SHA-256(submitted token) and checks it against the stored hash for that vote. A match confirms the ballot was recorded; no match (or no token) returns a generic "not found" response that does not reveal whether the token was wrong or was never issued.
- Vote privacy maintained through encryption.
- The system does not provide automated lost-token recovery; if a member loses their receipt token, verification cannot be completed unless the token is found.
- Verification does not reveal how the member voted, only that their ballot was included.
- Aggregated results will be viewable for every vote run on the site, with the authorization rule being simply that the viewer was eligible to cast a ballot.

### M_Nominate_HoF_Candidate

<< V2 SCOPE >> Ships with the Hall of Fame nomination and voting flow in v2, the first
consumer of the voting subsystem; not part of the v1 launch. The administrator honor grant that
sets the Hall of Fame badge stays v1.

Access: Any member can nominate another eligible member to the Footbag Hall of Fame during the annual nomination window.

Story: Eligibility for the Footbag Hall of Fame is based on Year of First Involvement (YFI) in the sport. YFI includes competing as a Player or as a Contributor (organizing/producing tournaments, promotions, festivals and more). All nominees for the Footbag Hall of Fame must have a YFI that is 15 years or more from the year they are nominated.Nominations are focused on two banners: PLAYER: whose footbag history has displayed: Significance and Excellence in Competition, by winning and placing in the top 3 consistently at sanctioned IFPA Events. CONTRIBUTOR: whose footbag history has displayed: Significance and Excellence in Leadership Rolls, by producing and organizing tournaments, clubs, touring team activities, coaching and more.

The nomination process begins by selecting the member, and providing their full name and current contact information, also the nomination category (Player or Contributor), plus other freeform information in the Nomination Form.

Success Criteria:

- Nominating a member will create a Work Queue task for the Admin to approve, because the Admin must manually confirm the eligibility criteria have been met. Upon acceptance, this will send an email to the nominated member and also [director@footbaghalloffame.net](mailto:director@footbaghalloffame.net).
- The nominated member must then submit an affidavit before the nomination window closes, which is crucial background information, and is required to be eligible for the vote. The nomination and affidavit must be submitted during the Admin-configured nomination timeframe.
- Nominations are NOT carried forward to the next year automatically.
- Upon admin approval of a nomination, the nomination row's status becomes approved, which is what records the member's candidacy for that nomination year. This flag indicates the member is an active HoF candidate for the current nomination cycle. 

### M_Submit_HoF_Affidavit

<< V2 SCOPE >> Ships with the Hall of Fame nomination and voting flow in v2; not part of
the v1 launch.

Access: A member who has been nominated to the Footbag Hall of Fame, and approved by an Admin as eligible, can submit an affidavit during the admin-configured nomination timeframe.

Story: As a member who has been nominated to the HoF, I can submit an affidavit in order to provide my footbag career background information, and to be eligible for the vote.

Success Criteria:

- The nominated member must submit an affidavit before the nomination window closes, which is crucial background information. The affidavit must be submitted during the Admin-configured nomination timeframe.
- Submitting the affidavit will make the member eligible for the vote, and the member will be included on the ballot along with the affidavit’s background information.

## 3.8 Media Sharing

All member-published media is public from the moment it is saved. An Administrator can remove an item through moderation; that is the only visibility control, and members do not set per-item visibility. Members own their content: deleting a photo or a video link removes it permanently, while deleting a named gallery removes only that gallery's saved view and leaves its items in place.

Named galleries are saved hashtag-query albums. Each gallery is defined by the hashtags its items must carry, optionally hashtags to exclude, and a sort order; any item whose hashtags satisfy that query appears in the gallery, and the same item can appear in several galleries at once. A member organizes media by hashtagging it and naming galleries rather than filing each item into a single folder. A search is an unnamed set of hashtags carried in its web address; a gallery is the same set of hashtags with a name and a permanent address that can be bookmarked. A member names one on the Share Media form from the hashtags given there, whether or not anything is shared in the same submit; whatever is shared in that submit carries those hashtags, so it shows in the gallery like anything else that carries them. A gallery's edit page holds its settings, where the criteria, exclusions, and sort sit behind an Advanced disclosure so the common path (hashtag what you share, and name a set of hashtags as a gallery) stays simple. The member gallery experience and the curator gallery experience share one interface; the differences are that the curator (the system member) may upload binary video and apply the curated marker, while members submit video as YouTube or Vimeo links and their uploads carry their own uploader hashtag. << V2 SCOPE >> A Tier 2 member an administrator has granted video hosting uploads video files as well (`M_Request_Video_Hosting`), still under their own uploader hashtag and never the curated marker.

Popular-hashtag suggestions (shown near the hashtag field and on the empty-state teaching block) are composed in two priority tiers and capped at a short list. Real community-popular hashtags lead, ranked by usage; a hashtag becomes community-popular once at least two distinct members share it. Curator-published hashtags backfill any remaining slots. Every suggested hashtag is one that content already carries, so each suggestion leads to media; while nothing qualifies, the block shows its other teaching content and the suggestion list stays empty until real usage arrives. Beside the hashtag field, a separate Recent events group offers the hashtags of public events that started within the last year or start within the next, whether or not content carries them yet, so the first member to share from an event finds its hashtag rather than inventing a near-miss; events that have already started come first, newest first, then the soonest upcoming. This is the one exception to the content-already-carries rule. When a member's content area is empty, a teaching block shows recent example photos with their hashtags, the popular-hashtag suggestions, and aggregated hashtag statistics, each hashtag a link to the media that carries it.

### M_Upload_Photo

Access: Members with Tier 1 benefits can upload photos.

Story: As a member, I can upload photos so that I share visual content.

Success Criteria:

- Upload photos through the Share Media form, whose file picker allows choosing several photos at once: up to the configured number of photos per submit, each within the configured size per photo and all together within the configured total per submit, sharing one set of hashtags, each with its own optional caption (without JavaScript, one caption serves every photo in the submit). A file that cannot be accepted is named, and the others are saved. Different photos may have the same file name. Each member has a Personal Gallery, materialized on first upload, which collects everything they upload. It is not a named gallery: the member cannot rename or delete it, and cannot give one of their own galleries its name, because both its identity and its automatic re-creation key on that fixed name. Members create their own named galleries to organize photos further.
- JPEG and PNG only; GIF not supported. Animated content should be uploaded to YouTube or Vimeo and embedded via video links.
- Accepted image dimensions: at least 200×200 pixels, at most 16.8 megapixels (4096×4096 pixels), and a shape from 1.91:1 landscape to 3:4 portrait (width at most 1.91 times the height, height at most 4/3 of the width); a photo outside that range is rejected, never cropped. An image outside these bounds is rejected with a clear inline error naming the limit it missed (too small, too large, too wide, or too tall), and the form re-renders for retry.
- Photo processing generates two variants only: Thumbnail (600 pixels on the longest edge, aspect ratio preserved) and Display (800px width maximum). Both stored as JPEG at 85% quality, sufficient quality for web viewing and sharing. Original uploaded file is discarded after processing,
- Add caption to photo optionally (plain text, max 500 chars).
- Optional external URL on each uploaded photo (for example a link to a source article or creator page), validated at the service boundary (see DD §3.17). The upload form works without JavaScript.
- Optionally add hashtags for discovery (standardized hashtags for events and clubs, plus freeform hashtags such as tutorial, golf).
- Hashtag matching is case-insensitive for all hashtag operations (example: #Event_2025_beaver_open and #event_2025_Beaver_Open match identically).
- Standardized hashtags (event, club, trick, player) are lowercase everywhere (example: #event_2026_worlds_japan); a member's free-text hashtag displays as typed.
- Hashtag suggestions and the empty-state teaching block follow the §3.8 popular-hashtag rule; clicking a suggested hashtag inserts it into the field, and as the member types, the field suggests matching hashtags that live media carries, and those of public events and open clubs whether or not media carries them yet.
- Photo upload rate limited per member to prevent abuse, counting each photo: the configured photos per hour (default 30). Administrators are not limited.
- Photo upload controls are rendered for members with Tier 1 benefits. A member without them sees, in the same place, text naming the benefit and how to get it, for example "Become a Tier 1 member to share media", with the ways to qualify: joining a club that has a co-leader (only if never previously an Active Player), attending a qualifying event, being vouched for, or upgrading tier.
- Visitors (not logged in) never see upload controls.
- See photo immediately after upload (synchronous processing).
- Photo carrying the event hashtag appears in that event's media gallery.
- Photo carrying the club hashtag appears in that club's media gallery.
- Upload completes during the request/response flow, so the user receives immediate success or failure feedback after upload/processing.
- On success, the UI receives sufficient data to display the uploaded photo and related metadata immediately.
- If processing fails for a reason other than the limits above, the uploader sees a clear, generic failure message that reveals nothing about the processing internals, and can retry with another image.
- If upload/processing does not complete within the configured request timeout, the UI displays a clear error message and allows retry.

### M_Submit_Video

Access: Members with Tier 1 benefits can submit video links, one per submit.

Story: As a member, I can submit YouTube, Vimeo, TikTok or Instagram video links so that I share video content.

Success Criteria:

- Accept URL patterns: youtube.com/watch?v=, youtu.be/, vimeo.com/, tiktok.com/@user/video/, instagram.com/p/, instagram.com/reel/. A link to any other host is refused. YouTube and Vimeo links play embedded; TikTok and Instagram links are link-only: the item's tile opens its page on the site, which links out to the post. The form names the four platforms and says which play on the site.
- System validates URL format and extracts video ID.
- Video metadata is stored as a row in the shared `media_items` table (uploaderId, platform, videoId, videoUrl, thumbnailUrl, caption, moderationStatus), with hashtags held in the separate `media_tags` table.
- Optional external URL on each submitted video (for example a link to the creator's page or an article about the video), validated at the service boundary (see DD §3.17). The submission form works without JavaScript.
- Video thumbnails fetched from YouTube/Vimeo APIs for preview; a TikTok or Instagram item shows its platform name in place of a thumbnail.
- Members submit video as links only; binary video upload (MP4/WebM/MOV) is the admin/curator path (see A_Upload_Curated_Media). The member video path rejects a binary-upload submission at the service boundary (see DD §6.8).
- Hashtag matching is case-insensitive for video hashtag operations (example: Tutorial and tutorial match identically).
- Video link submissions are rate-limited per member to prevent abuse (for example, up to 20 submissions per hour).
- Hashtag suggestions follow the §3.8 popular-hashtag rule; clicking a suggested hashtag inserts it into the field, and as the member types, the field suggests matching hashtags that live media carries, and those of public events and open clubs whether or not media carries them yet.
- Videos and photos can be mixed in named galleries.
- Video link submission controls are rendered for members with Tier 1 benefits. A Tier 0 member without current Active Player status sees the benefit text in their place rather than the control.
- Visitors (not logged in) never see video link submission controls.
- << V2 SCOPE >> A member granted video hosting (`M_Request_Video_Hosting`) also uploads video files through the hosted path; every member without that grant keeps the link-only path and its boundary refusal of a binary upload.

### M_Request_Video_Hosting

<< V2 SCOPE >> Member video hosting is version-two scope. This story is design intent for that build and is not part of the v1 launch.

Access: Members with Tier 2 benefits or above can ask to host video files.

Story: As a Tier 2 member, I can ask an administrator to let me upload video files to footbag.org, so that I can share footage I own without first posting it on another platform.

Success Criteria:

- The request is made from the Share Media form, beside the video link field. The member says in their own words what they want to post, and ticks a box saying they have read and agree to the Community Standards (`V_View_Community_Standards`), which the box links to. A request without the tick is refused with a field error, and the form re-renders with what was typed.
- Submitting raises one work-queue item for an administrator (`A_Grant_Video_Hosting`) and counts toward the member's limit on open requests (`M_Contact_IFPA_Admin`).
- No minimum age applies to the requesting member. The Community Standards govern the people shown in a video, including the consent of a parent or guardian for any identifiable person under 18.
- Once granted, the member's Share Media form offers a video file upload. The file goes through the same cleaning and conversion as curator video (DD §6.8), within member limits on file size, length and total stored video, each a configured value the upload form states. Each upload repeats the Community Standards tick.
- The member's first hosted video is held for an administrator's review and is not public until approved. Every later video is public when saved, like every other member upload, and is open to flagging and takedown (`M_Flag_Media`, `A_Moderate_Media`).
- A hosted video carries the member's own uploader hashtag and appears in their Personal Gallery, credited to the member.
- A member without the grant, or whose grant has been revoked, sees the request control in place of the upload.

### M_Organize_Media_Galleries

Access: Members with Tier 1 benefits can organize their own media with hashtags and named galleries, and adjust gallery-level settings.

Story: As a member, I can organize photos and videos with hashtags and named galleries, captions, and optional external web page URLs.

Success Criteria:

- Photos and videos support same hashtag system.
- Captions supported for both media types (max 500 chars, plain text).
- Can create named galleries mixing photos and videos. A gallery is created on the Share Media form by naming the hashtags given there, with or without anything shared in the same submit; when no hashtag is given, the hashtag made from the gallery's name by the slug rule is used. The gallery's address and hashtags are shown to the member before it is saved. An item already shared shows in a gallery once its hashtags satisfy that gallery's; the Share Media form and the item's edit page offer each of the member's galleries' hashtags as a quick-add suggestion, alongside the member's player hashtag, their current clubs' hashtags, the hashtags of their own recent events (those they placed in, organize or are registered for that started within the last year or start within the next), and popular hashtags, and typing a word offers the matching event and club hashtags.
- Each gallery can include optional external links that are validated before publication, with clear error messages and a simple retry path if validation fails.
- Media appears in personal galleries and event galleries via hashtag matching.
- The gallery edit form offers the same hashtag suggestions as the upload form beside its criteria hashtags (the member's player hashtag, clubs and events, recent events, popular hashtags), and its type-ahead leaves out the hashtags only the platform applies.
- The owner may choose a gallery's cover from its own photos (never a video) on the gallery edit form, or leave it on the newest photo. A cover that is removed or no longer matches the gallery falls back to the newest photo. An administrator moderating a member's gallery cannot change its cover.
- Personal Gallery is the default per-member gallery rather than a named gallery the member manages: it collects everything that member uploads, because every member upload automatically carries that member's uploader hashtag (per the Uploader hashtags rule in the Hashtags section) and Personal Gallery's criteria is that hashtag. It cannot be renamed or deleted. Avatars are excluded from every named gallery platform-wide, not only from Personal Gallery.
- Club and Event galleries aggregate both content types by hashtag matching.
- Video tiles render as click-to-play facades with lazy-loaded thumbnails, so a gallery can mix any number of videos without a performance penalty.
- Gallery creation and rename controls are rendered for members with Tier 1 benefits. A Tier 0 member without current Active Player status sees the benefit text in their place rather than the controls, and can still delete a named gallery they own (`M_Delete_Own_Media`).
- An administrator who changes a gallery a member owns emails that member, naming the gallery, what changed, any reason the administrator gave, and how to appeal, and nothing else.

### M_Delete_Own_Media

Access: Members can delete media items they originally uploaded and named galleries they own, whether or not they still have Tier 1 benefits.

Story: As a member, I can delete my own photo, video link, or named gallery so that I control my content.

Success Criteria:

- Uploader can delete own media anytime, with immediate permanent effect (no soft delete for media).
- Deleting an item that has been reported closes the report, and nobody is emailed about it.
- A deleted photo that was an event's or club's cover photo stops being its cover; the event or club shows none until another is uploaded.
- Delete controls for user-owned media are rendered for the member who owns it, including one whose Tier 1 benefits have ended.
- When deleting a media item, the deletion is permanent and takes the item out of every hashtag gallery; the hashtags themselves remain.
- Deleting a named gallery removes only that gallery (its saved query: name, criteria hashtags, exclude hashtags, sort order, cover photo). The items it displayed are not deleted; they stay published and continue to appear wherever else their hashtags match. Deleting an item is the separate, permanent action above.

### M_Flag_Media

Access: Members with Tier 1 benefits can flag media they believe breaks the Community Standards (`V_View_Community_Standards`). Visitors cannot flag content.

Story: As a member, I can flag photos or videos so that content that breaks the Community Standards is reviewed.

Success Criteria:

- Flagged items remain visible until an administrator reviews and decides; visibility never changes automatically.
- The system shall not alter visibility or ranking without explicit administrator action (no shadow banning).
- A work queue item is created and its notification is routed per the Global Behaviors work-queue rules (it names the task type and links to the item; no sensitive member data).
- Uploader can remove own media anytime without admin approval.
- Multiple flags from same user for same media not counted separately.
- The reporting member is emailed a receipt when the report is filed; a repeat report sends none, and an administrator reporting from the takedown queue is not sent one.
- Flagging is rate-limited to prevent abuse; limit is admin-configurable via `media_flag_rate_limit_per_hour` (default: 10 flags per member per hour).
- Flagging is available to members with Tier 1 benefits.

## 3.9 Email

### M_Manage_Email_Subscriptions

Access: Members can manage their mailing-list subscriptions.

Story: As a member, I can manage my mailing list subscriptions so that I control IFPA communications.

Success Criteria:

- Member profile includes a subscriptions list showing each list an administrator has marked member-manageable (for example newsletter, board-announcements, event-notifications, technical-updates); the set is data, not fixed.
- Member can subscribe or unsubscribe via profile settings.
- System uses the subscriptions list to determine which bulk emails the member receives in each category.
- Changes made in the member's profile are respected by all future bulk emails for those categories.
- Event reminders and organizer messages are sent to confirmed registrants because they registered; no mailing-list subscription governs them.
- Unsubscribe is persistent: once unsubscribed from a category, the member does not receive emails in that category until they explicitly opt back in.
- A member whose address bounced sees why their mailings stopped and can ask to resume them. The platform sends a verification link to the same address; opening it clears the bounce, turns back on every list the bounce paused, and tells the member so. Turning a list on while the address is still bounced resumes nothing. Requests are rate-limited per address.
- A member who reported a message as spam resumes a mailing by turning it back on, which withdraws the report. Only that list resumes; every other list the report paused stays paused until the member turns it on.
- A list or an address an administrator set aside is never released by a member action.
- Subscription changes, recovery requests, recovered addresses and withdrawn spam reports are logged to the audit trail.

### M_Unsubscribe_One_Click

Access: The recipient of a bulk email, acting from their mail client without signing in. The signed token in the request is the whole of the authority; no session is involved and none is created.

Story: As a member who has received a bulk email, I can unsubscribe from that mailing list using my mail client's own unsubscribe control, so that I can stop mail I no longer want without hunting for the setting or signing in.

Success Criteria:

- Every bulk send to a subscription-backed mailing list that members may manage carries `List-Unsubscribe` and `List-Unsubscribe-Post` headers, which the recipient's mail client renders as its own unsubscribe control. This is what major receivers expect of a bulk sender, and its absence costs deliverability.
- The control resolves to a platform endpoint that accepts the mail client's POST without a session and without an `Origin` header, and answers success. The mail client shows its own confirmation, so no page is rendered.
- The URL carries a signed token naming exactly one member and one mailing list. Acting on it withdraws that member's subscription to that list and nothing else: no other list of theirs, and no other member's subscription to the same list.
- The token proves only that request. It cannot sign the holder in, read anything, or be edited to name a different member or list; an edited, foreign, or unreadable token changes nothing.
- Every outcome answers alike, whether the token is valid, tampered with, or absent, so the endpoint cannot be used to discover whether an address, a member, or a subscription exists.
- Acting twice is the same as acting once, because mail clients fire the control more than once.
- A subscription an administrator suppressed, or that a spam report paused, keeps that state. A subscription a bounce paused is withdrawn like any other, so confirming the address later does not turn it back on; the bounce itself stays recorded on the address.
- The token carries no expiry, because the control must keep working for as long as the message survives in the member's mailbox. Rotating the platform's signing secret invalidates outstanding controls; the member can still manage subscriptions through `M_Manage_Email_Subscriptions`, which is the affordance every message names.
- A successful withdrawal writes an audit row naming the member and the list. A repeat that changes nothing writes none.
- Transactional email carries no unsubscribe control: it answers an action the member took, and offering to switch it off would let a member turn off their own security mail.
- A list members are not allowed to manage carries no unsubscribe control. The operational alert lists are the case: the platform offers administrators no way to leave them, so a mail-client button that removed one from urgent alerts would grant through the envelope a capability the interface withholds.
- Event-participant email carries no unsubscribe control either. Registration for the event is what makes the member a recipient, so there is no mailing preference to withdraw. Each message instead tells the reader in its own text how to manage the registration from the event's page.
- << V2 SCOPE >> Group email carries no unsubscribe control either, for the same reason: membership of the group is what makes the member a recipient. Each message instead tells the reader in its own text how to leave the group from the group's page.

### M_Send_Announce_Email
Access: Tier 2 or Tier 3 members.

Story: As a Tier 2 or Tier 3 member, I can send an email to the IFPA announce mailing list so that I can create community announcements.

Success Criteria:  
- Email form includes: subject, message body, preview.  
- The form asks where the announcement is published: the announce list, the news feed as a Community post (`V_View_News_Feed`), or the blog as the member's own post (`V_View_Blog`), or the announce list with one of the other two. It refuses a submission that chooses none, or both the news feed and the blog. The subject and body are written once: the post takes the subject as its title and renders the body as Markdown, and the email sends the body as typed.
- A post only on the blog is published as soon as it is submitted, as the member's blog post, and an administrator reads it afterwards (`A_Moderate_News_Item`); the member lands on their My Posts list. Any other choice of places holds the announcement for an administrator's approval and raises a Someone Is Waiting work-queue item in the moderation topic; nothing is published until it is approved. The review item shows the places the member chose.
- While an announcement waits for review, the form reopens it: the member may change its text and places and save it, still waiting, or withdraw it, which closes its review item and keeps the text on the form. An administrator's approval is refused when the member changed the announcement after the administrator opened it, so only text an administrator read is published.
- An administrator approves it as written, which publishes it to each place the member chose: the configured announce list address (default [announce@footbag.org](mailto:announce@footbag.org)) under the member's name, the news feed, or both, in one step. An administrator approves a post with the news feed among its places only when it is news for the community, not opinion, and otherwise sends it back; an opinion piece belongs on the blog. Or the administrator sends it back with a required comment that the member receives by email. The administrator never edits the member's text, never changes the places chosen, and cannot approve their own announcement.
- The member is emailed when the announcement is approved, naming where it was published and linking to the post when the news feed or the blog was chosen, or when it is sent back; a sent-back announcement opens in the form with its text and its places, ready to change and resubmit.
- A member may have one announcement awaiting review at a time. At most one announcement per member is approved per day, whichever places it goes to (admin-configurable); an administrator approving a further one that day ticks a box to allow it, and the override is audit-logged. A post published on submit counts, and a further post only on the blog that day waits for an administrator's approval instead of publishing. A sent-back or withdrawn announcement does not count.
- The form requires the member to tick a box saying they have read and agree to the Community Standards (`V_View_Community_Standards`), which the box links to. An announcement without the tick is refused with a field error, and the form re-renders with the subject and body as typed.
- All sends audit-logged (actor ID, list, archive row, recipient counts, timestamp); the subject and body stay on the archive row.
- An organizer of a sanctioned event can mark the announcement as that event's after-event summary, choosing from the sanctioned events they organize. A summary sent within 20 days of the event's last day meets that sanctioning obligation (`EO_Request_Sanction`); the event's work item clears only when the results are uploaded as well, and the "sanctioning requirements not met" badge follows the results alone. A summary must include the announce list among its places, because the obligation is a summary sent to the list.

## 3.10 Group Membership

<< V2 SCOPE >> Native groups and committees are version-two scope. The stories in this section are
design intent for that build and are not part of the v1 launch. Board standing itself, set through
`A_Grant_HoF_BAP_Board_Status`, is v1.

Groups (also called committees) are governance, working-group, or social entities distinct from clubs. A member may belong to many groups simultaneously; clubs are capped at three current memberships per member, exactly one of them primary. Group entities have configurable properties controlled by Admins: `type`, `official` flag, visibility (`policy`), `restrict_membership`, email enable, lifecycle `state`, and optional `parent_group_id` for subcommittees.

One group is planned first: the IFPA Board of Directors. The European Footbag Committee, the Worlds Operating Committee and the International Footbag Committee are archived rather than carried onto the platform. The mechanism is general: administrators stand up any further group through `A_Create_Group` without new code, so which groups exist is data an administrator enters rather than a property of the design, and a body that would rather keep its conversation where its members already are is not argued with. Exactly one group may carry `type='board'`, and that group is the IFPA Board of Directors; only board standing, set by an administrator, confers a flag and a tier, and a committee's roster confers neither.

A group's lifecycle is one field, `state`, with three values. `active` is the normal state. `inactive` hides the group from the public directory while preserving member access and its mail. `archived` ends the group: it leaves the directory, its mailing list is archived, its roster rows are set not-current, and it accepts no further messages. Group records are never deleted and do not use the soft-delete (`deleted_at`) pattern.

**The standing is the record, and the roster reflects it.** Board standing is conferred by an administrator through `A_Grant_HoF_BAP_Board_Status`, or inherited at claim by a director on the current legacy board roster at cutover (`M_Claim_Legacy_Account`); either way it sets the IFPA Board flag and Tier 3 and records the underlying tier for later reversion. A `type='board'` group's roster is the published list of who sits on the board and follows that standing rather than conferring it: setting a member's board standing adds their roster row, and clearing it ends that row. The roster confers no flag and no tier by itself, so a roster row can never disagree with the standing it reflects. The directors sitting at cutover arrive in the legacy import from the legacy board roster, when it is current, and inherit their standing when they claim; an administrator maintains it after cutover. Board standing and voting are separate facts: a director may hold standing without a vote, because a seat can be filled by appointment under a bylaw provision, or by election ahead of the vote that seats it. Every row on a `type='board'` roster is a director; a group's roster is not the place for observers or advisors.

Each `group_member_affiliations` row records, besides the member and the group: `role` (`owner` or `member`), `office` (free text, e.g. President, Secretary, Treasurer, Director; may be empty), `is_voting` (bool), `seat_basis` (`elected` or `appointed`), `seat_reference` (free text naming the election or the bylaw provision behind the seat), `term_start` (date), `term_end` (date, empty while serving), and `display_order` (integer, for precedence on the roster).

Group communication is composed on the platform and kept there. A group carries no address of its own: the platform accepts no inbound mail, so a member composes on the group page and the platform distributes the message. Every outbound message rides a mailing list, so group mail reaches its recipients through the same send path, archive, and deliverability handling as every other list. A group's list resolves its recipients from the group's current roster when the send fans out; groups have members, and the roster is the single record of who those members are. Subscription rows for a group's list carry deliverability state (bounced, complained, suppressed), and a member who wants no further mail from a group leaves the group.

A group's list sends from a no-reply identity. A reply in a mail client therefore reaches nobody, and replying to a group means composing on the group page, which is what keeps the group's record whole: every message a group has ever sent is on the group page, in the thread it belongs to, and nothing anyone said to the group is missing from it because it happened in somebody's mailbox. That matters most for the IFPA Board, whose business is official rules debate and whose decisions are taken by the platform's own vote stories.

Everything is kept. Group messages, threads, and roster rows including ended ones with their offices and term dates are retained indefinitely, so the composition of the board on any past date and the debate behind any decision are both recoverable. Archiving a group preserves both. The only removal is account erasure clearing the sender identity on a retained message, which leaves the message itself in place.

Group operability rule: A group is considered non-operable if it has zero current owners. Non-operable groups are flagged into the admin work queue for remediation. Admin remediation options include assigning a new owner via `A_Reassign_Group_Owner` or archiving the group via `A_Archive_Group` if defunct.

### M_Browse_Groups_Directory

Access: Logged-in members can browse the directory of public groups. Visitors have no access.

Story: As a member, I can browse a directory of public groups so that I can discover groups I might want to join or learn about.

Success Criteria:

- The directory lists all groups where `policy=public` AND `state='active'`, regardless of whether the viewing member is a current member of those groups.
- Each entry shows: group name, type label, official badge if `official=true`, short description, parent group name if `parent_group_id` is set, and aggregate member count.
- Private groups never appear in this directory, even to current members of those private groups. Members reach their own groups through `M_View_My_Groups`.
- Groups whose `state` is `inactive` or `archived` never appear.
- Directory sortable alphabetically by name (default) or by type.
- Directory is not visible to visitors. Unauthenticated access returns `V_Access_Denied`.

### M_View_My_Groups

Access: Any logged-in member sees their own groups. The list is owner-only: no member sees another member's group list, and a visitor sees nothing.

Story: As a member, I can see the groups I belong to so that I can reach a group whose page I would otherwise have no way to find.

Success Criteria:

- The member's own profile page carries a My Groups section listing every group where the member has a current affiliation, whatever the group's `policy` or `state`, because a private group is reachable no other way and an inactive one is still the member's.
- Each entry shows group name, type label, official badge if applicable, the member's own `office` where set, and links to the group page.
- An entry for a group whose `state` is `inactive` carries the inactive notice; one whose `state` is `archived` is shown as archived and still links to the group page, which renders read-only.
- With no current affiliations the section renders nothing at all, with no empty-state panel.
- The section is never shown on another member's profile, matching the owner-only-slug pattern used elsewhere.

### M_View_Group

Access: All logged-in members can view a public group's page at a non-member view level. Only current group members and Admins can view a private group's page or see the member-only surfaces of a public group. The roster of a `type='board'` group is public to signed-in members, per the criteria below.

Story: As a member, I can view a group's page so that I understand the group's purpose, leadership, membership, and active business.

Success Criteria:

- Public group, non-member viewer: page displays group name, type, official badge if applicable, description, current owner display name(s) and contact, parent group link if applicable, list of subcommittees (groups with `parent_group_id` pointing to this group) if any, aggregate member count, and the roster at its public level: each member's display name, `office`, `term_start` and `term_end`, ordered by `display_order` then by display name. The public level never shows `is_voting`, `seat_basis`, or `seat_reference`. Email composition, the discussion, and ballot capabilities are reserved for current members.
- Who sits on the IFPA Board and in what office is a published governance fact, which is why a `type='board'` roster renders at the public level to any signed-in member. How a seat was filled and whether it votes are internal to the group.
- Private group, non-member viewer: returns `V_Access_Denied`. Private groups never appear in any directory.
- Public or private group, current member viewer: page additionally displays the roster at its member level (adding current Active Player badge where applicable, special flags HoF/BAP/Board, city/country, `is_voting`, `seat_basis`, and `seat_reference`; email shown only if member has opted in to email visibility); the group's discussion per `M_Read_Group_Discussion`; the compose action per `M_Email_Group` if email is enabled and the member is permitted to compose; group-scoped active or upcoming votes per `M_View_Vote_Options` eligibility.
- Group owner viewing their own group: page additionally surfaces owner management actions (`GO_Edit_Group`, `GO_Manage_Members`, `GO_Manage_CoOwners`, `GO_Configure_Email_Settings`) and the per-message delivery counts on the discussion.
- Admin viewing any group: page additionally surfaces admin management actions (`A_Edit_Group_Properties`, `A_Reassign_Group_Owner`, `A_Archive_Group`).
- `state='inactive'` displays a clear "This group is inactive" notice; inactive groups retain member access and mail but are hidden from the public directory.
- `state='archived'` renders the page read-only for members and admins: roster and discussion are readable, and no compose, join, leave, or configuration action is offered.
- Member roster sorted by `display_order` ascending, then alphabetically by display name.

### M_Read_Group_Discussion

Access: Current group members and Admins. A non-member, including a signed-in member viewing a public group, sees that the group has a discussion and no part of its content.

Story: As a group member, I can read everything the group has said to itself, in threads, so that I can follow a debate I joined late and so the group's record is one place rather than scattered across mailboxes.

Success Criteria:

- The group page renders the group's messages as threads: a thread is a message with no parent plus every message answering it, directly or indirectly.
- Threads are ordered by most recent activity in the thread, newest first. Within a thread, messages are in send order, oldest first.
- Each message shows sender display name linked to their profile, subject, full body as plain text, and sent timestamp. Owners and Admins additionally see the recipient count at send time.
- A message whose sender's account has been erased shows the message unchanged, with the sender rendered as a removed member.
- Every message carries a reply action for members permitted to compose, per `M_Email_Group`.
- The discussion is readable for an archived group and accepts no new messages.
- Nothing in the discussion is aged out or deleted. There is no edit and no delete: a correction is a reply, which is what makes the record trustworthy.
- Access is checked per group on every request; a direct link to a message in a group the viewer does not belong to returns `V_Access_Denied`.

### M_Join_Group

Access: Tier 1+ members can self-join groups where `restrict_membership=false` AND `state='active'`.

Story: As a member, I can self-join an open group so that I can participate in its activities and receive its communications.

Success Criteria:

- Join action is available only on groups where `restrict_membership=false` AND `state='active'`.
- Self-join is never available on a `type='board'` group, whatever its `restrict_membership` value: board membership is conferred by IFPA, not taken, and the roster reflects standing an administrator has already set.
- On groups where `restrict_membership=true`, the group page shows an explanation that membership is managed by the group's owners or by Admins, and points the member to `M_Contact_IFPA_Admin` for inquiries.
- Joining creates a `group_member_affiliations` row with `is_current=1`, `role='member'`, `is_voting=0`, empty `office`, `seat_basis`, and `seat_reference`, `term_start` set to the join date, and timestamp.
- If the group has an enabled `MailingList`, the member is a recipient of that list from the moment they join, because the list resolves its recipients from the current roster. The member's own subscription controls do not offer the list; leaving the group via `M_Leave_Group` is how a member stops receiving it.
- Joining sends a confirmation email to the joining member and a notification email to all current group owners.
- Members may belong to an unlimited number of groups simultaneously. There is no per-member cap on group affiliations, unlike clubs.
- Joining is audit-logged with member ID, group ID, timestamp, reason `member_self_join_group`.

### M_Leave_Group

Access: Any current group member can leave a group they belong to.

Story: As a group member, I can leave a group so that I am removed from its roster and no longer receive its communications.

Success Criteria:

- Leaving sets the member's `group_member_affiliations.is_current=0` and stamps `term_end` with the leave date for the member-group pair. The row is retained with its `office`, `seat_basis`, `seat_reference`, and `term_start` intact, so the group's past composition stays recoverable.
- Leaving a `type='board'` group is not a member's own action, because the roster reflects standing rather than conferring it. A director leaves the board when their board standing ends, ordinarily when an administrator clears it through `A_Grant_HoF_BAP_Board_Status`, and their roster row ends in the same transaction.
- A member who is the sole owner of the group cannot leave directly; the UI surfaces the constraint and routes the member to `GO_Manage_CoOwners` to promote a successor first.
- Leaving a group where the member also held an owner or co-owner role removes that role row in the same transaction.
- If the group has an enabled `MailingList`, the member stops being a recipient of that list on the same transaction that ends their affiliation, because the list resolves its recipients from the current roster.
- A former member no longer reads the group's discussion. What they already received by email is theirs and is not recalled.
- Leaving sends a confirmation email to the leaving member and a notification email to all current group owners.
- After leaving, the system re-evaluates group operability. If the group has zero owners after the leave, the system creates or updates a "Group Needs Owner" admin work queue item.
- Leaving is audit-logged with actor identity, group ID, before and after affiliation state, timestamp.

### M_Email_Group

Access: Tier 1+ members can post a message to a group via web form, subject to the group's `restricted_sending` flag. Composing on the group page is the only way to write to a group: the platform accepts no inbound mail and the group's list sends from a no-reply identity.

Story: As a member, I can post a message to a group so that I can put something to the group's members, have it delivered to them by email, and have it kept in the group's record.

Success Criteria:

- The compose form is available only for groups with email enabled by Admin (`email_enabled=true`) and `state` of `active` or `inactive`. An archived group accepts no messages.
- If `restricted_sending=true` (default for group lists), the compose form is shown only to current group members; a non-member sees that the group can be written to by its members and cannot compose.
- If `restricted_sending=false`, the compose form is available to all Tier 1+ members.
- Form includes: subject, message body, preview. Body is plain text (no HTML), consistent with `A_Send_Mailing_List_Email`.
- A reply carries the parent message's identifier and its subject, and the member edits neither.
- On submit the message is dispatched through the outbox to the group's `MailingList`, whose recipients are the group's current members at the moment the send fans out.
- Outgoing subject is prefixed by `subject_prefix` if configured, in the form `[prefix] subject`.
- Sender rate-limited per group, admin-configurable (`group_email_rate_limit_per_hour`, default 30 messages per group per member per hour), specified with the platform's other rate limits in the Configurable Parameters section. The limit is an abuse ceiling, not a pacing rule: a member taking part in a live debate posts as often as the debate needs and never meets it, and a runaway client or a member posting in bad faith does.
- Each dispatched message is retained as the group's record, with its parent where it is a reply, carrying subject, body, sender, list, timestamp, and recipient count, and is read on the group page per `M_Read_Group_Discussion`.
- The send honors the bounce and complaint suppression every list send honors, and carries no unsubscribe control. Membership of the group is what makes a member a recipient, so an unsubscribe would either leave them on the roster still receiving, or remove them from a committee, which is a governance act rather than something a mail client's button performs.
- Every group message ends with a standing line telling the reader they receive it as a member of the group, that replies are written on the group's page rather than by replying to the mail, and how to leave the group on the site, naming the group's page and its leave action. That line is part of the message template rather than something a sender types, so it is on every group message and worded the same way each time. It is instructional text, not a link, per the anti-phishing link policy.
- Every send is audit-logged with actor ID, group ID, message ID, action, timestamp.

# 4. Event Organizer Stories

Event Organizers are members who create events. Organizers can invite up to 4 co-organizers who share identical event management permissions. Members can organize multiple events simultaneously. Organizer permissions are event-scoped, meaning that being an organizer (or co-organizer) for one event grants permissions only for that event. Any EO can send bulk emails to registered participants, upload results, and the other functionality specified below.

Members with Tier 1 benefits can create basic/local events; Tier 2 or Tier 3 required for sanctioned and paid events.

## 4.1 Event Lifecycle

### Event Status Lifecycle

Valid event statuses and their transitions:

- `draft`; initial state on creation.
- `pending_approval`; sanction request submitted for admin review (from `draft`). Taking any fee through footbag.org requires sanctioning, so every event that takes fees on the platform is a sanctioned event and one approval decides both. Fees an organizer collects in person, outside the platform, need no sanction.
- `reg_open`; visible and open for registration. Free events transition `draft → reg_open` on creation. Sanctioned events, which includes every event that takes fees through footbag.org, transition `pending_approval → reg_open` on admin approval, except a Board-awarded World Championships, which transitions `draft → reg_open` when an administrator records the sanction. A rejected request returns to `draft` (`pending_approval → draft`), where the organizer can revise it and resubmit.
- `closed`; registration deadline passed or organiser manually closed registration (from `reg_open`).
- `completed`; the event's results have been uploaded (from `reg_open` or `closed`, on the first committed upload). The `completed` state is terminal. Events with published results cannot be canceled, deleted, or transitioned to any other status.
- `canceled`; event canceled at any point before `completed`; registrants are notified. The `canceled` state is terminal; canceled events cannot be re-opened or completed. A canceled event never surfaces publicly: no event detail page, no year-archive listing, and no result rows on any public results view (historical-person and player pages included), regardless of how result rows came to exist. The one public word of it is the news item saying that a sanctioned event is cancelled (`V_View_News_Feed`).

No other status values are valid. All queries and conditional logic must use only these canonical strings. The status names the registration lifecycle, distinct from results publication: `reg_open` means registration is open, and uploading the event's results is what moves it to `completed`.

Every event created on the platform is an event officially registered through the IFPA website, which is the qualifying condition the IFPA membership structure sets for Active Player grants. Attendance marking therefore applies to every platform event.

### M_Create_Event

Access: Members with Tier 1 benefits can create events. This is how a member becomes an Event Organizer.

Story: As a member, I can create an event with all necessary details and optionally configure payment, so that I can become an Event Organizer, and host tournaments and gatherings.

Success Criteria:

- Members with Tier 1 benefits can create basic free events; Tier 2 or Tier 3 members can request sanctioned events and enable paid registration.

Creating an event asks first whether it is free or sanctioned, since that cannot change later, and then shows that kind's own form. The sanctioned event form includes: title, description, start date, end date, location (city, state or province (optional), country), registration deadline, competitor registration fee (optional, requires Tier 2 or Tier 3 and admin approval to set up), participant (spectator) fee (optional), t-shirt size (optional), cover photo (optional). The free event form asks only the title, description, dates, location and cover photo; its registration deadline, t-shirt size and spectator registration are set afterwards on the event's manage page.

The organizer may give a start time for the first day, an end time for the last day, and the time zone they are in. Each time is optional; the time zone is required once a time is given. A longer event's daily schedule goes in the description.

The organizer then adds the competition categories and divisions the event contests. Each division of a category is a structured record, an `event_disciplines` row: it names its game, its entry size (singles or doubles), its gender eligibility (open, women's, or mixed), and its class (novice, intermediate, open, or masters). The display name, for example "Open Women's Singles Net" or "Intermediate Doubles Net", is generated from those parts. Mixed is the doubles entry size with mixed gender, so a mixed doubles division is the pairing of those two parts. The game and entry size name the competition category, and the gender and class parts name the division.

For each division the organizer states whether it offers prize money. A division that offers prize money lets players enter as an Amateur (see `M_Register_For_Event`).

The game comes from a maintained list per discipline (net, freestyle, golf, consecutives, X-Square), and each game declares which entry sizes, genders and classes apply to it, so the form offers doubles for routines and singles for a thirty-second shred. The lists are reference data seeded into the database and maintained without a software release; IFPA ratifies their contents through the published competition rules. Where an event runs a game the lists do not yet carry, the organizer supplies the game name directly and still chooses the entry size, gender and class from the standard parts, so the division stays legible while its game is new.

Social kicking, also called free-flow or cooperative kicking, and circle kicking are recreational forms of the sport rather than competitive games, so the game lists carry the contested games only.

- Members with Tier 1 benefits can create basic/local events without fees.
- Tier 2 or Tier 3 members can request sanctioned events and configure paid registration (subject to admin approval). Payment configuration (if enabled): competitor registration fee, (optional) spectator fee, both in US dollars.
- The organizers of a sanctioned event may collect entry fees online through footbag.org or collect them in person, as the IFPA Sanctioning Guidelines allow.
- Online, an event has one competitor fee and one spectator fee. An Amateur registers as a competitor and pays the competitor fee. Organizers who charge a different price by player class or for Amateurs leave the online fee blank, give the prices in the event description and collect them in person.
- Sanction request reaches the administrators, the IFPA Sanctioning Director among them, through the admin work queue, and such events are only published upon approval.
- Organizer sees a clear success message when event is created.
- Organizer sees clear error messages for validation failures with hints about what to fix.
- A member whose contact email is hidden must agree on the form to show it to signed-in members, and may show their WhatsApp too.
- Member gains Event Organizer status for this event (only).
- Creating the event writes its permanent standard hashtag, `#event_{year}_{event_slug}`, where the year is the event's start year and the slug is suggested from the title, editable before saving, and folded by the slug rule; once made it never changes, even when the event's dates move.
- The organizer may upload a cover photo when creating the event, and any organizer may add, replace or remove it later from the event's manage page. The photo is an ordinary photo owned by whoever uploaded it and carries the event's hashtag, so it also shows in the event's gallery. It shows as the cover only while it is active and still carries the hashtag; replacing it leaves the earlier photo in the gallery. The success message after creating the event names its hashtag.
- An Event Organizer may organize more than one event at a time.
- For free events, event status changes to `reg_open`, Email sent to all event organizers to confirm. Event will appear in Upcoming Events list. For sanctioned events, which includes every event that takes fees through footbag.org, these actions wait for Admin approval. Opening a free public event emits a news item announcing it, unless its last day has already passed (`V_View_News_Feed`).

### EO_Request_Sanction

Access: Event organizers with Tier 2 or Tier 3 membership can request IFPA sanctioning for an event they organize.

Story: As an event organizer with Tier 2 or Tier 3 membership, I can request IFPA sanctioning for my event so that it gains credibility and access to paid registration (upon admin approval).

Success Criteria:

- Only Tier 2 or Tier 3 organizers can request sanction.
- Sanctioning is requested and decided entirely in the platform. The organizer submits no application by email, and the request reaches the administrator as a work-queue item rather than as correspondence.
- A World Footbag Championships whose host bid the IFPA Board has granted is sanctioned by that grant and makes no request: an administrator records the sanction on the event, citing the Board's decision. Worlds host bids are taken and decided outside the platform, on a form IFPA maintains that the site links to.
- The IFPA Sanctioning Director holds an administrator account and takes up the request in the admin work queue's sanctioning area, where the item carries the event details and the organizer's details, so the officeholder can take it up with the organizer before the decision is made. Like every queue item, the request reaches the officeholder's own address through the work queue's digest, sent through the platform's own mail path so it is templated, logged and bounce-tracked. Anyone who needs a faster decision can contact the Sanctioning Director directly, who can act on the item in the admin panel as soon as it is raised.
- The request form carries the organizer's sanctioning attestation, which the organizer must affirm to submit: that the event will abide by IFPA's guidelines for sanctioned events, that it will use the competition formats and judging systems in the Official Rules of Footbag Sports or state on the request where it differs, that any alternative judging system will be communicated to all players before competition begins, and that the organizer will meet the after-event requirements. The attestation links to the published sanctioning guidelines (`/ifpa/sanctioning-guidelines`), and the form carries a free-text field where the organizer states where the event differs from the official formats and judging systems.
- The request form asks, and the reviewing administrator sees every answer:
  - Prize money: yes or no; if yes, the total amount and its currency, and which of the event's divisions offer prize money.
  - What the entry fee includes (short text, optional).
  - Whether the event is held for the first time, annually, or occasionally; if annually, the years it has been held.
  - Expected number of players.
  - Expected number of spectators (optional).
  - Permits in place: yes, no, or not needed.
  - Insurance in place: yes, no, or not needed.
- A sanctioned tournament must offer a Women's division and an Intermediate division in every competition category it offers, for example in both Singles Net and Doubles Net, which are separate competition categories. When any is missing, the request form tells the organizer before submission what to add, and a request missing any is refused, naming each missing division. Divisions stay freely editable; the rule is checked when sanction is requested, when it is approved, and when a Board-awarded World Championships is recorded.
- Every division that offers prize money must let players enter as an Amateur: an Amateur takes no prize money and earns the same placing and ranking points as any other entrant. The organizer cannot mark a division as offering prize money without that option, which the platform provides automatically.
- The sanction request records which organizer submitted it. The obligations it carries belong to the event: any organizer of the event can meet them, except that sending the summary needs a Tier 2 or Tier 3 organizer, and every organizer sees the work item, on their dashboard, and the "sanctioning requirements not met" badge. Within 20 days of the event's last day the organizers must (1) upload the complete results for every competition category and division (`EO_Upload_Results`), and (2) send a brief summary of the event, a paragraph or two on its highlights, to the IFPA announce list through the Send Announcement form, marked as this event's summary (`M_Send_Announce_Email`). The work item stays open until both are done; the badge shows from day 21 until the results are uploaded.
- The Tier 2 or Tier 3 requirement is checked when the request is submitted and when it is approved. Once approved, the sanction belongs to the event; it is not withdrawn if the submitting organizer later leaves or their tier lapses.
- The request form carries a fee justification when the organizer has configured registration fees.
- Organizer receives email confirmation that request is pending.
- The organizers see the sanction status on the event's manage page: pending, approved, rejected. The public event page shows that an event is sanctioned once it is approved.
- Approved sanction enables paid registration when fees are configured; a sanctioned event that charges nothing is equally valid.
- Rejected sanction includes admin reason for rejection, and the event returns to `draft` so the organizer can revise and resubmit.
- All sanction requests audit-logged.
- Submitting the request moves the event to `pending_approval`, notifies admins, and appears in the Admin work-to-do queue.

### EO_Edit_Event

Access: Event organizers can edit events they are assigned to, within the constraints for free vs sanctioned events.

Story: As an event organizer, I can edit event details so that I can update information or correct errors.

Success Criteria:

- All fields may be edited except free/sanctioned status and, while a sanction request is pending or once it is approved, its fees. An administrator corrects a fee then (`A_Correct_Event_Data`). Once results are published, nobody can move the event's last day past today.
- Co-organizers can edit all event fields.
- Organizers can add, change or remove the event's times and time zone.
- All edits audit-logged with organizer ID, fields changed, old values, new values, timestamp.
- Organizers see a clear success message when event is updated.
- Organizer sees clear error messages for validation failures.
- Organizers can add, rename, or remove divisions on an existing event before the first registration in that division is confirmed. After the first confirmed registration, destructive changes to that specific division require admin override.
- << V2 SCOPE >> Ships with routine music in v2: organizers can mark any division on the event as `requires_routine_music=true` (default `false`). The flag is freely editable until the first registration in that division is confirmed; after the first confirmed registration, changes to this flag for that division require admin override with a documented reason.
- Organizers can enable or disable the event's online registration acceptance via a toggle that stops new registrations without changing event status. This is the granular alternative to `EO_Close_Registration`, which closes the entire registration window irreversibly.

### EO_Delete_Event

Access: Event organizers can delete their own events only when allowed by status (for example, drafts without registrations), following the event-lifecycle rules.

Story: As an event organizer, I can delete my event so that I can remove canceled or duplicate events.

Success Criteria:

- An event can be deleted only if it has never taken a registration, has no results, has no after-event summary, and has sent no participant email, and is neither awaiting sanction approval nor `completed`. An event that has taken registrations is canceled rather than deleted (see `EO_Cancel_Event`), so the record and its registrants' history survive.
- Deletion is permanent (hard delete). The event record is immediately removed from the database, except that events with published results are never deleted, as they are preserved permanently for historical record.
- Deleted events are hidden from public listings immediately upon deletion.
- Deletion audit-logged with organizer ID, reason, timestamp.
- Organizer sees confirmation dialog before deletion: "Delete Event Name? This permanently removes the event and cannot be undone."

### EO_Cancel_Event

Access: Event organizers can cancel an event they organize at any status before `completed`. Administrators can cancel any event (see `A_Correct_Event_Data`).

Story: As an event organizer, I can cancel my event so that registrants are told it is not happening and the event stops appearing publicly, while the record of it survives.

Success Criteria:

- Organizer can cancel an event in `draft`, `pending_approval`, `reg_open`, or `closed` status. A `completed` event cannot be canceled, and a canceled event cannot be re-opened.
- Cancellation requires a reason entered by the organizer.
- All registrants are notified by email of the cancellation, and the reason is included.
- The event moves to `canceled` and stops surfacing publicly per the event-status lifecycle. When a sanctioned event that was publicly visible is canceled, the news says so (`V_View_News_Feed`).
- For an event with registrations paid online, the confirmation screen states that refunds are arranged by the IFPA Treasurer outside the platform, so the organizer knows cancellation does not refund anyone by itself.
- Cancellation is audit-logged with actor ID, event ID, reason, registrant count notified, and timestamp.
- Organizer sees a confirmation dialog before cancelling: "Cancel Event Name? This notifies all X registered participants and cannot be undone."

### EO_Manage_CoOrganizers

Access: Any organizer of an event can manage co-organizers for that event.

Story: As an event organizer, I can add, view, and remove co-organizers so that I manage my event team. An event organizer cannot remove oneself if the only organizer, but must first add another organizer.

Success Criteria:

- An organizer can add up to 4 co-organizers, found by searching members by name.
- A member whose contact email is hidden cannot be added; the organizer is told to ask them to show it first.
- System sends email to new organizer with key points: event name, event date, co-organizer responsibilities.
- Co-organizer gains identical event management permissions as every other organizer of the event; there is no primary organizer.
- Maximum 5 total organizers per event.
- Organizer can view list of all current co-organizers. List shows: co-organizer name and date added.
- Co-organizer can opt out of leadership role via the member dashboard.
- All co-organizer actions are audit-logged.
- Organizers see a clear success message when co-organizer is added or removed.
- Organizers array displayed on event detail page showing all current organizers (names only on public page); authenticated members also see each organizer's contact email, and their WhatsApp where they opted in; once the event's last day has passed or it is canceled, the email shows only where the organizer's own setting shows it.
- The user interface hides remove-self functionality (button or link) when the current authenticated user is the sole organizer of the event.

## 4.2 Registration Management

### EO_View_Participants

Access: Event organizers can view full participant lists for their events.

Story: As an event organizer, I can view the list of registered participants so that I can plan the event.

Success Criteria:

- Participant list shows: member name, registration date, membership tier and Active Player status, city, country, email (if opted in).
- List sortable by registration date or name.
- Total participant count displayed.
- Payment status visible if event has fees.
- Participant list and exports include registration type (Competitor/Spectator), selected competition categories and divisions (if competitor), and partner/team fields (if applicable).

Impact: For events officially registered through the IFPA website (including sanctioned events), the participant list supports marking confirmed participants as "Attended" from the event's last day, unless the event was canceled. Organizers can mark individual participants or use bulk-select to mark multiple participants at once. All attendance marks and any resulting Active Player grants or extensions are audit-logged with: actor member ID, affected member ID, event ID, old Active Player expiry, new Active Player expiry, timestamp, reason "official_event_attendance".

When a participant is marked Attended:

- If the member is Tier 0 with no current Active Player status, grant Active Player for 730 days from the event end date. For a single-day event, the event date is used. If the event end date is unknown, the event start date is used.

- If the member is Tier 0 with current Active Player status, extend Active Player only if the new expiry date (computed as above) would be later than the existing expiry date. An older event must not shorten an existing later Active Player expiry date.

- If the member is Tier 1, Tier 2, or Tier 3, the action is a no-op for membership and Active Player; attendance is recorded but no Active Player grant occurs because Active Player applies only to Tier 0.

- Attendance marking never changes membership tier.

### EO_Cancel_Registration

Access: Event organizers can cancel a registration in an event they organize. Administrators can cancel any registration (see `A_Correct_Event_Data`).

Story: As an event organizer, I can cancel a participant's registration so that my participant list matches who is actually coming.

Success Criteria:

- Organizer can cancel any registration in their event, at any point before the event reaches `completed`.
- Cancellation requires a reason entered by the organizer.
- The registration moves to `canceled` and leaves participant lists, exports, check-in, and event email.
- The member is notified by email that their registration was canceled, and the reason is included. A partner whose own entry named that member is treated as in `M_Withdraw_Registration`.
- For a registration paid online, the confirmation screen states that any refund is arranged by the IFPA Treasurer outside the platform.
- Cancellation is audit-logged with actor ID, affected member ID, event ID, reason, and timestamp.

### EO_Correct_Registrations

Access: Event organizers and co-organizers, for events they organize. Administrators reach any event's registrations through `A_Correct_Event_Data`.

Story: As an event organizer, I can correct the registrations at the event, adding walk-ups, swapping partners and moving competitors between divisions, so that the registrations match who actually competed and the results upload matches them.

Success Criteria:

- The organizer's participant list groups confirmed registrations by division with a count for each, and each row shows the entrant, their partner where the division is doubles, their payment status, and an Edit link.
- Corrections are open from the start of registration, for each division until that division's results are uploaded, whether or not the registration deadline has passed or online registration is paused.
- Add Entrant registers a member as a competitor: the organizer searches members by name and chooses one, ticks the divisions, and for a doubles division chooses the partner the same way. A walk-up creates a free account on their own phone first and is then found in the search. A member added back after withdrawing keeps the t-shirt size they gave.
- Editing an entry changes its divisions and its doubles partner, both chosen the same way. A partner must be a member.
- In a competition that offers prize money, the organizer records whether the entrant enters as an Amateur, on Add Entrant and Edit Entry; moving an entry to another such competition keeps the choice.
- A fee the organizer collects at the table is recorded as paid at the event, with no amount; such a registration is never charged online.
- Removing an entry follows `EO_Cancel_Registration`.
- Until its division's results are uploaded, a doubles entry is flagged on the participant list when it has no partner, when the partner has not named it back, or when the partner named someone else. The results preview flags such an entry too, and the organizer corrects it or accepts the row; accepting it keeps each registered player's link to their result (`EO_Upload_Results`).
- Each save returns to the participant list with a one-line message naming what changed and an Edit link back to that entry.
- Each correction is audit-logged with the organizer who made it, and the member is emailed what changed.

### EO_Close_Registration

Access: Event organizers can close registration for their events according to the registration rules.

Story: As an event organizer, I can close event registration so that I can stop accepting new participants.

Success Criteria:

- Organizer can close registration at any time.
- Closed registration prevents new signups.
- The event's last day and its registration deadline follow the date in the event's time zone, or UTC when it has none.
- Event page displays "Registration Closed" status.
- All registration status changes audit-logged.

### EO_Export_Participants

Access: Event organizers can export participant lists for their events as CSV.

Story: As an event organizer, I can export the participant list so that I can use it for external tools and planning.

Success Criteria:

- Export generates CSV file with: member name, email (if opted in), city, country, registration date, membership tier and Active Player status, payment status.
- Export includes only confirmed participants (not pending or canceled).
- Export filename: eventname_participants_YYYYMMDD.csv
- Participant list and exports include registration type (Competitor/Spectator), selected competition categories and divisions (if competitor), and partner/team fields (if applicable).

### EO_View_Registration_Summary

Access: Event organizers can view a per-event registration summary dashboard for events they organize.

Story: As an event organizer, I can view a registration summary dashboard for my event so that I can plan logistics, fees, and t-shirts at a glance.

Success Criteria:

- Dashboard is scoped to a single event and accessible only to that event's organizer(s) and Admins.
- Dashboard displays: total registered count, breakdown by registration type (Competitor / Spectator), registration counts per competition category and division, payment status summary (paid / pending counts and amounts in US dollars, with any other status that occurs), registration timeline (count per day from registration open to current time).
- Dashboard displays t-shirt size summary if the event collects t-shirt sizes.
- << V2 SCOPE >> Ships with routine music in v2: for divisions with `requires_routine_music=true`, dashboard displays a routine-music status summary, counting registrations with a file uploaded against those still missing one.
- Counts update via SQL query on demand; no caching beyond standard request scope.

### EO_Export_Check_In_Template

Access: Event organizers can export a printable check-in template for their events.

Story: As an event organizer, I can export a printable check-in template so that I can run on-site check-in with a paper or PDF roster.

Success Criteria:

- Export downloads a PDF roster. Distinct from the CSV produced by `EO_Export_Participants`.
- Each row includes: participant display name, registration type, selected competition categories and divisions, partner or team info if applicable, payment status, a check-in checkbox column, and a notes column.
- Rows are sorted alphabetically by participant display name (default) or by registration type.
- Filename format: `eventname_checkin_YYYYMMDD.pdf`.

## 4.3 Communication

### EO_Email_Participants

Access: Event organizers can send an email to participants of their events.

Story: As an event organizer, I can send an email to all registered participants so that I can communicate important event information.

Success Criteria:

- Email form includes: subject, message body, preview.
- Email sent to all confirmed participants (not pending or canceled).
- Sent through the outbox to the event's confirmed participants, honoring the bounce and complaint suppression every send honors. The send carries no unsubscribe control: a participant is a recipient by having entered this event, so the thing to withdraw from is the registration, not a mailing preference, and an unsubscribe header here would offer something it cannot do.
- Send rate limited to prevent abuse: maximum 1 email per event per day.
- Participant email closes once the event is canceled: the cancellation email (`EO_Cancel_Event`) is the only one sent about a canceled event.
- All bulk emails audit-logged with organizer ID, event ID, archive row, recipient count, timestamp.
- Organizer sees confirmation: "Email sent to X participants."
- Recipients are event registrants (competitors and spectators).
- Email body is plain text (no HTML).
- System stores an archive record of each sent event email (subject, body, sender, timestamp, recipient count) visible to the organizer for that event and to admins globally.

## 4.4 Results Publishing

### EO_Upload_Results

Access: Event organizers can upload results for events they organize.

Story: As an event organizer, I can upload event results so that participants and the community can view outcomes, and so the results are recorded completely enough to compute rankings from later.

Success Criteria:

- Results upload accepts CSV with enough information to create `event_results_uploads`, `event_result_entries`, and `event_result_entry_participants` database rows for singles and multi-participant placements (if that data is available for the event).
- The upload is a two-step flow: the file is parsed into a preview the organizer reviews, and nothing is written to the event's public results, no participant profile is touched, and no attendance step runs until the organizer commits that preview.
- The preview reports, per row, whether each named participant matched a confirmed registration in that event. Matching is quality assurance rather than a gate, because partners change on the day, competitors turn up unregistered, and competitors are moved between divisions as entries are combined or split at the event. An unmatched participant is flagged, and the preview offers first to correct the registrations (`EO_Correct_Registrations`) and check again, so the result links to its member. Otherwise the organizer accepts that participant explicitly, row by row. Nothing is accepted by default, and the upload cannot be committed while an unmatched participant is neither matched nor accepted. An accepted participant is recorded by display name only, with no member link and no historical-person link: no profile is touched, no attendance is marked and no Active Player status is granted. A name that matches more than one confirmed registration is an error: the upload is refused, naming the row, until the registrations or the file tell the competitors apart.
- The preview refuses to commit a file that is malformed as results: a placement missing, a competition category or division the event does not carry and the organizer has not confirmed as contested, or a duplicate placement that the organizer has not declared as a tie. A competitor placed more than once in one competition, or a place nobody holds that no tie explains, is flagged, and the organizer corrects the file or accepts it.
- Each group of results names the competition category and division that actually ran, whether or not it matches what the event advertised beforehand.
- Ties are recorded as a shared placement: tied competitors take the same, lower place and the next place is skipped, as the IFPA competition rules specify.
- Results record every competitor's placement, down to last place, and carry the scores of matches played where the competition category produces them, so a later ranking computation has the inputs the IFPA rules require without the organizer being asked for the data twice.
- Results visible on event detail page after commit.
- Results displayed as sortable table.
- Results also added to participant profiles (if participant linked to member account).
- The first publication of an event's results emits a news feed item linking to them; a later upload or correction keeps that one item (`V_View_News_Feed`).
- Only organizers can upload results.
- The event's last day and its registration deadline follow the date in the event's time zone, or UTC when it has none.
- Results upload audit-logged, including the committed upload's row count and the count of participants accepted without a registration match.
- An entrant who entered a prize-money division as an Amateur is marked as Amateur in that division's results; the mark changes neither the placing nor the ranking points.
- For a sanctioned event, uploading complete results for every competition category and division in the platform within 20 days of the event's last day is a sanctioning requirement, one deadline for every discipline. Sending the event summary to the announce list within the same 20 days is the other (`EO_Request_Sanction`).
- Every event that has ended owes its results, on a best-efforts basis, and each of its organizers keeps a dashboard item until the obligation is met. One completeness test decides whether results are owed, for the badge, the dashboard item and the reminders alike; a sanctioned event's dashboard item also waits for its summary (`EO_Request_Sanction`). An unsanctioned event meets it with any committed results upload, or once an organizer confirms "Event Not Held" from the dashboard item or the manage page. Marking a participant as attended, or uploading results, clears "Event Not Held", because the event did take place. A free event that lists no competitions owes no results, though its organizers can still upload them. A sanctioned event meets it only when every one of its divisions has results or a granted exception. A reminder never meets it.
- On the results-upload page of a sanctioned event, an organizer can request an exception for a division that has no results, giving the reason. The request is a work-queue item in the sanctioning area. An administrator grants or declines it, a decline giving the organizers its reason, and the organizers are emailed the decision. The grant, the decline and "Event Not Held" are each audited.
- A sanctioned event whose results the completeness test still finds owed after those 20 days shows its organizers a "sanctioning requirements not met" badge, on the event's manage page and on its results-upload page where the organizer acts on it, never on the public event page; the badge clears once the test is met. A summary not yet sent keeps the event's work item open but does not show the badge.
- Every organizer of an event whose results are owed receives a reminder email linking to the event's results-upload page (`SYS_Send_Event_Results_Reminders`). For a sanctioned event it comes when `event_results_reminder_days` (default 5) days remain before the 20-day deadline, and once more on day 21 if results are still owed. An unsanctioned event's organizers are reminded once, when the same number of days remain, and never after the deadline. No reminder is sent once the obligation is met.
- Results can be uploaded for any event (sanctioned status does not affect results posting).
Impact:

For events officially registered through the IFPA website (including sanctioned events), uploading results triggers a two-step attendance confirmation process: Step 1: Automatic attendance for winners: any member accounts appearing in the uploaded results are automatically marked as "Attended". Step 2: Attendance confirmation for non-placing participants: after results upload completes, the system displays an attendance confirmation screen showing all registered participants (confirmed registrations) who do NOT appear in the uploaded results with checkboxes, allowing the organizer to verify additional attendees. For each confirmed Tier 0 attendee, the system grants or extends Active Player status for 730 days from the event end date (single-day event: event date; unknown end date: event start date). An older event must not shorten an existing later Active Player expiry date. For Tier 1, Tier 2, or Tier 3 attendees, attendance is recorded but no Active Player grant occurs because Active Player applies only to Tier 0; attendance never changes membership tier. All attendance confirmations and resulting Active Player grants/extensions are audit-logged with: organizer member ID, affected member ID, event ID, old Active Player expiry, new Active Player expiry, timestamp, reason "official_event_attendance". Tier 0 members who receive or extend Active Player status are sent a notification email explaining they received Active Player status for participating in Event Name, including the new expiry date and a brief explanation of Tier 1 benefits while Active Player status is current.

## 4.5 Music Operations

<< V2 SCOPE >> Routine music is version-two scope, shipping with the freestyle routine
categories it serves. The stories in this section are design intent for that build and are
not part of the v1 launch.

Organizer-side audio operations during events. The scope is routine-music playback; draws, seeding, scheduling, live scoring and the rest of the tournament day are in Tournament Operations below.

### EO_Play_Routine_Music

Access: Event organizers can list, play, and download routine-music files attached to registrations in events they organize.

Story: As an event organizer, I can list and play the routine-music files for my event so that I can play the correct music during each competitor's performance.

Success Criteria:

- List shows all routine-music files attached to confirmed registrations in the event, grouped by competition category and division and sorted alphabetically by competitor display name within each.
- Each entry shows: competitor display name, partner or team info if applicable, competition category and division, the per-attachment label (the attachment's override if set, otherwise the library default), original filename, file size, upload timestamp.
- Organizer can play any attached file directly in the browser via short-lived signed URLs; playback is HTML5 audio with standard controls (play, pause, seek, volume).
- Organizer can download any attached file for offline use during the event.
- Files persist indefinitely on the member's S3 library (see `M_Upload_Routine_Music`); organizer access is gated by the attachment row remaining present and the organizer being assigned to the event.
- If a competitor deletes a library file that was attached to a past or current registration, the corresponding entry in this list shows a tombstone "Deleted by competitor" with no playback or download. The attachment metadata (event, category and division, competitor identity, label) is preserved for audit and historical reference.

## 4.6 Tournament Operations

<< V3 SCOPE >> Native tournament-day operations are version-three scope, to be complete in time
for Worlds 2027. These stories are design intent for that build and are not part of the v1 launch.
They cover net, which runs on seeded pools and elimination draws, and freestyle, which runs on
pools judged by a panel; golf scoring is a third kind that the same machinery accommodates.

Until this build lands, IFPA net championships run on an external tournament product under an
IFPA organization account, and their draws, match scores and cross-event player history live
there rather than on the platform. From Worlds 2027 the platform runs them, and that record is
imported.

How the published rules bind these stories: where a rulebook states a requirement, the platform
holds the organizer to it. Where a rulebook recommends, the platform supplies the recommended
value as the default, lets the organizer change it, names the rule the change departs from at the
moment it is made, and records the departure with the division's results so a later dispute and
a later ranking both see what was actually run. Organizers decide the details their venue and
their day demand.

### EO_Configure_Tournament_Disciplines

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can define the competition categories and divisions my tournament
actually contests so that entries, seeding, draws, scheduling and results all hang off one list.

Success Criteria:

- Each division a tournament offers in a competition category is the structured record defined in
  `M_Create_Event`, an `event_disciplines` row: its discipline, its game, its
  entry size, its gender eligibility and its class, with the display name generated from those
  parts. The vocabulary is singles or doubles for entry size, open, women's or mixed for gender,
  and novice, intermediate, open or masters for class, so mixed doubles is the
  doubles entry size with mixed gender. Gender is enforced at entry; class is self-selection.
  Amateur is never a class, and no event offers an Amateur division: Amateur is the entrant's
  own status choice in a division that offers prize money (see `M_Register_For_Event`).
  The older names in the historical record are superseded aliases for these, stay exactly as they
  were run, and carry the structured parts where those can be inferred confidently. A historical
  team contest carries a third entry size, team, which only the historical record holds; an
  organizer chooses singles or doubles. An event
  carries as many divisions as it contests, and a competitor may enter more than one.
- A division carries its scoring system, from the approved set its discipline publishes. For net
  those are classic side-out scoring, rally scoring, and game-set-match, where games run to four
  points, six games make a set and a match is the best of three sets, so the match structure
  differs by system and the model carries sets as well as games. The tournament director chooses
  per division, competitors are told which system at least twenty-four hours before play, and the
  system stays fixed for every round of that division, which the rules state as a requirement
  rather than a recommendation.
- A division carries its match format: how many games decide a match, the points that win a game,
  whether a game must be won by two, and any points cap. Defaults come from the IFPA published
  rules for that discipline, an organizer may vary them, and the variation is recorded with the
  division's results.
- A division's match format can differ by where the match sits in the draw, because the published
  rules already do this: net's double-elimination default is best of three games to eleven in the
  winners' bracket, a single game to fifteen in the losers' bracket, and best of three games to
  fifteen for the last four matches of the draw, meaning the final, the winners'-bracket final,
  and the last two losers'-bracket matches. The format is therefore set per bracket and per round
  within a division, with the rulebook's pattern offered as the default.
- Divisions can be combined, split, or renamed after entries open, and every entry, draw and
  result follows the change rather than being re-keyed by hand.
- Division setup and every later change to it are audit-logged.

### EO_Manage_Discipline_Entries

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can manage who is entered in each division, including doubles
pairs, so that the draw is made from an accurate entry list.

Success Criteria:

- An entry is one competitor for a singles category and one team for a doubles category, mixed included.
  A team is an entity in its own right: it has its own entry, seed, draw position and result.
- A team entry survives the day: a partner can be added, replaced, or removed after entry, an
  entry can sit incomplete while a partner is sought, and the change is recorded rather than
  overwriting the original pairing silently.
- Every entry links to a platform member, because only members compete; a partner found on site
  creates a free account and is then entered.
- Entries carry the state the day needs: entered, waitlisted, checked in, withdrawn, no-show.
- Entry caps, entry deadlines and withdrawal deadlines are per division.
- Entry changes are audit-logged with who made them.

### EO_Check_In_Competitors

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can check competitors in per division before the draw is made so
that no-shows do not end up in the bracket.

Success Criteria:

- Check-in is per division and per entry, works from a phone at the venue, and shows who is still
  outstanding as the deadline approaches.
- An entry not checked in by the division's check-in deadline is marked no-show and is excluded
  from the draw, and the organizer can reverse that up until the draw is made.
- Check-in state is visible to every organizer of the event at once.

### EO_Seed_Discipline

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can seed a division so that the strongest competitors do not meet
in the first round.

Success Criteria:

- The system proposes a seeding order from the IFPA rankings where the division's discipline
  carries them, and from prior results at the same event series otherwise. The proposal is a
  starting point, never a lock.
- The organizer can set, reorder and remove seeds by hand, and the final seeding is what the draw
  uses.
- The number of seeds is the organizer's choice within what the draw size allows.
- Separation rules are applied when the draw is made: seeds are distributed across pools or
  bracket quarters, and the organizer can additionally ask that competitors from the same country
  or the same club be separated where the entry count allows.
- Seeding into a subsequent round follows the pool result, and defaults to the constraint the net
  rules set: a pool runner-up is seeded no higher than one above the number of pools and no lower
  than twice it, and competitors level on match record are separated by their initial seeding.
- The seeding used for a division is retained with its results, so a later ranking computation
  and a later dispute both have the input that was actually used.

### EO_Generate_Draw

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can generate the draw for a division so that play can start.

Success Criteria:

- A division's draw is one of: round-robin pools that qualify competitors into a main elimination
  draw, a single elimination draw, a double elimination draw, or a round robin that stands alone
  and decides placement on standings.
- A double elimination draw carries a winners' bracket and a losers' bracket, as the net rules
  describe: a first loss moves a competitor to the losers' bracket, a second loss ends their
  run, and the losers'-bracket winner meets the winners'-bracket winner in the final, where the
  unbeaten finalist can take the title in one match. This is distinct from a consolation draw,
  whose winner wins that bracket alone and meets no other bracket's winner.
- Pool play supports uneven pool sizes. Pools default to the sizes the net rules recommend, three
  to five with five avoided where time is short, and the number of pools and the number qualifying
  from each are the organizer's choice, with the rules' default of the top two advancing offered.
- Within a pool, the order of matches defaults to the sequence the published rules set out for
  that pool size, including which pairs of matches are played simultaneously in pools of four and
  five, and the organizer can reorder it.
- An elimination draw supports byes, a consolation or back draw, and a third-place playoff.
- A freestyle division runs on pools throughout rather than on a bracket, and the platform carries
  that shape: pools sized as the freestyle rules recommend, competitors advancing from preliminary
  pools through a qualifying round to a final, running order ranked so the top seed performs last,
  and the option to place competitors from more than one division in a single pool so a panel can
  judge them together while each is placed only against their own division.
- Pool standings are computed and shown: matches played, won and lost, match record, game record,
  total points for and against, and standings points. Placement within a pool follows the net
  rules: match record first, then the head-to-head result where two competitors are level. Where
  three or more are level in a circle that head-to-head cannot break, the rules' own order applies:
  the highest ratio of games won to games lost across every match played in the pool, including
  those against competitors outside the tie, then the fewest points conceded in games won against
  the others in the tie. A tie surviving all of them is surfaced for the organizer to break, which
  is where the rules put it too.
- A draw can be regenerated before its first match is played, and after that it is edited rather
  than regenerated: an entry can be replaced by an alternate, and a walkover, retirement or
  disqualification is recorded on the match rather than by rewriting the bracket.
- Draw generation records the seeding and the method used, and is audit-logged.

### EO_Schedule_Matches

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can schedule matches onto courts and times so that the event runs
without collisions.

Success Criteria:

- The event carries its playing surfaces (courts or fields) and their availability windows, and a
  match is assigned to a surface and a time slot or to a running order on that surface.
- The schedule refuses, or warns on, a competitor assigned to two matches at once, including a
  competitor entered in more than one competition category or division, and a match scheduled before the match that feeds
  it has been played.
- The order of play is publishable and re-orderable during the day, because tournaments run late.
- An official can be assigned to a match where the division uses officials.

### EO_Record_Match_Result

Access: Event organizers, co-organizers, and anyone an organizer designates as a scorer for a
surface or a division.

Story: As whoever is running a court, I can enter a match result from my phone as it finishes so
that the draw advances and spectators see it immediately.

Success Criteria:

- Entry is per game, in the division's match format, and the match's winner and the advancement
  that follows are computed rather than typed.
- A match can also be closed as a walkover, a retirement, a disqualification or a no-show, with
  the reason recorded.
- Entering a result advances the winner into the next draw position and recomputes the affected
  pool standings without any further step.
- The screen is usable one-handed at the side of a court, shows only the match being scored and
  what comes next on that surface, and needs no page hunting between matches.
- A result entered while the connection is down is held on the device and submitted when the
  connection returns, and the person entering it can see which of their results have landed.
- Every result carries who entered it and when.

### EO_Correct_Match_Result

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can correct a result that was entered wrongly so that the draw and
the standings are right, without losing what was originally recorded.

Success Criteria:

- A committed result can be corrected, including after the winner has advanced, and every
  downstream draw position and pool standing recomputes.
- A correction that would unmake a match already played is refused, and the organizer is told what
  blocks it and what to undo first.
- The original result, the correction, and who made each are all retained and audit-logged.

### EO_Configure_Freestyle_Judging

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can set up how a freestyle division is judged so that judges score
into the platform and placings come out of it.

Success Criteria:

- A freestyle division names the judging system it runs. The judging systems are an extensible set
  the platform holds as reference data, so one is added or amended between events without a
  software release. The published freestyle rules are where each system's criteria and formula
  live; the platform implements them rather than restating them.
- The platform computes the systems it carries, and for a system it does not yet carry it records
  the placings and scores the panel produced, on the same path an uploaded result takes. A
  director whose chosen system is not yet computed still runs the division on the platform.
- A judging panel is assigned per pool. Competitors may be assigned to judge other pools, which is
  how tournaments staff a panel, and pool assignments and judging assignments are published
  together so the day can be planned from one sheet.
- A competitor who does not appear for a judging assignment is flagged on the division, and what
  follows is the tournament director's to decide and to record.
- Where a system counts difficulty from add values, the count is entered by two people in the
  roles the rules describe: one calling the add value of each move aloud, one recording it, with
  an explicit correction action for a miscall.
- Judging setup and every later change to it are audit-logged.

### EO_Score_Freestyle_Run

Access: Judges assigned to a pool, and the event's organizers and co-organizers.

Story: As a judge, I can score a run from my phone at the side of the circle so that the standing
updates as soon as the panel has finished.

Success Criteria:

- The screen shows only the competitor being judged and what comes next in the pool, and takes the
  criteria the division's judging system asks that judge for.
- A score entered while the connection is down is held on the device and submitted when it
  returns, and the judge can see which of their scores have landed.
- Once every judge on the panel has submitted for a competitor, the run's result is computed and
  the pool standing updates without a further step.
- A judge can correct a score they entered until the pool closes; after that a correction is the
  organizer's, and both the original and the correction are retained.
- What a panel has completed becomes public; a partly judged run does not.
- Every score carries the judge who entered it and when.

### EO_Print_Tournament_Sheets

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can print the paperwork the day runs on so that the tournament
survives a venue with no usable network.

Success Criteria:

- Printable, page-sized output for: the draw sheet of a division, its pool sheets, blank and
  partly filled match score sheets, the order of play for a surface, and the entry list of a
  division.
- Output is a document the organizer can save and reprint, and it carries the event, competition
  category and division, and the time it was produced, so a stale sheet on a wall is identifiable as stale.
- Printed sheets are produced from the current state of the draw at the moment they are made, and
  producing them changes nothing.

### V_Follow_Live_Tournament

Access: Public. This is the public surface of the tournament-operations build.

Story: As anyone following the event, I can watch the draws, scores and standings update as the
tournament is played.

Success Criteria:

- The event page carries, per competition category and division, the current draw, the pool standings, the completed match
  scores, and what is on court now or next, and it updates as results are entered without the
  reader reloading.
- Each competitor shown links to their platform profile when the viewer can open it, otherwise to
  their public history page where they have one, and carries their country.
- The page is usable on a phone at the venue and readable on a projection screen at the site.
- What is shown is what has been committed by a scorer; nothing provisional is public.

### EO_Finalize_Discipline_Results

Access: Event organizers and co-organizers, for events they organize.

Story: As an event organizer, I can finalize a division so that its placements become the event's
published results.

Success Criteria:

- Finalizing computes every competitor's placement down to last place from the draw and the pool
  standings, applying the IFPA tie convention that tied competitors take the same, lower place and
  the next place is skipped.
- For a freestyle division, the placings come from the final round alone, with earlier rounds
  feeding the seeding rather than the score, and a tie within a pool is broken as the freestyle
  rules direct: counting how many judges placed each tied competitor first, then second, and on
  down, before the shared-placement convention applies to whatever survives.
- Seeding from one freestyle round to the next follows the rules' principle that a competitor
  keeps their seed unless a lower seed beat them in their own pool, so the whole field is re-seeded
  in order before the next pools are drawn.
- The organizer reviews the computed placements and commits them, and committing writes the same
  event results the platform already publishes, so a tournament run natively and a tournament
  whose results were uploaded from elsewhere are indistinguishable to everything downstream,
  including attendance, Active Player grants, participant profiles and ranking computation.
- The match scores that produced the placements are retained with them, not discarded at
  finalization.
- A division cannot be finalized while any of its matches is unplayed, unless the organizer
  records why (an abandoned division, a format cut short) and that reason is retained.
- Finalization is audit-logged, and a finalized division can be reopened by an administrator.

# 5. Club Leader Stories

Club leadership is a flat set of equal co-leaders (up to 5 per club), each with identical club-editing and member-visible-contact powers; there is no separate head-leader role. The member who creates a club becomes its first co-leader. A club is a local group, and a member may be local to more than one place, such as a member who lives in two cities, so a member may hold up to three current club affiliations and co-lead up to three clubs, each of them one of their current clubs.

## 5.1 Club Lifecycle

Club leadership rule: a club should have at least one co-leader, but a club with none is still a valid, persisting entity: it keeps its roster and stays listed, and only a member with Tier 1 benefits may join it. A Tier 0 member's first club join grants an Active Player period, and the co-leaders' join email is the human check on that grant, so a club with nobody to receive it does not take that join. A club is reachable through its co-leaders' member-visible contact emails; there is no separate club-level contact field, so a club with no co-leaders simply has no platform-surfaced contact and no platform-side editor until a member steps up. Such clubs surface on a single low-priority "could use a leader" admin list (an opportunity, not a remediation obligation, with no deadline and no escalation); a current member can volunteer to co-lead (see V_Volunteer_To_CoLead), or an admin can assign one. Governance groups are different: a committee with zero owners is genuinely adrift (see the Group Membership section).

### M_Create_Club

Access: Members who co-lead fewer than three clubs, hold fewer than three current club affiliations, and hold Tier 1 benefits can create a new club. A Tier 0 member without current Active Player status cannot create a club; they first earn Active Player by joining an existing club that has a co-leader (only if never previously an Active Player), attending a qualifying event, or being vouched for.

Story: As an eligible member, I can create a club so that I can become its first co-leader, and organize a local footbag community.

Success Criteria:

- Club creation form includes: club name, description, city, state or province, country, and an optional cover photo. The creator becomes the club's first co-leader, and the club is reached through that co-leader's member-visible contact email; there is no separate club contact field. A club that later loses all co-leaders still persists and surfaces only on the low-priority "could use a leader" admin list (see the Club Lifecycle section).
- A member whose contact email is hidden must agree on the form to show it to signed-in members, and may show their WhatsApp too.
- The club may say the days, time and place it kicks, with the time zone. All are optional; a time needs at least one day and a time zone.
- A club's country is chosen from the country picker and stored as that single canonical name, with an alias or ISO code folded to it, so a club lands on the same country page and in the same duplicate checks as every other club, member and event in that country. A submitted country the picker does not offer is refused.
- A club's city follows the member city rule: entered entirely in lowercase, it is stored with each word capitalized; containing any capital letter, it is stored as entered. The rule applies on creation, co-leader edit, administrator correction, and promotion from a legacy record.
- A club in a country that writes its addresses with states or provinces must name one, and it is stored as the full name ("New York"), with a submitted two-letter code folded to that name. The requirement exists because the country page groups clubs by state or province only when every club in that country has one, so a single club without it flattens the whole country into one list. This is the opposite of the member location rule, where the region is stored as the two-letter code because that column feeds the Official IFPA Roster and a fixed code is the reconcilable form there. The two are deliberately spelled differently and are never joined. A country with no official state or province set keeps a free-text region, which may be blank.
- The same rule holds wherever a club row is created, not only on this form. Promoting a legacy club candidate applies it too: the candidate's own state wins when it has one, since that value descends from the curated club seed, and otherwise whoever triggered the promotion is asked for it, in the onboarding wizard's club card for a member and in the cleanup queue for an administrator.
- Before a club is created, the creator sees every club already recorded in the same city, listed or still an old unconfirmed record. They can view a listed club and join it from its page, say an old record is their club so that it becomes the club they are creating, or say theirs is different and continue. Junk and archived records are never shown.
- Two clubs never share a name within one country, ignoring capitals, accents and punctuation. A club whose name is taken by a listed club is refused, with a link to that club.
- No refusal leaves the creator without a next step.

- The standardised hashtag is `#club_`, the club's country, then a slug the creating member supplies, defaulting to the club's city and its own name where it has one, by the rule in 1.1, and overridable by the member. The country part follows the country chosen on the form and cannot be changed. Where the default is already taken, the creator is asked for another; the platform never adds a number. The slug, typed or made by default, follows the slug rule in 1.1 and is shown to the creator before the club is created when the rule changes what they typed; the whole hashtag is globally unique and at most 100 characters.
- Creating a club requires Tier 1 benefits and grants no Active Player period. A Tier 0 member without current Active Player status cannot create a club and is shown that creating requires Tier 1 benefits, with a pointer to the ways to earn Active Player (join an existing club that has a co-leader, if never previously an Active Player, attend a qualifying event, or be vouched for) or to upgrade their membership tier.
- Leader sees a clear success message when club is created.
- Leader sees clear error messages for validation failures.
- Member becomes the club's first co-leader. A member may co-lead up to three clubs at a time.
- If the authenticated member already co-leads three clubs, the create-club option is not shown in the UI. If attempted via direct URL or API, the member is shown: "You already co-lead three clubs, the most a member can lead. To create a new club, step down at one of them first." A member who already holds three current club affiliations is refused for that reason instead, and is asked to leave one first.
- Club display names are not required to be globally unique (for example the name could be "Hacky Crew"). Two clubs may share the same display name. The standardised club hashtag, globally unique, is the canonical identifier. The UI makes the club hashtag visible at creation so leaders understand it is the persistent unique handle.
- The creator may upload a cover photo when creating the club, and any co-leader may add, replace or remove it later from the club's page. The photo is an ordinary photo owned by whoever uploaded it and carries the club's hashtag, so it also shows in the club's gallery. It shows as the cover only while it is active and still carries the hashtag; replacing it leaves the earlier photo in the gallery. The success message after creating the club names its hashtag.

### CL_Edit_Club

Access: Club leaders can edit their club's information and settings.

Story: As a co-leader, I can edit club information so that I can keep club details current.

Success Criteria:

- Co-leaders can edit all club information except the club's hashtag and its country. The hashtag is the club's permanent handle and the address of its page; the country is set when the club is created, because a club does not move between countries. Only an administrator changes either, under A_Correct_Club_Data, to correct a mistake. The co-leader's tools on the club page link to the contact form with the Club hashtag correction category chosen and the club named (`M_Contact_IFPA_Admin`).
- The club may say the days, time and place it kicks, with the time zone. All are optional; a time needs at least one day and a time zone.
- A change of name or city gets the same duplicate check as creating a club: a name already taken in the country is refused with a link to that club, and another club in the same city asks the co-leader to confirm theirs is different. A name held only by an old footbag.org record, which has no page, also asks and never refuses, because an editor cannot take the record over as a creator can.
- All edits audit-logged with leader ID, each changed field's before and after value, and timestamp.
- Co-leaders see a clear success message when the club is updated.

### CL_Mark_Club_Inactive

Access: A co-leader can mark the club inactive or reactivate it later.

Story: As a co-leader, I can mark my club as inactive so that it's hidden from active listings but preserved for history.

Success Criteria:

- Inactive clubs hidden from public club directory.
- Inactive clubs still accessible via direct link.
- Club members' `member_club_affiliations` rows are preserved with `is_current=1`; the club detail surface shows a warning that the club is inactive.
- A co-leader can reactivate the club at any time.
- Inactive status change audit-logged.
- An inactive club is off the public club list and comes back the moment anyone joins, claims or reactivates it. Any co-leader may make a club inactive at any time, and that is what a club that has simply finished gets. Making the club inactive is the co-leader's only lifecycle action on the club record; archiving is for a junk club record, is terminal, and is an admin action.

## 5.2 Leadership Management

### CL_Manage_CoLeaders

Access: Any co-leader can view the current co-leaders and step down. A member becomes a co-leader by volunteering (see V_Volunteer_To_CoLead) or by administrator assignment (see A_Reassign_Club_Leader). Co-leaders are equal; a co-leader cannot remove or modify another co-leader. Removing another co-leader is an admin action (see A_Reassign_Club_Leader).

Story: As a co-leader, I can see the current co-leaders and step down, so that I help maintain my club's leadership team.

Success Criteria:

- Any co-leader can view the list of current co-leaders by name.
- A co-leader can step down at any time via the member dashboard. Stepping down removes only the co-leader role, not club membership; if they were the last co-leader, the club becomes leaderless (a tolerated state per the Club Lifecycle section).
- A co-leader cannot remove or modify another co-leader; that is an admin action (A_Reassign_Club_Leader).
- All co-leader actions (step down, admin removal) are audit-logged, and the acting co-leader sees a clear success message.
- All co-leaders are displayed on the club detail page to authenticated members only; a visitor sees no names. Each co-leader's contact email is visible to authenticated members; the co-leader agreed to that before taking the role, and the email cannot be hidden while the role is held. A co-leader's WhatsApp shows to authenticated members only if that co-leader opts in.
- After any co-leader change, a club with at least one co-leader is reachable through that co-leader's contact; a club with zero co-leaders is leaderless (tolerated per the Club Lifecycle section) and surfaces on the single low-priority "could use a leader" admin list under the "Needs Leader" label.

### V_Volunteer_To_CoLead

Access: A member with Tier 1 benefits (Tier 1+ or Active Player) who belongs to the club, or can join it, and who co-leads fewer than three clubs, can volunteer to co-lead it.

Story: As a current member of a club, I can volunteer to become a co-leader so that a club without one gains a co-leader and any club can grow its leadership.

Success Criteria:

- One service operation backs the volunteer write, reached via the standing "volunteer to co-lead" affordance on the club detail page. The admin "contact members" action in the cleanup queue (A_Periodic_Club_Cleanup) sends an invitation that routes members to the standing affordance; it is not a separate write path.
- Eligibility (all required): the member is a current, confirmed affiliate of the club, or joins it in the same step under every rule of joining, the three-current-club limit included (Tier 1 benefits are those held before that join); has Tier 1 benefits; co-leads fewer than three clubs; the club has fewer than 5 co-leaders; the member is not already a co-leader of this club.
- Volunteering is immediate: an eligible member self-adds as a co-leader of any club, at any time, whether the club is leaderless or already has co-leaders. There is no approval step.
- On a self-add to a club that already has co-leaders, all existing co-leaders are notified that the member joined the leadership. Every volunteer add is audit-logged.
- The new co-leader gains club-editing permissions, and their contact email becomes visible to authenticated members (a volunteer whose email is hidden must agree to show it first; it cannot be hidden while the role is held). The member may additionally opt their WhatsApp visible.
- A member who already co-leads three clubs is shown the three-club limit and directed to step down at one of them first; the standing affordance is not offered to them.
- When a club becomes leaderless, it surfaces in the admin club-cleanup queue (A_Periodic_Club_Cleanup), where an admin can send the volunteer-to-co-lead invitation to the club's current members or park the item; the standing affordance remains available for members to self-volunteer at any time.
- The standing club-page affordance is shown only to a viewer who meets the eligibility rules above.

# 6. Group Owner Stories

<< V2 SCOPE >> Group ownership ships with native groups in v2; not part of the v1 launch.

Group Owners are members designated by an Admin at group creation time. Owners can invite co-owners who share identical group management permissions. Owner permissions are group-scoped: owning one group grants permissions only for that group. Members may own multiple groups simultaneously.

The group lifecycle (create, archive) is Admin-controlled and lives in `A_Create_Group` and `A_Archive_Group`. Owners do not create or archive groups. Owners can leave the group they own via `GO_Leave_Group` subject to the sole-owner promotion-first rule.

A `type='board'` group is the exception to owner-managed rosters. Its membership reflects board standing, which only an administrator confers, so adding and removing members is an administrator's act and never an owner's, and the governance fields on a roster row (`office`, `is_voting`, `seat_basis`, `seat_reference`, `term_start`, `term_end`, `display_order`) are set only by an administrator through `A_Manage_Group_Roster`. A board group's owner still edits the group's description and notes, configures its mail, and manages co-owners.

## 6.1 Group Management

### GO_Edit_Group

Access: Group owners (including co-owners) and Admins can edit the owner-managed group fields.

Story: As a group owner, I can edit my group's description and member-facing notes so that I keep the group's purpose and announcements current.

Success Criteria:

- Owner can edit: description (long-form text) and short member-facing notes (e.g., next meeting time, agenda link).
- Owner cannot edit: name, type, official, policy (public/private), restrict_membership, email_enabled, state, parent_group_id. Those properties are Admin-only via `A_Edit_Group_Properties`.
- Co-owners can edit all owner-editable fields.
- All edits are audit-logged with actor identity, each changed field's before and after value, and timestamp.
- Owner sees a clear success message on save and clear validation errors otherwise.

### GO_Manage_Members

Access: Group owners (including co-owners) and Admins can add or remove members of the group. On a `type='board'` group this story is Admin-only: its roster grants Tier 3, which is not an owner's to confer.

Story: As a group owner, I can add or remove members of my group so that I maintain the group's roster.

Success Criteria:

- Owner can add a Tier 1+ member to the group via member search.
- Owner can remove any current member from the group, subject to the sole-owner protection (an owner cannot remove the only owner; a successor must be promoted first via `GO_Manage_CoOwners`).
- On a `type='board'` group the add and remove actions are not offered to owners at all; the roster is managed by an administrator through `A_Manage_Group_Roster`, which also sets the governance fields on each row.
- On every other group, a row added here carries `is_voting=0`, empty `office`, `seat_basis`, and `seat_reference`, `term_start` set to the add date, and no `display_order`; those fields exist for governance groups and are set by an administrator where they apply.
- Add and remove behavior applies regardless of the group's `restrict_membership` flag; the flag controls only self-join, not owner-driven adds.
- If the group has an enabled `MailingList`, an added member is a recipient of it and a removed member is not, from the moment the roster change commits, because the list resolves its recipients from the current roster.
- Adding a member sends a notification email to the added member and to all current owners.
- Removing a member sends a notification email to the removed member and to all current owners.
- Removing a member sets `is_current=0` and stamps `term_end`; the row and its governance fields are retained, because the group's past composition is part of its record.
- All add and remove actions are audit-logged with actor identity, group ID, target member ID, action, timestamp.
- After any roster change, the system re-evaluates group operability and creates or updates a "Group Needs Owner" admin work queue item if the owner count is zero.

### GO_Manage_CoOwners

Access: Any owner of a group can manage co-owners for that group.

Story: As a group owner, I can add, view, and remove co-owners so that I share group management responsibility. A group owner cannot remove themself if the only owner; they must first promote someone else.

Success Criteria:

- Any owner can add co-owners via member search; co-owners must be Tier 1+ members (consistent with the Tier 1+ floor enforced for initial owners in `A_Create_Group` and for added members in `GO_Manage_Members`). A group carries as many owners as its work needs.
- System sends an email to a new co-owner with: group name, owner responsibilities.
- Co-owner gains identical group management permissions as the original owner.
- Owners can view the list of all current co-owners; list shows display name, date added.
- Co-owner can opt out of the owner role via the member dashboard.
- The UI hides the remove-self action when the current authenticated owner is the sole owner of the group.
- All co-owner actions are audit-logged.
- After any owner-roster change, the system re-evaluates group operability and creates or updates a "Group Needs Owner" admin work queue item if the count is zero.

### GO_Configure_Email_Settings

Access: Group owners (including co-owners) and Admins can configure the group's mailing-list behavior, when email is enabled by Admin.

Story: As a group owner, I can configure how my group's mail behaves so that group communications match the group's working style.

Success Criteria:

- Configuration view is available only when the group has email enabled by Admin (`email_enabled=true`).
- `subject_prefix` and `restricted_sending` have one owner between them and one seeding point: the administrator sets their initial values when enabling the group's mail in `A_Create_Group` or `A_Edit_Group_Properties`, and the group's owner maintains them from then on. Only an administrator enables or disables the mail itself.
- Owner can toggle `restricted_sending` (bool, default true for group lists). When true, only current group members can compose messages to the group via `M_Email_Group`. When false, any Tier 1+ member may compose.
- Owner can set `subject_prefix` (string, max 32 chars, may be empty). When non-empty, prepended to outgoing subjects in the form `[prefix] subject`.
- Owner cannot enable or disable the group's mail. That is Admin-only via `A_Edit_Group_Properties`.
- The group's list sends from a no-reply identity and the owner cannot change it, because a reachable reply address would take part of the group's record off the platform.
- All configuration changes are audit-logged with actor identity, group ID, timestamp, and each changed field's old and new value.

### GO_Leave_Group

Access: A group owner can leave the group they own, subject to the sole-owner promotion-first rule.

Story: As a group owner, I can leave my group so that I am removed from it. If I am the sole owner, I must first promote a successor via `GO_Manage_CoOwners`.

Success Criteria:

- If the owner is the sole owner of the group, the leave action is disabled with an explanation pointing to `GO_Manage_CoOwners`.
- If the owner has co-owners, the leave action proceeds with the same semantics as `M_Leave_Group` and additionally removes the owner role row in the same transaction.
- All actions are audit-logged.

# 7. Administrator Stories

Administrators are member volunteers with elevated privileges for platform operations, content moderation, and system configuration. Administrators are assigned manually and are granted Tier 2 on appointment when they hold less, at no charge, because administrators are unpaid volunteers and nobody should have to pay for a membership tier in order to do volunteer work for IFPA. All admin actions that modify data are audit-logged with admin ID, action type, and timestamp, and with a reason where the action's own story asks for one. There is no UI for becoming an Admin, as this is done usually by another Admin, but could be done also by a System Administrator (a developer role not a user role) in order to grant system privileges.

## 7.1 Event and Payments

### A_Approve_Sanctioned_Event

Access: Only admins can approve an event's sanction request. A single administrator decides, working the review checklist below; where a request needs an IFPA ruling rather than an administrative decision, the administrator coordinates with the IFPA secretary outside the platform and records the outcome in the approval reason. Paid registration is enabled only after an event's sanction request is approved, so an event that charges fees is always a sanctioned event; a sanctioned event that charges nothing is the ordinary case and needs no payment configuration.

Story: As an admin, I can approve or reject an event's sanction request, and with it any payment configuration the organizer has proposed, so that sanctioned events meet IFPA's requirements.

Success Criteria:

- Review event details, the organizer's sanctioning attestation, the organizer's statement of where the event differs from the official formats and judging systems, every answer to the request-form questions (`EO_Request_Sanction`), and any fee structure in the approval queue.
- See the event's competition categories and divisions, each division with its game, entry size, gender, class, and whether it offers prize money.
- Review checklist: a sanctioned tournament must offer a Women's division and an Intermediate division in every competition category it offers. A request cannot be submitted while any is missing, and an approval is refused if the divisions have changed since, naming what is missing; the administrator may reject with that reason.
- Approve, with an optional reason, or reject with a mandatory one.
- On approval: event status changes to `reg_open`, payment configuration enabled where the organizer configured fees, Email sent to all event organizers to confirm. The approval email links to the published sanctioning guidelines (`/ifpa/sanctioning-guidelines`), states that the event may now use the IFPA logo in its publicity, and points to the logo download on that page. Event will appear in Upcoming Events list. Approval of a public event emits one news item announcing the sanctioned event (`V_View_News_Feed`).
- On rejection: event status returns to `draft`, Outbox sends organizer notification with reason, and the organizer can revise and resubmit.
- Payment approval is event-specific configuration, not persistent eventOrganizer permission (which is separate).
- All approval actions logged.
- Admin reviews pending sanction requests in the admin work queue, where submitting a request raises an item; the event itself holds `pending_approval` status until the decision is made.
- Admin can see: event details, organizer history, the organizer's sanctioning attestation, fee amount where fees are configured, organizer tier status.
- Approval marks the event as sanctioned, and enables paid registration when the organizer configured fees.
- A single administrator's approval completes the decision; no second approver and no in-app committee step is required.
- All approval/rejection decisions audit-logged with admin ID, decision, any reason given, timestamp.
- Admin cannot approve sanction if organizer lacks Tier 2 or Tier 3 status.
- An administrator who organizes the event cannot approve or reject its sanction request; the platform refuses and says another administrator must decide.
- Admin sees a clear success message when approval/rejection completes successfully.
- Admin sees a clear error message when action fails, including a short explanation.
- The actual payment of funds to the bank account the event's organizers designate happens outside of this system by the IFPA Treasurer, who agrees the payee with the organizers directly; the platform stores no bank details.

### A_Reconcile_Payments

Access: Only admins can review payment reconciliation and view the complete list of inbound payments.

Story: As an administrator, I can view all inbound payments (donations, membership fees, and event registrations) and see a separate list of reconciliation issues, so that I can confirm our records match Stripe, investigate discrepancies, and, when needed, see donation comments in context.

Success Criteria:

- There is an admin-only All Payments view that lists all inbound payments recorded by the system, including donations, membership purchases/upgrades, and event registration fees.
- The All Payments view allows filtering and sorting by type, date range, status, member, event, and payment reference, and shows at least: type, date, amount, currency, status, the related member by name, the related event where the payment is a registration fee, resolved through the registration that carries both, and Stripe payment reference. Clubs take no payments, so no payment carries a club.
- When a one-time payment was made in another currency, the payment details show the amount charged in that currency beside the US dollar amount.
- For donation payments, the admin can see the member’s donation comment as a read-only field when viewing payment details, so that reconciliation and investigations can take the comment into account without allowing admins to edit it.
- A nightly worker (or equivalent scheduled job) performs reconciliation against Stripe (or the payment provider) and records mismatches (for example missing webhooks, amount discrepancies, status mismatches, or unexpected duplicates).
- The Reconciliation Issues view includes a status filter with options: Outstanding (default) / Resolved / All. Resolved reconciliation issues show: admin who resolved the issue, resolution timestamp, resolution note explaining action taken. This allows multiple administrators to see what reconciliation issues have already been handled and by whom.
- A periodic summary is sent at the configured cadence (default: every 30 days, keyed by `reconciliation_summary_interval_days`) to the IFPA treasurer contact address (`ifpa-treasurer@footbag.org`, from the canonical address list in the design decisions), carrying outstanding discrepancies oldest first and the ones resolved during the period, each naming who resolved it and when, and stating which provider mode the last pass compared and how many local rows of the other mode it set aside. It also lists every live donation completed during the period that carries a donor comment, with its date, amount and currency, the donor's name, and the comment, so that any purpose a donor named reaches the Treasurer. It also lists each carried-forward reconciling item: a discrepancy resolved earlier and still present with unchanged figures, with its resolution note, who resolved it and when. It is sent every cadence whether or not anything is outstanding: the reader answerable for the money has no scheduled-job health surface, so for them silence and a job that died months ago look identical, and the nil report is what tells them the check still runs. It is written for a non-technical reader, with amounts carrying their currency and plain descriptions rather than issue-type codes. The recipient is a fixed platform address with no application write path; who reads that mailbox is an IFPA decision recorded outside the platform.
- There is an admin-only Financial Reports view, open to every administrator. Every daily reconciliation run leaves a report, retained with the run: the window and provider mode it compared, how many local rows of the other mode it set aside, what each pass found, the issues it raised, the issues resolved since the previous run and by whom, the carried-forward reconciling items, and gross totals by category and currency counting live rows only. The view lists the reports newest first and an administrator opens any one of them; the newest is what the site shows as the current state of the money, refreshed by the next run. The view also shows when the emailed digest last went out, when the next is due, and the address it goes to. The email is a copy of the newest report at the cadence; nothing depends on it being read, because the same report is on the site the morning after every run. The view is read-only and offers no state-changing control.
- The All Payments view, the Financial Reports view and the Stripe dashboard state that processing fees, payouts and net proceeds are read at the payment provider, which is the book of record for money movement; the platform's figures are gross, dated by charge, and are not expected to match a bank deposit.
- << V2 SCOPE >> With PayPal as a second provider, every payment and reconciliation issue carries its provider, and the All Payments and Reconciliation Issues views filter by it. The nightly reconciliation compares each provider's payments against that provider's own records, PayPal's included, allowing for PayPal's reporting delay before a missing PayPal transaction is raised; the periodic summary and the Financial Reports break their figures down by provider, and each provider is the book of record for its own money movement.

## 7.2 Data Management

### A_Override_Member_Data

Access: Only admins can override member data in exceptional cases where manual correction is required, for example, to fix a data bug, clean up if a member dies, or delete a bogus registration.

Story: As an Admin, I can manually override member data in exceptional cases so that I resolve issues, correct errors, or anything else allowed by the system.

Admin can delete member accounts that violate registration rules (real full name, correct location; the location is collected during onboarding, not at registration) upon discovery. This is designed for exceptional cases where a member account was created with invalid data (fake name, bogus location) that was not caught by initial validation. Member receives notification email that account was deleted for policy violation."

Success Criteria:

- Admin member management is a single admin-only surface: a member lookup and a per-member detail view. Every other admin action on an individual member is reached from that detail view rather than from a page of its own, including the tier change, the Active Player expiry correction, the deceased marking, and the member history in A_View_Member_History. A question to a member is not reached from here: it belongs to the work-queue item that raised it, so that the answer returns to where the administrator was already working.
- The lookup finds a member by login email or by a fragment of the display name, and a pasted profile address also finds its member, matching the admin lookup the payments views already use. It reads the whole member population rather than the member-facing search view, because an admin must reach members that view excludes by design: members who opted out of member search, members inside the deletion grace period, and deceased members whose flag may need reversing.
- For an administrator the lookup also searches every old footbag.org account, claimed or not, and every historical-person record, and shows each kind in a group of its own, labelled member accounts, old footbag.org accounts and historical records, so it is always clear which is which. A name also matches its common nickname forms (Dave for David), from the curated given-name variants the claim matching uses. An old account is found by a fragment of its name, its username, its old account id or an exact email address; a historical record by a fragment of its name or its person id. A claimed account or record links to the member who holds it.
- The member detail view is admin-only and may show the member's owner-and-admin-private fields, including birth date, gender, and contact fields, because it sits at the internal-and-admin-only sensitivity level. It shows the member's identity, membership standing, account state, and identity links, and links to their public profile.
- Admin can correct a member's display name from the member detail view. The corrected name passes the same validation a name passes at registration, so a correction is not a way to take a name registration would refuse. The correction takes an optional reason, is audit-logged with the old and the new value, and leaves the member's profile URL unchanged, since a profile URL correction is a separate request.
- The correction covers the member's recorded legal name as well as the display name, in one action with one optional reason and one audit row carrying every before-and-after value. The recorded family name is the anchor the display-name rule and every claim path match on, and the member's own surfaces leave it to an administrator to correct, so correcting the display name alone would leave the two drifting apart and hold the member to a name they no longer carry. The correction re-runs no identity matcher, and it neither creates nor unwinds an identity link the member already holds.
- A name or country correction also corrects the competition record the member holds, and the results and records that carried the old name: one person has one name. The record takes the display name, never the legal name.
- Admin can replace a member's login email, after confirming who is asking, with a reason and a preview. It takes effect at once, ends the member's sessions and unused links, and tells both addresses. The member gets back in through the password reset.
- Admin can send a password reset link to a member whose address bounced or was marked as spam, which first lifts the mail provider's block on that address. It clears neither mark, is audit-logged, and is how a member who cannot log in gets back in.
- Admin can undo the claims a member confirmed, with a reason and a preview of what is removed, without a dispute. The member is emailed that the old records were removed, the tier they now hold, any honor removed with the records, and the reason. An administrator cannot undo their own.
- Admin can correct a member's profile URL from the member detail view, as a separate action from the name correction. The corrected URL passes the same rules a profile URL passes at registration. The member's uploader hashtag moves with them, so their uploaded media and the galleries built on that hashtag keep resolving, and so does their player hashtag, so media crediting them keep crediting them; the preview says so, and a correction whose new player hashtag is already in use is refused. Gallery identifiers, which were fixed when each gallery was created, keep the spelling they were created with. The correction takes an optional reason and is audit-logged with the old and the new value. The old URL stops resolving and nothing redirects from it, so a link the member has already shared leads nowhere, and the surface says so before the correction is made.
- When an administrator opens the member record from the member's open contact request for a name or profile URL correction, that correction's form starts with the reason "Requested by the member through the contact form on 3 December 2026.", carrying the request's own date, which the administrator can change or clear. The member's message is never copied into it.
- The system member account is reached and corrected through this surface like any other member. It is exempt from the reserved-word rule that refuses a name claiming an official IFPA or site role, because that rule refuses a name asserting a position its holder does not hold, and the platform's own account is the one holder of that position. Every other name rule applies to it unchanged. Its login email is never set here, because nobody logs in to it.
- Auditing on this surface records the writes: every correction appends an audit row naming the administrator, the member, any reason given, and each value before and after, except that a login email replacement records neither address. Opening the member record is an administrator surface read and is treated as every other administrator surface read is.
- Admin can change membership tier from the member detail view to any of the three membership tiers: `tier0`, `tier1`, `tier2` (using canonical database string values). Director standing (`tier3`) is not set here: it is governance standing rather than a membership tier, and it is conferred in one place, through `A_Grant_HoF_BAP_Board_Status`, which also records the tier the member returns to and sets the board badge. For a sitting director the tier change is refused, naming that story's control as the place to end board standing first. Raising a Tier 0 Active Player ends their Active Player period, as buying the tier does; otherwise Active Player status is managed separately from membership tier. Neither is changed on a deleted account.
- Admin can correct the Active Player expiry date when needed for exceptional remediation, with audit logging, and with a reason that is mandatory when the date is made earlier or the standing is ended, and optional otherwise.
- The member's own profile is the ordinary path for every field they can edit themselves, and an administrator does not use this surface for routine editing on a member's behalf. An administrator can correct any of those fields when the member cannot: a data bug, a member who has died, an account whose holder can no longer reach it, or a value the member's own surface will not accept. Every such correction carries an audit row with the value before and after, and an optional reason, mandatory when the bio is cleared. The member's bio is their own words: an administrator can clear it but does not rewrite it. Display name corrections require admin action (contact IFPA).
- A member's own words are cleared, withdrawn or redacted, never rewritten under their name. This covers the bio and every other member-authored text an administrator can remove; each removal takes its own reason and audit row. A club note, an answer to an administrator's question, the text of a media report and the stored copy of a sent announcement are not public, and have no removal of their own. A donation comment is the exception: it is kept with the gift permanently (`M_Donate`).
- Event results are not corrected here: they go through `A_Fix_Event_Results`, which names the published evidence for each correction.
- Reason field for manual adjustment, mandatory when the tier is lowered and optional otherwise (typically: payment issue resolution, error correction). A tier is changed here only to put a mistake right, never to give a member a tier they have not paid for or earned.
- Confirmation dialog before applying with member name, old tier, new tier, and any reason given.
- Every correction on this surface previews before it writes, and the confirmation names any reason given and every changed value before and after.
- Every correction to a member's name, profile URL, profile fields or Active Player expiry emails the member, naming what changed and any reason the admin gave, and never the values themselves, because the address on file may be exactly what was wrong.
- Member receives email notification of membership-status change with key points: new membership tier, Active Player status or expiry where changed, and any reason given.
- All manual data overrides audit-logged with admin ID, member ID, old values, new values, any reason given, timestamp.
- Admin can delete a registration that breaks the registration rules from the member detail view, with a mandatory reason. The preview names everything that goes before anything is written. The deletion is refused for an administrator, the platform's own system account, and an account already deleted or erased, and the control is not offered for them. Any recurring gift is cancelled, one audit row names the administrator and the reason, and the member is emailed that an administrator deleted the account, with the reason, unless they are deceased or their mailbox is undeliverable. Otherwise it is the same deletion a member's own request performs (M_Delete_Account): media gone at once, upcoming registrations withdrawn, sign-in ended, and personal data purged after the grace period.
- Admin sees a clear success message when adjustment completes successfully.
- Admin sees a clear error message when adjustment fails, including a short explanation.

### A_Restrict_Member_Account

Access: Only admins can restrict or lift the restriction on a member's account.

Story: As an Admin, I can restrict an abusive member's account at once, so that the member cannot act on the site while the IFPA board decides under Article X of the IFPA bylaws whether to suspend or expel them.

Success Criteria:

- The restriction is reached from the member detail view (`A_Override_Member_Data`), takes a mandatory reason, and previews before it writes, naming what it does.
- A restriction ends every session the member holds and refuses every later sign-in, including through an email-verification link. A sign-in with the correct password tells the person the account is restricted and that the email IFPA sent explains why and how to respond; a wrong password gets the ordinary refusal.
- A restriction is protective, not a sanction: it changes no membership tier, cancels nothing, and leaves the member's public profile, media, results and published Community posts and blog posts as they are, since content is either fully public or removed item by item through the moderation actions.
- An announcement the member has waiting for administrator approval is returned when the restriction is applied, whichever places it was meant for.
- The member is emailed that the account is restricted, with the administrator's reason, that the IFPA board decides any further action under Article X, and how to respond. The email carries everything the member needs, because a restricted member cannot sign in to read anything.
- Lifting the restriction is the same shape: from the member detail view, with an optional reason, a preview, an audit row and an email telling the member they can sign in again. A restriction set by a board suspension cannot be lifted by an administrator, because the board's decision is final; it lifts on the suspension's end date (`SYS_Apply_Membership_Discipline`).
- An administrator cannot restrict their own account, another administrator, the platform's own system account, or an account already deleted, and the control is not offered for them.
- The restriction and its lifting each append an audit row naming the administrator, the member and the reason, which is optional for the lifting. The restriction is visible to administrators only; nothing on any public or member-facing page shows it.

### A_Record_Membership_Discipline

Access: Only admins can record a membership discipline decision, and only one the IFPA board, or a committee or person the board authorizes, has already made under Article X of the IFPA bylaws.

Story: As an Admin, I can record the board's Article X decision on a member, so that the site carries out a suspension or expulsion and keeps the record the bylaws require.

Success Criteria:

- The decision is recorded from the member detail view with: who decided, the date the member was given notice, the date of their opportunity to be heard, the decision date, the outcome (suspended until a date, expelled, sanctioned in some other way, or no action), the reason, the reasons given in the notice, and the member's response as they sent it, or none received. It previews before it writes.
- The platform records the decision; it does not run the notice or the hearing. For a suspension or an expulsion it refuses a decision date less than 15 days after the notice date, and a date of the opportunity to be heard less than 5 days before the decision date, which is the date the decision takes effect, as Article X Section 3 requires.
- A suspension restricts the account (`A_Restrict_Member_Account`) until its end date, when it lifts by itself. Until then the member is left off the Official IFPA Roster and its totals, because the bylaws say a suspended person is not a member; their tier is kept. An expulsion deletes the account through the same deletion an administrator's deletion performs (`A_Override_Member_Data`) and bars its email address from registering again. Any other outcome lifts a standing restriction, since the board has ruled. A decision dated before one already on file is recorded and changes no restriction, unless it is an expulsion. After an expulsion no other decision can be recorded, because the board's decision is final.
- The member is emailed the decision and the reason, and, unless the board took no action, that any challenge must be brought within one year. The email says the account is restricted, or no longer restricted, only when that is so. An expelled member's email says the account is deleted and the address cannot register again, in place of the ordinary deletion notice.
- A barred address is held only as a keyed hash, never as the address itself.
- The decision appends an audit row naming the administrator, the member and the outcome, carrying neither the email address nor the member's own words. The member detail view lists the member's recorded decisions and any restriction, to administrators only.
- A decision record is kept until one year after the member's personal data is purged, the bylaws' window for challenging it, and then deleted; a barred-address hash is kept indefinitely.
- An administrator cannot record a decision on their own account, another administrator, the platform's own system account or an account already deleted.

### A_Message_Member

Access: An IFPA administrator can send a direct message or question to a specific member, in one click from the work-queue item that concerns them. Members read and answer in-app; the channel never carries message content over email.

Story: As an Admin, I can send a member a message or question and receive their answer back in my work queue, so that I can resolve an account or data-quality matter that needs the member's input (for example, asking a member who cannot find their old records to confirm the date of birth the matcher runs on) without falling back to out-of-band email and without exposing private data.

Success Criteria:

- A work-queue item that needs the member's own answer surfaces an "Ask the member" control, opening a composer with a subject and an admin-authored message body (up to 2000 characters). The control is offered on any item that resolves to exactly one live member, because that resolution is what makes the recipient unambiguous; there is no list of eligible matters. The administrator also chooses how the member answers, from the structured answer kinds the platform holds: acknowledge, or confirm and correct a date of birth. The member link-help request is the case that motivated the channel, being the one only the member can settle: they are the only source for which record is theirs, and for the date of birth that corroborates their old account in the administrator's view of their candidates before the administrator applies the link. There is no free-standing composer: a question always belongs to the item that raised it. The control is offered only for a member; no card, queue item or admin surface refers to a prospective member. It is withheld outright for a member who has died: their account and their mailbox both outlive the marking until the cleanup pass reaches them, so nothing else would stop a question and a nudge email being sent to them. It is withheld for a restricted member too, who cannot sign in to read or answer it (`A_Restrict_Member_Account`).
- A member work-queue item that needs the member's input deep-links into the same composer, prefilled, and records the message's link to that originating item.
- Sending writes one `member_messages` row (recipient member ID, sender admin ID, the originating `work_queue_items` ID, subject, purgeable message body, expected answer kind, `status='sent'`, created timestamp) and one `audit_entries` row (`actor_type='admin'`, `action_type='member_message.sent'`, `metadata_json` carrying the expected answer kind and the body length; never the body).
- The item's status is unchanged while it waits. Its card reports how long the question has been outstanding, so an administrator reading the queue can see the matter is blocked on someone outside it. A parked status was considered and rejected: it would hide the row from the de-duplication probe and from both close paths.
- The member receives a content-free email nudge to their verified login address ("An IFPA administrator has sent you a message. Log in to read it."). The message body never appears in email, because it may concern date of birth, which is owner-and-admin private.
- An unanswered message appears as a needs-attention-now item on the member's own profile, which is their dashboard and where signing in lands them, carrying the cross-page banner that urgency level brings with it (`M_View_Dashboard`). The item names that an IFPA administrator has a question and carries no part of it; the private body is read and answered on an owner-only page of its own.
- The read and answer surface is owner-only and slug-scoped; a slug mismatch returns 404 (anti-enumeration), matching the owner-only-slug pattern used elsewhere.
- The member answers with the structured control the message specifies (Acknowledge, or Confirm/Correct date of birth, a correction writing the new value back to the member's record through the owning service), plus an optional free-text note up to 2000 characters.
- Answering sets the `member_messages` row to `status='answered'` and records the structured outcome (acknowledged, confirmed, or corrected; the corrected date itself is written only to the member's record), the optional note (purgeable), and the answered timestamp; it clears the login prompt and the banner. Closing the item ends an unanswered question: it leaves the member's dashboard and banner and can no longer be answered.
- The member's answer returns to the admin as a work-queue item, routed per the Global Behaviors work-queue rules (any notification names the task type and links to the item; no member data). A message that originated from a work-queue item reactivates that original item with the answer attached rather than creating a duplicate.
- The admin sees in one place the question they asked, the structured outcome, the member's optional note (escaped on render), and the timestamps. A date-of-birth correction needs nothing from the administrator: the member owns that field, so their answer writes it through the service that owns it, in the same transaction that records the answer, and the card reports whether they confirmed the date or corrected it.
- HTML, unicode, and other adversarial input in the member's free-text note is cleaned like every other member request, held in the purgeable column, and escaped when rendered on the admin surface, matching the `M_Contact_IFPA_Admin` handling.
- The message body and the member's note are owner-and-admin-private content held in purgeable columns; both are cleared on account erasure and on the deceased contact-scrub, each appending an `erasure_log` row, consistent with `birth_date` and other Sensitivity-4 handling.

### A_Grant_HoF_BAP_Board_Status

Access: Only admins can grant Hall of Fame (HoF), Big Add Posse (BAP), and IFPA Board status to eligible members.

Story: As an admin, I can grant special status badges to a member if they qualify.

Success Criteria:

- Admin can select member and grant Hall of Fame (HoF) or Big Add Posse (BAP) status flags (assuming they qualify per IFPA criteria). HoF and BAP badges are permanent lifetime honors that persist indefinitely. The act of assigning either badge automatically grants Tier 2 membership. If the member is Tier 3 at the time, the member remains Tier 3 while governance status is active and the underlying membership tier is set to Tier 2 for later reversion. Granting these badges sends a congratulatory email to the member.
- The IFPA Board flag (Tier 3 governance status) is temporary and applies only while the member is an active board member. When the IFPA Board flag is set active, the system sets the member's membership tier to Tier 3 (IFPA director) and records the underlying membership tier for later reversion. If a Tier 0 member becomes Tier 3, the underlying membership tier is set to Tier 1 and any current Active Player status ends. When the IFPA Board flag is removed (member no longer on board), membership tier reverts to the underlying tier: Tier 1 if the member entered Tier 3 from Tier 0 or Tier 1, or Tier 2 if the member entered from Tier 2, Hall of Fame, or BAP. An administrator never reverts below Tier 2 by this removal: where the underlying tier is Tier 1, the role's Tier 2 is granted in the same transaction. All Board flag changes and resulting tier changes are audit-logged.
- Badges are visible on member profile and anywhere member tier is displayed.
- The IFPA Board flag is temporary, as long as the member is an active board member only.
- A member marked deceased, a member the board has suspended or expelled and the platform's own account cannot be put on the board: the search leaves them out and the form refuses them with a plain message. An administrator's own restriction does not prevent it, and taking a director off the board is never refused for these reasons.
- This story is the one control that confers or clears board standing; marking a member deceased also ends it (`A_Mark_Member_Deceased`). The member record's tier control sets the three membership tiers and not this one, because director standing carries a badge and a record of the tier the member returns to that a plain tier correction would not write.
- << V2 SCOPE >> Where a `type='board'` group exists, setting a member's standing adds their roster row and clearing it ends that row, in the same transaction, so the published roster and the standing can never disagree; the roster reflects standing and never confers it (see `A_Manage_Group_Roster`).
- Admin can take back a Hall of Fame or BAP grant made in error, with a mandatory reason. It clears the badge and its year, unless the member's claimed competition record carries the same honor, when both stay and the confirmation says so; it leaves the membership tier alone, and is audit-logged with the reason.
- All status grants audit-logged with admin ID, member ID, any reason given, timestamp.
- Setting or clearing the IFPA Board flag here emails the member, naming their new membership tier and any reason the admin gave.

### A_View_Member_History

Access: Only admins can review member history data.

Story: As an admin, I can view a member's complete tier and special flag change history so that I can investigate discrepancies or disputes.

Success Criteria:

- Admin can view audit log for specific member showing all tier changes, HoF grants, BAP grants, manual overrides.
- History displays: timestamp, action type, old values, new values, admin who performed action, reason.
- History sortable by timestamp (newest first by default).
- History includes system-initiated and event-triggered changes: payment-triggered membership upgrades, Active Player grants/extensions/expiry, HoF and BAP grants, Tier 3 governance changes, and underlying-tier changes.

### A_View_Official_Roster_Reports

Access: Tier 2 and above. The IFPA membership rules grant Tier 2 (IFPA Organizer Member), Tier 3 and administrators access to the Official IFPA Roster for official IFPA event and organizer purposes. Granting the site administrator role grants Tier 2 to a member holding less, and the tier check passes every administrator, so one tier gate serves all three. Tier 1 and Tier 0 members, including a Tier 0 member holding current Active Player status, are refused.

Story: As a Tier 2 or Tier 3 member or an administrator, I can view the Official IFPA Roster and its membership breakdown so that I can run official IFPA events, carry out organizer work, and report accurate membership statistics to the IFPA Board, distinguishing membership tier from Active Player status.

Success Criteria:
- The roster is reached at its own page in the IFPA section, and the admin dashboard links to it. The Official IFPA Roster includes Tier 1 members, Tier 2 members, Tier 3 members, and Tier 0 members with current Active Player status. Tier 0 members without current Active Player status are excluded, as are deceased and soft-deleted members, members under a board suspension and members the board has expelled.
- The page shows the total Official IFPA Roster count and a breakdown by membership state: Tier 0 Active Player count, Tier 1 count, Tier 2 count, Tier 3 count. Breakdown by special flags: HoF count, BAP count, Board / Tier 3 governance count (these may overlap with tier counts). Total registered accounts (including Tier 0 members without Active Player status) for comparison, with clear label: "Total Registered Accounts (including Tier 0 without current Active Player status)" (members only). Counts update via SQL query on demand.
- The roster is browsable in full: every roster member listed in display-name order, paged, with a name search and a tier filter that compose with each other.
- Each member shows display name (linked to their profile), membership tier, the underlying tier a Tier 3 member reverts to, Active Player status with its expiry date, the Hall of Fame, Big Add Posse and IFPA Board honors, and location.
- A member's sign-in email address appears when that member set their email visibility to members; otherwise the cell states that it is not shared. This is the same address any signed-in member already sees on that member's profile, so the roster keeps the member's own visibility choice exactly as the profile does.
- The roster is served as an on-screen page only, and stays inside the platform where the tier gate reaches it. The IFPA governing documents grant access and say nothing about taking a copy, and they require the roster stay not public, so no surface hands it over as a file, to anyone including an administrator. The Board's membership reporting is served by the on-screen summary counts.
- The Official IFPA Roster is not public, and the platform serves roster data only through this tier-gated page.
- A member is told on their own profile whether they are on the Official IFPA Roster, and for a Tier 0 Active Player that it ends when the status expires. That statement belongs to the member's own profile, because the roster's audience is Tier 2 and above and a per-profile statement would let any signed-in member rebuild the roster one profile at a time.

### A_Reassign_Club_Leader

Access: Only admins can add or remove a club's co-leaders on a member's behalf, and help clubs that have no co-leader.  

Story: As an Administrator, I have full control over club co-leader rosters so that a club can regain a co-leader when it has none, and a mis-added or unwanted co-leader can be removed.

Success Criteria:

- Admin can add a co-leader from the members with Tier 1 benefits (audit-logged); the added member becomes a current affiliate if not already.
- A member whose contact email is hidden cannot be assigned; the administrator is told to ask them to show it first.
- Admin can remove a co-leader (returning them to ordinary club member), or remove their affiliation entirely (audit-logged, with an optional reason). Admin removal is the only way to remove a co-leader other than the co-leader stepping down themselves.
- A member co-leads at most three clubs and holds at most three current clubs; an admin add that would exceed either is refused with the reason.
- Admin can make an affiliated-only member (one whose wizard claim was capped out) a co-leader whenever the member has Tier 1 benefits and the club has fewer than five co-leaders.
- Clubs with zero co-leaders are flagged "Needs Leader" and surface on the low-priority admin opportunity list (§5.1).
- Admin can resolve a "Needs Leader" item by adding a co-leader, or by archiving the club only if it is confirmed junk. Leaderless is a tolerated state (§5.1), so this is an opportunity, not an obligation.
- When the club has no co-leader, the form for adding one starts with the reason "The club had no co-leader.", which the administrator can change or clear.
- Reassignment restores normal club management capabilities when a leadership gap was the blocking issue.
- When resolving leadership for a bootstrapped club, the system marks the relevant `club_bootstrap_leaders` row as superseded.
- All admin leadership actions are audit-logged with actor identity, timestamp, before/after values, and any reason given; the audit trail is the canonical history and cannot be edited by admins.

### A_Correct_Club_Data

Access: Only admins can correct a club's own content outside its co-leaders' own tools.

Story: As an administrator, I can correct a club's details and its hashtag where its co-leaders cannot, so that a club nobody is left to maintain is not stuck with details nobody can fix. A club with no co-leader is the case this exists for: the leaderless state is tolerated by design and the club still lists publicly.
Success Criteria:

- Admin can find any club by id, hashtag, or part of its name or city, including the inactive and archived clubs the public directory does not list.
- Admin can correct a club's name, description, city, region, country and external URL. Every value is held to the rules a co-leader's own edit is held to, including the resolution of a region against whichever country the row will carry once the edit lands, and the block on two clubs sharing a name within one country.
- A change of name or city shows the administrator any possible duplicate before it is saved.
- Admin can move the club's hashtag, which is also the address its public page sits at. Media already carrying the hashtag moves with it; the old address stops working and nothing redirects from it, and the confirmation says so before the move happens. The old hashtag stays reserved: no other club can take it and no media can carry it. The club itself can move back to it.
- Every correction takes an optional reason, previews before it writes, and writes an audit row carrying the before and after values, the admin's identity, the timestamp, and any reason given. The row records that an administrator made it, distinct from a co-leader's own edit of the same fields.
- Every correction emails the club's current co-leaders, naming the club, what changed, and any reason the admin gave, and nothing else. A club with no co-leader is a tolerated state: the correction still applies, and there is simply nobody to tell.
- A submission that would change nothing writes nothing and says so, rather than recording a correction that did not happen.
- Corrections appear in the normal public and member-facing views immediately, with no separate publication step.
- Purpose-built surfaces remain the ordinary path: a co-leader edits their own club, leadership rosters go through `A_Reassign_Club_Leader`, viability and archival go through `A_Periodic_Club_Cleanup`, and member records go through `A_Override_Member_Data`. This story is the backstop for what those do not reach.

### A_Reassign_Event_Organizer

Access: Only admins can reassign event leadership.

Story: As an Administrator, I can reassign event leadership so that events remain operable if an event organizer leaves, deletes their account or dies, leaving no more organizers.

Success Criteria:

- Admin can assign an event organizer from the member base (audit-logged).
- A member whose contact email is hidden cannot be assigned; the administrator is told to ask them to show it first.
- Events with no living organizer (every organizer has left, deleted their account or been marked deceased) are flagged "Needs Organizer" and appear in an admin work queue.
- Reassignment restores normal event management capabilities.
- Assigning and removing an organizer each take an optional reason, and are audit-logged with any reason given. When the event has no organizer, the assign form starts with the reason "The event had no organizer.", which the administrator can change or clear.

### A_Fix_Event_Results

Access: Only admins can correct official event results and related event records.

Story: As an administrator, I can correct event results and other official event records when organizers make mistakes, so that historical records remain accurate while all corrections are fully auditable.

Success Criteria:

- Admins can open a specific event and view its official results (for example competition categories and divisions, placements, scores, and medalists) and other key event metadata that are treated as official records.
- Admins can make limited corrections to official event results and metadata (for example fixing a misspelled competitor name, wrong placement, or swapped divisions) without editing free-form content such as news posts or arbitrary descriptions.
- Every correction names the published evidence for it.
- Admin can credit a result to a different member or historical person, or to nobody, remove an entry that should not be there, and add an entry left out of a division that already has results. An added entry links to a member only when the admin chooses that person, never from a matching name alone; where they hold a confirmed registration, it marks their attendance, as an upload does (`EO_Upload_Results`).
- Each correction is recorded in an audit log that includes before/after values, admin identity, timestamp, and the evidence named.
- Participants and organizers see the corrected results in all normal views; where appropriate.
- Corrections do not bypass normal publishing or sanctioning rules: only events that are otherwise valid (for example sanctioned where required) can have their official results corrected. Historical events migrated from the legacy site are valid official records for this purpose, so their results are corrected here too once the migrated data is live.

### A_Correct_Event_Data

Access: Only admins can correct event and registration data outside the organizer's own tools.

Story: As an administrator, I can correct any event or registration record when an organizer or member has left it wrong and cannot fix it themselves, so that data problems arising from ordinary use have a remedy without database access.

Success Criteria:

- Admin can edit any event's fields, including fields the organizer is barred from changing after the fact, such as an event's sanctioned status or a division whose entries are already confirmed.
- An administrator who organizes the event cannot grant or revoke its sanction here; the platform refuses and says another administrator must do it. Every other correction to it stays open to them.
- An event's sanction cannot be revoked while anyone has paid, or is paying, to enter it: the event is canceled instead, or the payments are refunded first.
- Admin can cancel any event, with the same registrant notification, reason, and audit trail the organizer's own cancellation carries.
- Admin can cancel any registration, with the same member notification, reason, and audit trail the organizer's own cancellation carries. On a completed event, a member marked as attended has that mark removed first, and partners' entries stay as they were played.
- Admin can add an entrant to any event or change any entry's divisions, partner and payment at the event, as the organizer does in `EO_Correct_Registrations`, with the same member notification.
- Admin can assign an event organizer from the member base where an event has none (see `A_Reassign_Event_Organizer`).
- Every correction takes an optional reason, mandatory when it revokes the sanction, clears the description or removes a division that has entries. It previews before it writes, and writes an audit row carrying the before and after values, the admin's identity, the timestamp, and any reason given.
- Corrections appear in the normal public and member-facing views immediately, with no separate publication step.
- Purpose-built surfaces remain the ordinary path: an organizer edits their own event, results corrections go through `A_Fix_Event_Results`, and member records go through `A_Override_Member_Data`. This story is the backstop for what those do not reach.
- Four record classes are outside this story, each protected by its own design: audit logs are append-only and are never corrected retroactively; payment records follow the payment provider through reconciliation rather than free-hand edits; imported historical results are corrected through `A_Fix_Event_Results`, like any other official results; and vote records carry their own integrity model.

### A_Mark_Member_Deceased

Access: Only admins can mark members as deceased.

Story: As an administrator, I can mark a member as deceased so that their account is handled appropriately while preserving their historical contributions and honoring their privacy.

Success Criteria:

- Admin can select a member and mark them as deceased via a dedicated action.
- System adds a deceased: true flag and deceasedAt timestamp to the member record.
- If the member has a linked `historical_person_id`, the same action sets `historical_persons.is_deceased = 1` on that record (cascade), audit-logged, so the member and historical surfaces stay consistent.
- Deceased member accounts are immediately removed from active member search results, removed from club rosters, and unregistered from any upcoming events.
- If the member was the last living organizer of an event, the event is added to the admin work queue with the "Needs Organizer" label for reassignment; reversing the marking withdraws that queue item.
- Any active recurring donation is cancelled at the end of its current period, and one whose latest charge failed (past_due) ends at once, so the failed charge is not retried.
- If the member is a sitting director, the marking ends their board standing in the same step: the board badge goes and they return to their underlying membership tier. Removing the marking does not restore the standing; an administrator sets it again (`A_Grant_HoF_BAP_Board_Status`).
- If member has HoF or BAP status, these honors remain visible with the member's name and brief bio to preserve community history.
- Member's uploaded media (photos/videos) remains published with attribution preserved to honor their contributions.
- Member's historical event results, club affiliations, and other community contributions remain visible in archives and historical records.
- Login is disabled for deceased member accounts (cannot authenticate).
- Email address and other private contact information are permanently removed after a admin-configurable grace period (in case of error).
- Admin action requires a confirmation step: a dedicated page naming the member, showing the flag's before-and-after, and stating the consequences and the grace window before the action commits. No free-text reason is collected. The action has one motive, and a required note about a named person's death would be stored where no erasure path can reach it and read back nowhere.
- All marking actions audit-logged with admin ID, member ID, timestamp, and the structured consequences (cascade to a historical record, registrations withdrawn, recurring donations set to cancel, a director's board standing ended).
- Admin sees a clear success message when action completes.
- If marking was done in error, admin can remove the deceased flag within a configurable grace period with audit logging; after grace period, only full account deletion is available.
- A parallel admin affordance can set or unset `historical_persons.is_deceased` on an unlinked historical record (a historical person with no member account), audit-logged and reversible, behind the same confirmation step. The `historical_persons.is_deceased` flag is affirmative-only (its presence marks a person recognized as deceased; its absence asserts nothing) and is consumed only to keep the record out of every claim offer (no suggestion, card, follow-up offer or claim control names it) and to refuse its claim on every self-serve path, including a legacy-account claim that would transitively link it (see M_Claim_Legacy_Account). No public memorial display is driven by this flag; an "In Memoriam" presentation on historical and HoF/BAP surfaces is deferred to its own future story.

### A_Correct_Historical_Person

Access: Only admins can correct a historical-person record.

Story: As an administrator, I can correct the name, country and competition years on a historical-person record, so that a mistake in the imported competition record can be fixed in the app after go-live.

Success Criteria:

- Admin reaches the correction from the historical-record lookup. On a record a member has claimed, the years are corrected here, and the name and country through the member, under `A_Override_Member_Data`, which corrects both together.
- Admin can correct the person's name, country, first competition year and last competition year. The name is required; a year is a four-digit year no later than the current year, and the first year is not later than the last.
- Every correction takes an optional reason, previews before it writes, and writes an audit row carrying the before and after values, the admin's identity, the timestamp, and any reason given. A submission that would change nothing writes nothing and says so.
- A corrected name is what claim matching reads from the next time the onboarding wizard renders. The correction creates and removes no identity link.
- Where the corrected name changes the person's player hashtag, the hashtag moves with it, so media already crediting the person keep crediting them; the preview says so before the correction is made. A correction whose new player hashtag is already in use is refused.
- A corrected name or country appears on the public history page and in results immediately, with no separate publication step.

### A_Review_Member_Link_Help_Requests

Access: Admins only.

Story: As an admin, I can review and resolve member-initiated help requests for legacy-identity claims when the platform's self-serve mechanisms (the claim step's cards, declared-anchor entry, direct historical-record claim) did not produce a candidate the member could confirm. I can also handle after-the-fact disputes where a member believes a previously-confirmed claim is wrong. Because self-serve legacy claiming is confined to the onboarding wizard, this admin path is also how a member links or corrects a legacy identity after onboarding is complete — a record they did not claim during the wizard, a newly surfaced match, or a correction.

Success Criteria:

- Admin can view the help-request queue (`work_queue_items` with `task_type='member_link_help_request'`). The queue is raised from the identity-link category of `M_Contact_IFPA_Admin`, which is the one contact category an administrator answers by applying a link rather than by writing back. Each item shows the member's identity statement and, where the platform detected that another account already holds a record the member's own anchors reach, the conflicting records and who holds each of them.
- Admin can ask the member a question from the request's own item if more information is needed (`A_Message_Member`); the member reads and answers it in the application.
- Admin can approve and apply the link. Approval writes an `audit_entries` row carrying `evidence_strength='admin_vetted_evidence'`. The link transaction follows the same field-level merge and tier-grant rules as a member-confirmed card claim. An admin who is also the requesting member cannot approve their own request: admin-vetted evidence stands in for the surname check, so the approving admin must be someone other than the member being linked.
- Post-onboarding linking is admin-only: self-serve legacy claiming is confined to the onboarding wizard, so a member who needs to link an identity after completing onboarding submits a request via `M_Contact_IFPA_Admin` with the old account or competition-record link category and an admin performs the link on their behalf. Admin can link either target type — a `legacy_members` account or a `historical_persons` record — applying the same field-level merge and tier-grant rules as a wizard claim, including that a claim never lowers the member's existing tier.
- Admin can reject with a reason. Rejection is audit-logged.
- Both answers reach the member. Submitting the request promised a reply, and this is the one contact category an administrator answers by applying a link rather than by writing back, so neither answer may be silent. An approval tells the member their records are now linked and that they will find them on their profile, which is where the in-app half of the answer lives; a rejection carries the administrator's reason, because a refusal a member cannot see the reason for leaves them with no way to answer it. The member's own submitted words are never echoed back, matching the contact-request resolution reply. The notice is enqueued after the decision commits, so the decision stands whatever the outbox does, and a notice that cannot be enqueued records an operational failure for an operator rather than being dropped in silence.
- Admin can defer for further investigation, which parks the request: it leaves the working queue, with any reason given on it, until the member answers or an administrator takes it back.
- The card carries what the platform can already see for the member, computed by the same matching rules the claim step uses: every old account and competition record their own evidence reaches, with the keys that reached each, its confidence, and the date of birth held on each; records the claim step did not offer, with the reason (held by another member, named in the holder; deceased; uncorroborated; surname differs); any email address of theirs that more than one old account carries; and the member's full claim evidence trail, uncapped, including refused claims and their non-claiming answer with the records they passed over. Where nothing on file reaches a record, the card says so rather than falling silent.
- An administrator can search the old accounts nobody has claimed, by name, username, or an exact email address, and approves a request by choosing the account from that search, which also finds an account by its exact old account id. Only unclaimed accounts are listed; an account someone holds is reached from that member's record. An email address is matched whole rather than by fragment, so the search cannot be used to read through the archived addresses.
- Approval shows the member and the record it is about to bind, naming both, and applies only on confirmation. Every refusal the apply step would make is made at that step instead, with the request left open: an unknown identifier, a record another member already holds, a member who already holds a record of that kind, a linked record flagged deceased, and a record tied to an old account that a different member holds or that differs from the member's own.
- Approval never auto-promotes legacy `is_admin` metadata to a live admin role.
- Dispute reverts (member confirmed a wrong card or impersonator-confirmed claim): admin can revert a previously-confirmed claim, clearing the back-link columns and revoking the tier grant. A first competition year the claim replaced goes back to the one the member gave, unless they have changed it since. The admin names the disputed record — a `legacy_members` account or a `historical_persons` record — and the platform reverts whichever member holds it; the member to revert is never supplied directly. The record is bounded as well: a dispute records the conflicting records the platform detected when it was filed, together with who held each of them, and the revert refuses any record outside that set and any record that has since changed hands. A revert therefore reaches only the member the dispute was actually filed against, and a second dispute naming the same record cannot strip a holder an admin has since vetted onto it. Upholding a dispute clears the disputed record itself whatever its provenance, along with the rest of that member's claimed identity links and the tier grant they conferred. An admin cannot resolve a dispute they raised themselves. Where no member holds the record, the revert reports that there is nothing to revert and the queue item stays open. The revert is audit-logged with the identifier of the original claim audit row that took the disputed record, chosen by that record rather than by recency, since a member who claimed an account and a record separately holds two. A deceased flag the member's own deceased marking cascaded onto the disputed record is cleared with the link, because the record was never theirs; a flag set on the record independently stays.

### A_Periodic_Club_Cleanup

Access: Admins only (admin cleanup queue). There is no unattended background process; the queue shows what its predicates would settle, and the rules act only when an admin presses "Apply the rules".

Story: As an admin, I work a single on-demand cleanup queue. When I open it, the platform evaluates club-viability and leadership signals and shows the demotions the rules would make and the clubs that need a human decision, each resolved in one click; I apply the rules' demotions with one button. Unconfirmed legacy affiliations that no member ever confirms are retired by an explicit per-club de-list, on my judgment rather than on a timer. I work the queue at my own cadence; a backlog badge on the admin home page surfaces the count and age of the oldest open item.

Success Criteria; On-demand evaluation:

- The queue runs no unattended background process. When an admin opens it, the platform evaluates the following predicates fresh against current data, lists the clubs whose own record leaves nothing to decide, and surfaces the clubs that need a human decision; when the admin presses "Apply the rules", the rules make the listed clubs inactive, writing one `audit_entries` row with `actor_type='admin'` for each; every remaining item carries a recommended one-click action that only an admin applies. The rules never archive a club, because making it inactive keeps it revivable while archival is final. Each admin action writes one `audit_entries` row with `actor_type='admin'`.
  - `leaderless_active_club`: a live `clubs` row with `status='active'` that has no current co-leader surfaces as a low-priority "could use a leader" opportunity item. A leadership row whose member has deleted their account or died does not count, because the club has nobody who can lead it; the row itself is kept so historical leadership stays attributable. A co-leader whose account is restricted still counts, because a restricted member is still a member. Leaderless is a tolerated state (§5.1), so the recommended action is to add a co-leader (via `A_Reassign_Club_Leader`), not to make it inactive; the rules make a club inactive only under `crowdsource_club_viability` below. The item offers two further one-click choices: **contact members** (sends the volunteer-to-co-lead invitation, see `V_Volunteer_To_CoLead`, to the club's current members, audit-logged) or **park** (take no action now; the item leaves the working queue and waits in the parked listing). As soon as anyone becomes a co-leader (self-volunteer, invite-accept, or admin add), the club is no longer leaderless and the item drops from the queue automatically on the next evaluation (the predicate is computed fresh on each open). A member stepping up to co-lead is also a strong positive viability signal, equivalent to a member-reported "active" signal: it resets the club's inactivity staleness, so the `crowdsource_club_viability` gates do not recommend making it inactive. Any future co-leader claim or current-affiliation insert is recorded normally and the club stays `'active'`.
  - `quiet_club`: a live `clubs` row with `status='active'` and at least one current co-leader, with no sign of life for 730 days (the IFPA Active Player period), surfaces as a review item. A sign of life is any of: an event on the site hosted by the club, counted at its creation and at its start date once passed (an event carried over from the old footbag.org counts only at its start date); a member joining the club; a member's own action on the club record, such as a co-leader's edit, a volunteer to co-lead, a reactivation or a revival (an admin correction is not one); an "active" activity signal; or a co-leader signing in. The quiet period runs from the club's latest sign of life, or from its creation when it has none. The recommended action is **ask the co-leaders**: one click emails each current co-leader asking them to sign in and make any small edit to the club, naming only pages the site already has, and is audit-logged; the item then shows when they were asked. Any sign of life clears the item on the next evaluation. The rules never apply this item: there is no deadline, and the admin makes the club inactive, parks the item or dismisses it at their judgment.
  - `member_report`: an active club that members reported from its page as no longer active (`M_Report_Inactive_Club`) surfaces as a review item when the club's record leaves room for doubt. A sign of life from anyone other than the reporter after the report clears it. A sign of life within the last year holds it, and it surfaces once that activity is more than a year old. Otherwise a reporter tied to the club, as a current or former member or through the old footbag.org club records, surfaces it; a reporter with no tie surfaces it only once the club lists no current members. The row names every reporter with their tie, the date and their note, the members whose latest onboarding answer was "not active", each labelled by where they said it, and the club's co-leaders. It offers ask the co-leaders, make the club inactive, and a one-click dismiss, which closes the club's standing reports at once; a park or dismissal holds until a report filed after it. The rules never apply this item and never read these reports.
  - `crowdsource_club_viability`: one verdict per club, from facts that are true or false rather than from weighted signals. Activity signals are counted one per member, a member's latest signal superseding their earlier ones. The queue item names the members whose latest signal was negative, because negative signals are rare and the admin judges them by who sent them; authorship renders only on this admin surface. The first matching rule wins:
    - Alive: the club has a current co-leader, a current member, or a member who answered "active". Nothing surfaces and nothing changes.
    - Inactive: a member answered "not active" and the club's own record agrees, meaning it never hosted an event, the import pipeline did not classify it `pre_populate`, no admin promoted it from the legacy record, and no member left a note about it. The club is made inactive, and its unconfirmed legacy residue is de-listed with it.
    - Needs review: a member answered "not active" but the club's record contradicts them, because it hosted an event, the pipeline classified it `pre_populate`, an admin promoted it, or a member left a note about it. An admin's promotion is the strongest form of the record: a person looked at the candidate and decided the club is real, so the rules never undo it. A note is the record speaking in words the rules cannot read, so it goes to someone who can. A club that is already inactive is not listed.
    - Inactive with no signal at all: no member has answered, the pipeline classified the club `junk` or `dormant`, it never hosted an event, no admin promoted it, and no member left a note about it. Nothing on any side says the club exists, so it is made inactive. Most clubs carry no answer and many never will, so the rules must be able to reach a verdict without one. A club carrying a member note instead reaches an admin, with the note on the row.
    - Waiting: no member has answered and the record is not empty enough to rule on, which is every club the pipeline marked for members to confirm during onboarding. These are neither made inactive nor queued; they wait for an answer.
- Unconfirmed `legacy_person_club_affiliations` residue (`'pending'` rows) is retired by an explicit per-club admin de-list, never on a timer; see the residue de-list under the admin residue queue below.
- Applying the rules is idempotent: a club the rules have already made inactive is skipped on the next apply, and opening the queue changes nothing. Adding a new predicate or loosening a threshold requires an explicit story extension; admins do not configure predicates from the queue surface.

Success Criteria; Admin residue queue:

- The admin cleanup queue surfaces the items that need human judgment.
- An admin-home backlog badge shows the count of open queue items and the age of the oldest open item, so the admin sees backlog without opening the queue. Recommended cadence is monthly during steady-state operation; weekly during periods of high member activity (post-migration cutover, after major data imports). There is no automated escalation, deadline, or service-level target.
- Admin views a single residue queue aggregating:
  - Wizard-generated flags grouped by candidate or live club.
  - Junk-flagged candidates.
  - Non-junk `legacy_club_candidates` not yet promoted to live `clubs` rows.
  - `legacy_person_club_affiliations` rows still in `resolution_status='pending'` (unconfirmed legacy residue), grouped by live club, each with the club's pending count and the age of its oldest row.
- Each queue item shows: the candidate or club by name and place, the source surface, the signal or pending counts, "Website not working" when the club's link failed its check (evidence for the admin only, which puts no club in the queue and which no rule reads), the display names of members whose latest activity signal was negative (when applicable), and any free-text notes members left about that club in the wizard, each with its author. Notes concerning a member's area rather than one club have no queue row and are listed in their own section of the queue surface.
- Items render collapsed by source / category by default; admin expands a group to per-row view. Each group exposes a group-level bulk action where applicable. It acts only on the items shown, so a filtered queue leaves the hidden ones alone.
- Resolution actions available per item type:
  - **Flag (any source)**: dismiss with optional reason (terminal), or park. Parking carries no deadline and no expiry: the item leaves the working queue, keeps its place in a parked listing that names who parked it and any reason given, and returns to the working queue by itself when evidence about that club arrives later than the park. Changed evidence, not an elapsed window, is what brings an item back.
  - **Junk-flagged candidate**: confirm junk, or promote to dormant for further evaluation.
  - **Unpromoted candidate (onboarding-visible or dormant)**: promote to a live `clubs` row, demote (onboarding-visible to dormant), archive, or park.
  - **Live club with accumulated flags**: mark `status='inactive'`, archive (`status='archived'`), or dismiss the flags.
  - **Possible duplicate**: two records the duplicate check matches appear side by side. The administrator combines them, marks them as different clubs, or parks the pair. A pair marked different returns only if either club's name or city changes. An administrator can also combine two clubs the check did not match.
  - Combining keeps the club the administrator chooses. Members, co-leaders up to the limit of five, hosted events, photos and old records move to it, the other club is archived for good, and each member moved is emailed. It takes an optional reason, shows what will move before anything changes, and is recorded in the audit log.
  - The events an old record hosted become the club's events when the record becomes a club or is combined with a listed one. Until then no page names a host for them.
  - **Unconfirmed legacy residue (per live club)**: one click de-lists a club's `'pending'` rows, transitioning them to `'former_only'` (preserves historical fact, drops from the current-roster filter) in a single transaction. Each affected row carries the actor and timestamp; one summary audit row records the action and the de-listed count. The same de-list runs automatically when an administrator makes a club inactive or archives it. A co-leader making their own club inactive leaves these names in place, because they can reactivate it at any time and a retired name does not come back. The oldest-row age shown on the item is an advisory grace signal; nothing transitions on a timer. Safe to re-run.
- All resolutions are audit-logged with actor identity, item type, club or candidate or affiliation id, decision, optional note, and timestamp.
- Concurrent admin coordination: when an admin claims an item for review, a lightweight "claimed by Admin X at time T" marker becomes visible to other admins. The marker auto-releases on resolve, dismiss, park, or after a 30-minute stale-claim timeout. The marker does not block other admins; it is a coordination signal.
- The queue is sortable by category, age, region, flag count, and source surface, and filterable by category and by region or country.
- The queue surface respects the privacy and anti-enumeration rules that apply to legacy data: admin-only access, no public exposure of registrant signal authorship.
- The `legacy_club_candidates` table may be dropped only after every non-junk candidate has reached a terminal state.

## 7.3 Content Moderation

### A_Moderate_Media

Access: Only admins can review and act on flagged media, including deleting items.

Story: As an admin, I can review flagged media and Delete with a reason or take No Action so

that I resolve cases.

Success Criteria:

- Admins see Takedown Queue (typically 0 to 10 items).
- Display flag reasons and sample thumbnails.
- Visibility into flagging patterns: who flagged what, when, and any relevant aggregate patterns (for example: repeated flagging by the same accounts), without storing IP-derived data.
- Admin decision buttons: Delete hides immediately, removes origin access immediately, and clears the item's cached CDN copies.
- All actions append to immutable audit log with actor, any reason given, and affected mediaId.
- An administrator cannot decide or clear a report against an item they uploaded; the platform refuses and says another administrator must review it. An administrator who reports an item and then decides it is taking the designed moderation path, because the bar is on being the subject, not on having touched the item.
- System emails uploader with decision, naming the item by its kind, caption and upload date, and the 30-day appeal to an administrator who did not make the decision (`V_View_Community_Standards`).
- Each member who reported the item is emailed the outcome, removed or no action, without the administrator's reason, which is addressed to the uploader. Clearing the last open report on an item sends its reporter the same no-action email; clearing one while others are open sends none then, and its reporter is emailed the outcome with the others.
- Administrators can set or unset any flags to maintain consistency; all changes audit-logged.
- Moderation reaches a member's named gallery, not only individual items: an admin can act on a member-owned gallery through the same admin gallery URL that manages Footbag Hacky's own. The gallery's name and description are the member's own words, so an admin clears an abusive one rather than rewriting it under their name; the item ordering and the criteria and exclude hashtag sets are structure rather than words, and an admin may set them. An admin may remove an external link from the gallery, but not add or change one. This is moderation of a member's media, not curation; curation is an admin adding or editing Footbag Hacky's own media as the system member, specified in A_Upload_Curated_Media and A_Manage_Curated_Gallery. Deleting a member-owned gallery is not a moderation action and returns 404 there; removing a member's media is done per item through the takedown decision above. Every such act takes a reason, mandatory when it clears a name or description and optional otherwise, and appends an audit row naming the acting admin, the affected gallery, any reason given, and each changed value before and after.
- Moderation reaches a member's media item the same way: through the admin media edit URL that manages Footbag Hacky's own items, an admin clears an item's caption, which is the member's own words, rather than rewriting it, and can remove its external link or any hashtag on it except the automatic uploader hashtag, leaving the item up. The act takes a mandatory reason, appends an audit row naming the acting admin, the item, and each changed value before and after, and emails the member.

### A_Grant_Video_Hosting

<< V2 SCOPE >> Member video hosting is version-two scope. This story is design intent for that build and is not part of the v1 launch.

Access: Only admins can grant, decline or revoke a member's video hosting, and review a member's first hosted video.

Story: As an administrator, I can decide a member's request to host video, review their first video, and revoke the permission, so that hosted video keeps to the Community Standards without anyone reviewing every upload.

Success Criteria:

- The request's work-queue item page shows the member, their tier, any earlier moderation decisions on their content, and the purpose they gave, and offers Grant and Decline, each with a required reason. Granting sets a revocable permission on the member. The member is emailed either decision with the reason.
- The member's first hosted video raises its own work-queue item. The administrator approves it, which makes it public, or removes it with a reason through the takedown decision in `A_Moderate_Media`.
- An administrator can revoke the permission from the member's admin record, with a reason, for a set period or permanently, following the enforcement steps in the Community Standards. Videos already posted stay public unless removed one by one through takedown. The member is emailed the revocation and its reason.
- An administrator cannot decide a request, review a first video, or revoke a permission that is their own; the platform refuses and says another administrator must act.
- Every grant, decline, review decision and revocation appends an audit row naming the acting administrator, the member and the reason.

### A_Retire_Tag

Access: Only admins can retire a hashtag. There is no member-facing control, and a
retirement cannot be undone from the site.

Story: As an admin, I can retire an abusive freeform hashtag so that it stops appearing
anywhere on the site and cannot be typed back in.

Success Criteria:

- A freeform hashtag is public, any member can invent one, and it rides on other members'
  uploads. Retirement is moderation of harmful public content, not vocabulary management:
  the platform imposes no taxonomy on freeform hashtags and still does not. Renaming and
  merging hashtags are out of scope.
- An admin looks a hashtag up by the text members see. The preview shows the hashtag as displayed,
  how many media items carry it, how many member galleries name it in their criteria or
  exclude lists, and a caution band, because the act is irreversible.
- Retiring takes an optional reason and, in one transaction, removes the hashtag from every
  media item carrying it, removes it from every gallery criteria and exclude list naming
  it, deletes its usage record, and marks the hashtag row retired with the acting admin and
  the time.
- The media items themselves are untouched. Only the hashtag comes off. A member's caption,
  links and files are their own words and are not this act's business.
- A retired hashtag is gone from browse, from every popular and alphabetical index, from hashtag
  chips and from autocomplete, and cannot be applied again: an upload or gallery edit
  naming one is refused with a field error.
- Standard hashtags are refused. A club's or event's hashtag is its address, its permanence is
  a separate stated rule, and correcting one is done on the club surface.
- The platform's own attribution hashtags are refused: the per-uploader hashtag and the curated
  marker are generated by the platform, not authored by a member.
- One audit row per retirement records the acting admin, any reason given, the hashtag as
  stored and as displayed, and how many media items and gallery criteria were detached.
- No member is emailed. The takedown decision writes to a member when their own item is
  removed; here every item survives, what comes off is a shared word that was never any one
  member's, and the message would have to quote the abusive hashtag to make sense.

### A_Upload_Curated_Media

Access: Only admins can upload, edit, delete, or organize curated media on behalf of the system member account (the platform's curator identity, see DD §2.8). Members and visitors do not see these controls.

Curation means an admin adding or editing Footbag Hacky's own media, acting as the system member. It is not editing a member's media, which A_Moderate_Media specifies separately.

Story: As an admin, I can manage curated photos and videos that the platform attributes to the system member account, uploading, editing, deleting, and organizing them into category subdirectories, so that I publish and maintain curator content (landing-page demo loops, page illustrations, well-known event photos, freestyle trick reference videos, hero features, promotional assets, and similar items) without requiring a member to author them.

Success Criteria, Upload:

- Admin upload UI is accessible only to authenticated admins. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login.
- Admin can upload photos (JPEG, PNG; same format whitelist and image dimension limits as M_Upload_Photo) and videos (formats per DD §6.8 Curator Media Processing). MP4 binary upload is admin-only; members cannot upload MP4. URL-only video references (YouTube, Vimeo, TikTok, Instagram; the last two link-only, as in M_Submit_Video) are also supported: admin pastes the video URL, the system extracts platform and video_id, and no binary upload is required. sourceId and clip ranges (startSeconds, endSeconds) are optional for URL-only references. Posters for video are provided as a companion image upload.
- Uploaded photos go through the standard Sharp pipeline (DD §6.8): re-encode, strip metadata, generate thumb + display variants.
- Uploaded videos go through the curator video pipeline (DD §6.8): ffmpeg full transcode with explicit malware-stripping options, producing a single standardized output rendition. Companion poster goes through the Sharp pipeline.
- The resulting media_items row has uploader_member_id set to the system member id (the row where is_system=1). Admin actor is not stored on the media_items row.
- Admin can specify a caption (plain text, max 500 characters; same security validation as M_Upload_Photo), an optional source id for URL references (it must name a source already in the media-source registry; an unknown id is refused), and clip ranges (startSeconds, endSeconds) for video reference media; a YouTube or Vimeo clip played on the site starts at the curator's start time. Where a clip's source matters to members and admins, it is recorded as a hashtag.
- Before go-live, on a developer machine, admin assigns the upload to a category subdirectory under /curated/; a deployed host stores the upload in the database and media bucket with no category directory. The admin UI accepts an existing category or a new category name; entering a name not yet used creates the subdirectory on next deploy. Filesystem-driven; any /curated/{name}/ subdirectory is a valid category.
- Admin can specify hashtags at upload time. Standardized event/club hashtags auto-link to the corresponding gallery per the Hashtags section. Freeform hashtags are browsable via the hashtag gallery at /media/browse?tag=<tag>. The `#curated` hashtag is auto-applied by the curator pipeline as the FH/admin uploader marker; it is reserved for system use and rejected if supplied by the admin in the input. Filtering by `#curated` returns the all-FH gallery.
- Admin can specify an optional external URL on each uploaded item (media_items.external_url; e.g. link to creator page, source article, related event). Validated at the service boundary per DD §3.17. Persists on the row, and before go-live on a developer machine also on the file-paired sidecar (DD §1.13). The upload form works without JavaScript for photo and URL-reference uploads; admin S3-mode video uploads require JavaScript (the noscript banner warns).
- Curator uploads are detached. A gallery is a saved hashtag query rather than a container of items, so uploaded content shows in a gallery by carrying that gallery's include hashtags. The upload form is the Share Media form members use, with the curator's differences: a Video file tab, the locked `#curated` hashtag in place of `#by_`, and Footbag Hacky's galleries as quick-add suggestions; a set of hashtags named as a gallery there becomes a Footbag Hacky gallery (A_Manage_Curated_Gallery). The `#curated` hashtag marks curator content and is applied automatically to uploads made by an administrator acting as the Footbag Hacky system member; it is reserved, and rejected if supplied as input. Curator gallery editing and deletion are their own story.
- Upload completion model varies by media type:
    - Photo and URL-reference uploads complete synchronously: admin sees success or failure in the request-response cycle.
    - Video uploads complete asynchronously (DD §6.8 "Asynchronous orchestration"). The browser uploads source bytes directly to S3 via presigned PUT URLs; the admin's HTTP request returns immediately with a status-page URL, and the transcode runs in the worker container after the fact. Transcode itself takes approximately 1-2 minutes per video; the admin watches the status page for live updates. The status page does not poll: state changes arrive via Server-Sent Events pushed from the worker through the web container. Video upload requires JavaScript; the upload form surfaces this with a noscript banner. Photo and URL-reference uploads remain JavaScript-optional.
- One configured ceiling governs the accepted video size, and the admin meets the same number everywhere: the upload form states it, the refusal names it, and a browser-side check refuses an oversized file before any bytes leave the page. A file that reaches the server over the ceiling is refused as soon as the overrun is detected, without waiting for the rest of the transfer to arrive.
- Admin uploads are not rate-limited at the member-tier rate. The `audit_entries` ledger is the accountability surface for admin actions.
- Curator media is subject to the standard moderation flow per A_Moderate_Media. Curator media is public per §3.8 (the system member is a member for that rule's purpose; FH is treated like any HoF member by every other rule).
- The system member's display_name (default "Footbag Hacky") is the uploader attribution shown on the resulting media's public render, parallel to how member-uploaded media shows the member's display_name. The display_name is editable by admin via A_Override_Member_Data.
- The operator-run bulk curator-content seeding mechanism is a parallel path for pre-go-live content; it writes the same media_items row shape and is subject to the same processing pipeline. Operational specifics in DEVOPS_GUIDE.md (private GitHub repo).

Success Criteria, Edit:

- Admin edit UI is accessible only to authenticated admins. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login.
- Editable fields are caption, hashtags, source attribution (sourceId), and clip ranges (startSeconds, endSeconds). Same validation rules as upload.
- File replacement is not supported in-place. To change the file bytes, admin deletes the existing item and uploads a new one.
- The `#curated` hashtag is auto-applied on every save and rejected if supplied in the hashtags input.
- Hashtags are rewritten atomically: the existing hashtag set is replaced by the new set in a single transaction. The auto-applied hashtags are preserved across edits.
- For URL-reference items (YouTube, Vimeo, TikTok, Instagram), edit updates the `media_items` row directly; this DB write is the contract. Before go-live, where sidecar writes are enabled, the edit also writes through to the `/curated/` sidecar (DD §1.13) so the git-tracked authoring source stays in step. Caption maps to `sidecar.title`; URL-reference fields (sourceId, startSeconds, endSeconds, Vimeo thumbnailUrl) merge into the sidecar.
- Editing a media item that does not exist returns 404. A member's item reached through the same URL is not curation but moderation of a member's media, specified in A_Moderate_Media.

Success Criteria, Delete:

- Admin delete UI is accessible only to authenticated admins. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login.
- Deletion is hard delete (per DD §2.3 hard-delete rule for media): the media_items row is removed, all associated media_tags rows are cascaded, and the underlying S3 keys (variants and poster) are removed.
- For URL-reference items (YouTube, Vimeo, TikTok, Instagram), delete removes the `media_items` row directly. Before go-live, where sidecar writes are enabled, delete also unlinks the `/curated/` sidecar (DD §1.13) so the authoring source stays in step.
- Deletion is permanent. There is no soft-delete or restore. The admin sees a confirmation gate before the operation runs.
- Deleting a media item that does not exist (or is not FH-owned) returns 404.

Success Criteria, Category creation (before go-live, on a developer machine):

- Admin enters a new category name during upload (e.g. `tutorials`, `news`); the seeder creates `/curated/{name}/` on next deploy.
- Filesystem is the source of truth for category existence; no code-side whitelist of valid categories. Category names follow a slug convention (lowercase letters, digits and underscores).
- The `#curated` marker is auto-applied to every FH upload regardless of category. A category adds no hashtags of its own; every item gets `#curated` plus the admin-selected hashtags.
- Every curated video also carries at least one hashtag naming what it shows (its sport, trick, event or player), so browsing media finds it.

Audit:

- An `audit_entries` row is appended for every upload, edit, and delete, recording admin actor, timestamp, action type, affected media_id, each changed field's value before and after on an edit, and the item's text, hashtags and source (never the file) on a delete, parallel to A_Moderate_Media, A_Override_Member_Data, and A_Fix_Event_Results.

### A_Manage_Curated_Gallery

Access: Only admins can create, edit, delete, or organize the named galleries the platform attributes to the system member account (the platform's curator identity, see DD §2.8). Members and visitors do not see these controls.

Story: As an admin, I can manage the system member account's named galleries — creating them, editing their name, description, sort order, and the include and exclude hashtag sets that define their contents, and deleting them — so that curator media is organized into browsable collections without requiring a member to own them.

A named gallery is a saved hashtag query, not a fixed list of items: its membership is computed at request time by matching each media item's hashtags against the gallery's include set (every include hashtag must be present) minus its exclude set. Curator content shows in a gallery by carrying the gallery's include hashtags, not by being individually attached, so the same item can appear in several galleries.

Curation means an admin adding or editing Footbag Hacky's own media, acting as the system member. It is not editing a member's media, which A_Moderate_Media specifies separately. This story owns the admin surface at `/admin/curator/galleries` that creates and maintains Footbag Hacky's galleries; the member-facing view of them is described in V_View_Gallery.

Success Criteria, List:

- The gallery list is accessible only to authenticated admins. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login.
- The list shows every system-member-owned named gallery with its name and defining hashtags, and offers create, edit, and delete actions. An empty state is shown when no galleries exist.

Success Criteria, Create:

- Admin creates a gallery on the curator Share Media form by naming the hashtags given there, as members do, with or without anything uploaded in the same submit; the gallery saves those hashtags plus `#curated`, and under Advanced the admin may give a shorter slug, a sort order and exclude hashtags (the description is set on the gallery's edit page). The stored gallery id is `gallery_` followed by the slug, made from the name by the slug rule unless the admin gives one, and the address and hashtags are shown before it is saved; an id that collides with an existing gallery is rejected with an inline error and the submitted values preserved.
- Include and exclude hashtags follow the same hashtag rules as elsewhere; the system-managed uploader namespace (`#by_*`) cannot be supplied. Invalid input re-renders the form with the error and the submitted values.
- A catch-all gallery (one meant to collect everything not already in another gallery) must list every other source gallery's hashtag in its exclude set, or its contents double-list; defining the hashtag sets correctly is the admin's responsibility.
- On success the gallery is created owned by the system member account; the DB write is the contract. Before go-live, where sidecar writes are enabled, create additionally writes the gallery's `/curated/galleries/` sidecar (DD §1.13) so the git-tracked authoring source stays in step. After go-live the persistent DB is the source of truth and no sidecar is written.

Success Criteria, Edit:

- The edit form has the same admin gate as the list. Editing a gallery that does not exist returns 404. Curation here means Footbag Hacky's own galleries, authored by an admin as the system member; a member-owned gallery reached through the same URL is not curation but moderation of a member's media, specified in A_Moderate_Media.
- Editable fields are name, description, sort order, the include and exclude hashtag sets, and optional external links (each link URL validated at the service boundary per DD §3.17). The form previews the gallery's current contents so the admin can see the effect of a hashtag change.
- Hashtag sets are rewritten atomically: the saved include and exclude sets are replaced by the submitted sets in a single transaction. The DB write is the contract. Invalid input re-renders the form with the error and the submitted values.
- Before go-live, where sidecar writes are enabled, edit additionally writes through to the gallery's `/curated/galleries/` sidecar (DD §1.13) so the authoring source stays in step; after go-live the persistent DB is the source of truth and no sidecar is written.

Success Criteria, Delete:

- The delete action has the same admin gate as the list. Deleting a gallery that does not exist (or is not system-member-owned) returns 404.
- Deletion is hard delete: the gallery row is removed; this DB write is the contract. It removes only the collection, never the media items the gallery listed — those are defined by their own hashtags and remain. Before go-live, where sidecar writes are enabled, delete additionally unlinks the gallery's `/curated/galleries/` sidecar (DD §1.13); after go-live the persistent DB is the source of truth and no sidecar is touched.
- The admin sees a confirmation gate before the operation runs. Deletion is permanent; there is no soft-delete or restore.

Audit:

- An `audit_entries` row is appended for every gallery create, edit, and delete, recording admin actor, timestamp, action type, affected gallery id, each changed field's value before and after on an edit, and the gallery's text and hashtags on a delete, parallel to A_Upload_Curated_Media and the other admin curator actions.

### A_Browse_Freestyle_Content

Access: Only admins can browse and search the freestyle dictionary curation surface. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login.

Story: As an admin, I can list and search the freestyle dictionary content so that I can find the trick I want to edit.

Success Criteria:

- The curation index lists freestyle trick rows with their canonical name, slug, ADD value, trick family, active flag, and review status.
- Admin can search by text over the canonical name and slug, and filter by active flag and by review status (curated, expert-reviewed, or pending).
- Each listed row links to its edit surface (A_Edit_Freestyle_Trick).
- An empty search or an empty filter result shows a clear empty state.
- This surface is read-only: it performs no writes and records no audit entry.

### A_Review_Emerging_Vocabulary

Access: Only admins can open the emerging-vocabulary workbench. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login.

Story: As an admin, I can review the observed-but-not-yet-canonical freestyle vocabulary together with the open questions blocking its adjudication, so that I can prepare a ruling with the evidence in front of me.

Success Criteria:

- The workbench presents the open decisions as a packet. Each decision carries its question, the recommended answer, the alternatives considered, the evidence behind it, the consequences of deciding either way, and the observed names it covers.
- A decision's coverage includes both names observed in the corpus and names already adjudicated outside the platform, counted together so the size of the decision is visible at a glance.
- Decisions with no remaining names are omitted, so the packet shows only what is still open.
- Alongside the packet, the full observed vocabulary lists as a table, filterable by one dimension at a time: object type, evidence state, blocking decision, owner, publication state, public section, and source. An unrecognized dimension shows the unfiltered table.
- Curation diagnostics for observed names appear only here: parser confidence, failure class, and the provenance of a prior ruling. The public observational page shows none of them.
- A name already in the dictionary, as a trick or an alias, is excluded from the packet, so the workbench shows only what still needs a decision.
- This surface is read-only. It performs no writes and records no audit entry. A ruling is resolved by publishing its trick, from its draft (A_Publish_Freestyle_Trick_From_Draft) or from the trick editor when the trick is held (A_Edit_Freestyle_Trick), not here.
- << V2 SCOPE >> An admin records any other Emerging Vocabulary ruling in the app, with an audit entry.

### A_Author_Freestyle_Notation_Draft

Access: Only admins can use the notation backlog, the drafts list, and the authoring form, on behalf of the platform's freestyle curator identity. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login. Authoring a ruling that does not exist returns 404.

Story: As an admin, I can see the Emerging Vocabulary rulings whose identity and difficulty are settled but whose movement is not, and author the execution notation and where it came from onto one of them, so that a name can later become a canonical trick without a curator re-establishing what is already settled.

Success Criteria:

- The backlog lists the open rulings released by a curator decision rather than by a doctrine question, whose evidence does not already carry the movement, and that have no authored notation, grouped by the decision that released them. Each shows its identity, evidence, owner, source and note. The backlog is read-only and links to the drafts list.
- The authoring form shows what the ruling already settled beside the notation field, asks where the notation came from and how it was produced from fixed vocabularies, offers a ratified convention for a derivation, and states the scoring-bracket count as information.
- A save requires a notation of at most 500 characters, an answer to both provenance questions, a convention when and only when the method is a derivation, and accepts an optional provenance note. A refused save writes nothing and keeps the submitted values.
- A saved draft leaves the backlog and appears on the drafts list. The ruling's own decision, blocker and owner are unchanged, and no canonical trick is created.
- A resolved ruling is history: its authoring page states that its notation can no longer be changed and offers no form, and a submitted save is refused.
- Audit: each save appends one `freestyle.adjudication_notation.authored` row recording the admin actor, timestamp, ruling id, the new notation and provenance, and the values it replaced, in the same transaction as the write.

### A_Publish_Freestyle_Trick_From_Draft

Access: same as A_Author_Freestyle_Notation_Draft. Publishing a ruling that does not exist returns 404.

Story: As an admin, I can create a canonical freestyle trick from an authored notation draft, so that new vocabulary enters the dictionary through the application with curator-grade validation.

Success Criteria:

- The publication form shows the draft's notation and provenance and does not ask for them again. The curator supplies the canonical name, ADD, base trick, category, an optional family override, description, aliases, source link and modifier links.
- Publication is refused, with the reason stated and no form offered, when the ruling is already resolved, has no authored notation, is not about a complete trick, is held on an identity or open doctrine question, or is held pending recovery of its source.
- A save is refused, writing nothing, when the ADD is not a whole number or disagrees with the scoring-bracket count; the name or its slug is already a trick or an alias; the name is written as a slug; the base, category or family override is not in the dictionary; an alias collides with a canonical slug, repeats the trick's name or is longer than 200 characters; a source is missing where the notation rests on one; the source's own notation is missing for a source-notation basis; or a modifier is unregistered.
- A published trick is active and curated, carries the draft's notation as its execution notation, with its provenance, takes its family from its base unless overridden, sorts after the existing dictionary, and gets the aliases, source link and modifier links it was given. Its movement notation is added afterwards in the trick editor (A_Edit_Freestyle_Trick).
- The ruling resolves to the new trick in the same transaction and stays as history; a ruling cannot be published twice, and a ruling already recorded against a different trick is refused. A published trick's slug is permanent: the trick editor can hide it but never delete it, and hiding it does not reopen the ruling.
- Audit: one `freestyle.trick.published` row names the new slug, the ruling and the curator's choices, in the same transaction as the writes.

### A_Edit_Freestyle_Trick

Access: Only admins can edit freestyle dictionary content, on behalf of the platform's freestyle curator identity. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login. Editing a slug that has no trick row returns 404.

Story: As an admin, I can edit a freestyle trick dictionary row and the aliases, sources, and modifier links attached to it, with curator-grade validation and an audit trail, so that freestyle content is maintained in the running application once the live database is the source of truth for it.

Success Criteria, Row fields:

- Editable row fields are the canonical name, the ADD value, the movement and execution notation, the trick family, the base trick, the category, the active flag, the browse sort position, the review status (curated, expert-reviewed, or pending), and the editorial prose fields: the description, the short description, the execution summary, the learning notes, the prerequisite notes, the pronunciation, and the execution-notation source note. They also include the derivatives and naming notes on the trick page, the trick it is the reverse of, the public family it is filed under when that differs from its family, what kind of row it is (a trick, a modifier, an operator, a catch surface, or under review), and the terminal trick whose "Tricks that land here" list names it, with its place in that list, its operator-by-operator ADD breakdown, the operators it falls back to when it has no modifier links, its expanded execution notation, the lines under its two notation headings, and the aspect of its definition under review, if any. Every field that shapes what a reader sees on a trick page has an in-app edit path, so no trick content freezes once the live database is the source of truth.
- A save that passes validation writes the trick row through a prepared statement; the database write is the contract.

Success Criteria, Validation (enforced at the write; a save that fails any check is rejected with a clear message and the submitted values preserved):

- When the ADD is a whole number and the execution notation carries scoring brackets, their count equals the ADD; a notation without them is not checked.
- The editor never changes a modifier's or operator's own ADD: that changes only through the modifier editor (A_Edit_Freestyle_Modifier).
- A non-empty base trick names a trick in the dictionary.
- The display-name-to-slug naming rule holds: the normalized canonical name reproduces the slug, honoring the curator-maintained genuine-hyphen exception list. This check applies to a name the admin changes; an existing row whose stored name predates the one-time name normalization stays editable in its other fields without the naming check blocking the save.
- The naming rule is the one the freestyle content pipeline's quality gate applies, so a save that would fail that gate is refused in the application rather than accepted and reconciled later.

Success Criteria, Aliases:

- Admin can add and remove alias rows for the trick, and change an alias's class and whether it shows on the trick page or only serves search. Alias slugs use the lowercase-underscore form. An alias slug that collides with an existing canonical trick slug is rejected with an inline error.

Success Criteria, Sources and modifier links:

- Admin can attach and detach the trick's source rows and source links, and add and remove its modifier links.

Success Criteria, Activation and publication:

- Admin can set the active flag and the review status. A trick whose ADD is settled but whose structure is contested can be held (kept inactive or unpublished) rather than published, preserving the held-not-published publication rule for contested structures. Saving a held trick (inactive and pending) as active or with a settled review status publishes it: the Emerging Vocabulary ruling it answers resolves to it in the same transaction, with this editor's validation rather than the publication form's.
- A save that makes a trick active is refused while an alias holds the trick's slug, and names the trick that alias belongs to.
- A save that makes a trick inactive is refused while another record needs it active: its aliases and modifier links, media tagged with its hashtag, other tricks filed under it as their family, another active trick built on it as its base, or an open Emerging Vocabulary ruling linked to it. The refusal shows each kind, its count and a link to resolve it. Source links, audit history, resolved rulings, records history and saved gallery criteria never block.

Success Criteria, Atomicity:

- Each curator action is independently transactional: the submitted trick, alias, source, or modifier-link change and its audit entry either land together or not at all. The actions are independent by design, and one action never rewrites attached rows the curator did not submit, so a trick edit cannot disturb alias curation and an alias edit cannot disturb the trick row.

Audit:

- Every edit of a trick row, and every create, edit, and delete of an attached alias, source, or modifier-link row, appends one audit_entries row recording the admin actor, timestamp, a freestyle-namespaced action type (for example `freestyle.trick.updated`), and the affected trick slug or row id, parallel to A_Upload_Curated_Media, A_Override_Member_Data, and the other admin content actions.

### A_Edit_Freestyle_Modifier

Access: same as A_Edit_Freestyle_Trick. Editing a slug that has no modifier row returns 404.

Story: As an admin, I can create a freestyle modifier and edit an existing one, with curator-grade validation, a confirmation before an ADD change takes effect, and an audit trail, so that the modifier vocabulary is maintained in the running application with no database migration.

Success Criteria, Fields:

- Create takes the slug, the display name, the ADD bonus, the modifier type, notes and a beginner note; edit changes every field but the slug. The rotational ADD bonus is always saved equal to the ADD bonus.
- The modifier registry is the single home of a modifier's ADD: computed ADD, first-class status and every public surface read it from there.
- Edit also sets where the trick dictionary's browse-by-modifier view lists the modifier: its group (one the view defines; none lists it under the catch-all group), its position in that group, and whether it gets a full browse section of its own.

Success Criteria, Validation (a save that fails any check is rejected with a clear message and the submitted values preserved):

- The slug is lowercase letters, digits and underscores, and is not already a modifier, trick or alias slug.
- The ADD bonus is a whole number zero or greater, and the type is one the registry allows.
- A new modifier's slug is refused when it is one of the notation renderer's fixed words (a rotation, direction, surface, footedness, repetition or suffix word such as rev, toe or stall), because notation would always show it as that word and never as the modifier.

Success Criteria, ADD changes:

- A change to a modifier's ADD first shows a confirmation page listing every linked trick whose stored ADD would no longer match its computed ADD, each linking to its edit page, under a caution that the change is live at once. It saves only from that page. The modifier editor never rewrites a trick's ADD; the curator corrects each listed trick through A_Edit_Freestyle_Trick.

Success Criteria, Durability:

- Before go-live, on a developer machine, a save is written back to the committed authoring files as every freestyle curation screen's is, so a rebuild reproduces it.

Audit:

- Every create and edit appends one audit_entries row recording the admin actor, timestamp, a freestyle-namespaced action type (`freestyle.modifier.created` or `freestyle.modifier.updated`), the modifier slug and, on an edit, each changed field's value before and after.

### A_Edit_Freestyle_Operator

Access: same as A_Edit_Freestyle_Trick. Editing a slug that has no operator returns 404.

Story: As an admin, I can add a freestyle operator and edit an existing one, with validation and an audit trail, so that what each operator is, and where the operators page lists it, is maintained in the running application with no deployment.

Success Criteria, Fields:

- An operator has its slug, its name, its kind (core operator, set, body, compound set, compound body, historical name or quantifier), a one-sentence definition, and optionally a decomposition, a note shown under the decomposition, worked examples, a source note, and whether it still awaits a curator's confirmation. Add takes every field; edit changes every field but the slug.
- An operator may also be placed in one of the groups the operators page defines, at a position within that group; an operator in no group is not listed there. The groups and their headings are page prose kept in code.
- An operator holds no ADD: a modifier's ADD has its single home in the modifier registry (A_Edit_Freestyle_Modifier). An operator's slug may equal a modifier's, and then the two describe the same thing.
- A change shows on the operators page and wherever a surviving page states what the operator is.

Success Criteria, Validation (a save that fails any check is rejected with a clear message and the submitted values preserved):

- The slug is lowercase letters, digits and underscores, and is not already an operator or alias slug.
- The name and the definition are present, and the kind and the group are ones the editor offers.

Success Criteria, Durability:

- Before go-live, on a developer machine, a save is written back to the committed authoring files as every freestyle curation screen's is, so a rebuild reproduces it.

Audit:

- Every add and edit appends one audit_entries row recording the admin actor, timestamp, a freestyle-namespaced action type (`freestyle.operator.created` or `freestyle.operator.updated`), the operator slug and, on an edit, each changed field's value before and after.

### A_Edit_Freestyle_Family

Access: same as A_Edit_Freestyle_Trick. Editing a slug that has no family row returns 404.

Story: As an admin, I can edit a freestyle family, with validation and an audit trail, so that how families are named, grouped and taught is maintained in the running application with no database migration.

Success Criteria, Fields:

- Editable fields are the display name, the parent family (empty for a root family), the display tier (family parent or minor lineage), the display order, the hook shown under the family page's title, the plain-language description of what the family is, an optional plain-language reading, why it matters, how to recognize one, the related families, the shared-structure line, a curator reference not shown on public pages, the family note on its anchor trick's page, and the other family labels that fold into it. The slug is never edited.
- Which tricks belong to a family is set on each trick (A_Edit_Freestyle_Trick); member lists, member counts and example tricks are computed when read.

Success Criteria, Validation (a save that fails any check is rejected with a clear message and the submitted values preserved):

- A non-empty parent names a root family (one with no parent of its own), so a family is never its own ancestor.
- A non-empty parent is also a family parent, so every branch's parent has a page; a family parent that any branch names cannot be moved to minor lineage while that branch names it.
- The tier is one the roster allows, and a universal catch surface (toe stall, clipper stall) cannot become a family parent.
- Each related family names another family, never the family itself.
- A folded label is a trick family label, not the slug of a family, and no label folds into two families.
- The display order is a whole number that orders families on the By-family browse; it never identifies a family.

Success Criteria, Display:

- A saved change shows on the next read of the family page, the By-family browse and every other surface that names the family. A family moved out of family-parent tier loses its page (404) and every link to it, per V_Learn_Freestyle.

Success Criteria, Durability:

- Before go-live, on a developer machine, a save is written back to the committed authoring files as every freestyle curation screen's is, so a rebuild reproduces it.

Audit:

- Every edit appends one audit_entries row recording the admin actor, timestamp, the action type `freestyle.family.updated`, the family slug and each changed field's value before and after.

### A_Edit_Freestyle_Set

Access: same as A_Edit_Freestyle_Trick. Editing a slug that has no set row returns 404.

Story: As an admin, I can create a freestyle set and edit an existing one, with validation and an audit trail, so that the set vocabulary is maintained in the running application with no database migration.

Success Criteria, Fields:

- Create takes the slug, the display name, the set group, the formula, the plain-language explanation and the related sets, each with an optional link label (an empty label shows the related set's name); edit changes every field but the slug.
- The formula may be empty; the set page then shows no formula.
- A set can be held off the encyclopedia list while its status is undecided; its page still resolves.

Success Criteria, Validation (a save that fails any check is rejected with a clear message and the submitted values preserved):

- The slug is lowercase letters, digits and underscores and is not already a set slug. It may equal a trick or modifier slug, because a name that is both has both pages.
- The set group is one the encyclopedia defines, and every related set names an existing set other than this one.

Success Criteria, Display:

- A created set has its page, its encyclopedia list entry and its sitemap entry on the next read, with no deployment. It renders the standard set page; a teaching guide is added separately by a code change.

Success Criteria, Durability:

- Before go-live, on a developer machine, a save is written back to the committed authoring files as every freestyle curation screen's is, so a rebuild reproduces it.

Audit:

- Every create and edit appends one audit_entries row recording the admin actor, timestamp, a freestyle-namespaced action type (`freestyle.set.created` or `freestyle.set.updated`), the set slug and, on an edit, each changed field's value before and after.

### A_Edit_Freestyle_Glossary

Access: same as A_Edit_Freestyle_Trick. Editing a slug that has no glossary term returns 404.

Story: As an admin, I can add, edit and remove A to Z glossary terms, with validation and an audit trail, so that the glossary is maintained in the running application with no deployment.

Success Criteria, Fields:

- A term has its displayed term, its slug, a one-sentence definition, its aliases, and an optional link to deeper material with its label. The slug is fixed when the term is added, because other pages link to `#term-{slug}`. Order on the page is alphabetical and computed when read.

Success Criteria, Validation (a save that fails any check is rejected with a clear message and the submitted values preserved):

- The term, slug and definition are present; the slug is unique; an alias does not equal another entry's term.
- The link and its label are both present or both absent, and the link is a path on this site.

Success Criteria, Removal:

- Removing a term takes effect at once, with no confirmation page. The edit page says that the entry and any links to its anchor stop working.

Success Criteria, Durability:

- Before go-live, on a developer machine, a save is written back to the committed authoring files as every freestyle curation screen's is, so a rebuild reproduces it.

Audit:

- Every add, edit and removal appends one audit_entries row recording the admin actor, timestamp, a freestyle-namespaced action type (`freestyle.glossary_term.created`, `.updated` or `.removed`), the term slug and, on an edit, each changed field's value before and after, or on a removal what was removed.

### A_Register_Freestyle_Source

Access: Only admins can list or create dictionary provenance sources. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login.

Story: As an admin, I can register a provenance source for the freestyle dictionary, so that a trick's attribution can point at a stable, citable record of where its information came from.

Success Criteria:

- The registry lists the existing provenance sources with their permanent identifier, type, label, and retrieval timestamp.
- Admin can create a source by supplying its permanent identifier, its type, its label, and the timestamp at which the source material was retrieved. The retrieval timestamp is required, because a provenance claim without a retrieval date cannot be re-checked against a source that has since changed.
- The permanent identifier is curator-supplied rather than generated, so a source keeps the same identity across a rebuild of the dictionary and the attributions pointing at it stay valid. It uses lowercase letters, digits, hyphens, and underscores, beginning and ending with a letter or digit, and a value already in use is rejected.
- A source may also carry a URL and curator notes.
- A trick's own source attachment and detachment is a separate capability (A_Edit_Freestyle_Trick); this surface owns only the registry the attachments point at.
- This registry is distinct from the media-source registry that curated media may reference by source id (A_Upload_Curated_Media).
- Creating a source appends one audit entry, in the same transaction as the row it records.

### A_Edit_Freestyle_Record

Access: Only admins can add or edit freestyle world-record rows, on behalf of the platform's freestyle curator identity. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login. Editing a record id that has no row returns 404.

Story: As an admin, I can add a new freestyle world-record row and edit an existing one, with validation and an audit trail, so that the freestyle records the site publishes stay current and correct once the live database is the source of truth for them.

Success Criteria, Listing:

- Admin can list and search the records by holder, trick name, and record type, and open one to edit.

Success Criteria, Row fields:

- Editable fields are the record type, the record holder (either a linked historical person or a free-text display name), the trick name, the structured sort name, the adds count, the numeric or text value, the achieved date and its date precision, the source, the confidence rating, the video link and timecode, the notes, and a curator review note (shown on the public records page, which then links the record to no trick), plus the superseded-by pointer to the record that later beat this one.
- The record id and the created and updated timestamps are read-only; the timestamps are stamped on write.
- A save that passes validation writes the record row through a prepared statement; the database write is the contract.

Success Criteria, Validation (enforced at the write; a save that fails any check is rejected with a clear message and the submitted values preserved):

- The record type and the source are non-empty.
- At least one of a linked historical person or a free-text display name is present; a linked person must reference an existing historical-person row.
- The date precision is one of day, month, year, or approximate, and the achieved date is consistent with it.
- The confidence rating is one of verified, probable, provisional, or disputed.
- The adds count and the numeric value are each empty or a number.
- The superseded-by pointer, when set, references an existing record other than the row itself, and not one this record already superseded.

Success Criteria, Superseding and status (no ordinary delete):

- A record that another outscores is retired by pointing its superseded-by at that record, whether it was set earlier or later, never by deletion.
- A record whose accuracy is in question is marked disputed or provisional through its confidence rating rather than removed.
- This story provides add, edit, correction, confidence change, and superseding. It does not provide a hard delete: a duplicate or mistakenly entered row is marked disputed, which takes it off every public page while the row and its history are kept.

Audit:

- Every add and edit of a record row appends one audit_entries row recording the admin actor, timestamp, a freestyle-namespaced action type (for example `freestyle.record.updated`), and the record id, parallel to A_Edit_Freestyle_Trick and the other admin content actions.

### A_Edit_Consecutive_Kicks_Record

Access: Only admins can add or edit consecutive-kicks record rows, on behalf of the platform's freestyle curator identity. Non-admin authenticated members receive 403; unauthenticated visitors receive 302 to login.

Story: As an admin, I can add, edit, and remove a consecutive-kicks record row and set its display position, with validation and an audit trail, so that the consecutive-kicks records the site publishes stay current once the live database is the source of truth for them.

Success Criteria, Listing:

- Admin can list the rows grouped by section and record type and open one to edit.

Success Criteria, Row fields:

- Editable fields are the section, subsection, record type, year, rank, both player names, the score, the note, the event date, the event name, the location, and the display position.

Success Criteria, Validation (enforced at the write; a save that fails any check is rejected with a clear message and the submitted values preserved):

- The section, subsection, and record type are non-empty. The section is one of the four the public page shows, and a row has a score or a note.
- The score and the rank are each empty or a whole number.
- The display position is a unique whole number.

Success Criteria, Row identity:

- Each record carries a stable surrogate identifier plus created and updated timestamps, and the write path keys on that identifier. The display position is a separate mutable field controlling presentation only, so reordering a record leaves its identity, its audit trail, and any edit target untouched.

Audit:

- Every add, edit, and remove of a row appends one audit_entries row recording the admin actor, timestamp, a freestyle-namespaced action type (for example `freestyle.consecutive_record.updated`), and the row's stable identifier.

### A_Create_News_Item

Access: Only admins can manually create a news item.

Story: As an admin, I can manually author a news item so that I can publish announcements not auto-generated by system events.

Success Criteria:

- Admin can create a news item with: title (required, max 200 chars), body text (required, Markdown, whose links may point to pages on the site or outside it), optional linked entity reference (event ID, club ID, or none), and publish date (defaults to now). << V2 SCOPE >> The linked entity may also be a vote.
- The form shows a preview of the item as it will appear before it is saved, and a refused form re-renders with every field as typed and a field error on each problem.
- An admin-created item is labelled News and shows no byline.
- Created news item is immediately visible in the news feed (or at the specified publish date if future-dated).
- Creation is audit-logged with admin ID, timestamp, and news item ID.
- Manually created news items can be edited or deleted via A_Moderate_News_Item.

### A_Moderate_News_Item

Access: Only admins can edit, or remove news feed items.

Story: As an admin, I can review and moderate auto-generated news feed items so that I ensure content quality.

Success Criteria:

- The admin news list shows every item, newest first, with its label, its publication date, whether it is hidden or still to be published, and where it came from (written by an administrator, created automatically, or a member's post), blog posts included, each linking to its actions.
- Admin can edit any News item's title, body, linked entity and publish date, automatically created items about events included. A Community post or blog post keeps its member's words: an admin may reject or delete it, never edit it.
- Edited items will reflect updated text in news feed.
- Admin can reject an item, which hides it from every public news surface, and can restore a rejected item. Rejecting a member's post takes a mandatory reason, and any other item an optional one (max 500 chars).
- Admin can delete a NewsItem permanently (hard delete). Deletion is immediate and irreversible.
- Deleting a member's post requires a reason, and for any other item it is optional (max 500 chars).
- Deletion goes through a confirmation page that states the action is permanent before the final button.
- On delete: NewsItem is immediately and permanently removed from the database and hidden from the public feed. The deletion is recorded in the audit log with admin ID, news item ID, any reason given, and timestamp.
- When an admin rejects or deletes a Community post or blog post, its member is emailed with the reason and told they may appeal (`V_View_Community_Standards`).
- A blog post published without review beforehand, and every change an author makes to their own published post, raises a Housekeeping work-queue item in the moderation topic showing the post as it now stands, its author and what happened, with a link to the item's admin news page. A post has at most one such item open. An administrator clears it in one click (Mark Reviewed), or rejects or deletes the post, which clears it too, as does the author's account deletion. An administrator cannot clear the item for their own post.
- All actions audit-logged.

### A_Archive_Club

Access: Only admins can archive a club or mark it junk. A co-leader can make a club inactive but never archive one.

Story: As an admin, I can archive a junk club so that directories stay accurate. Archiving may be used for a club that has no co-leader (for example, a lingering “Needs Leader” item) when the club is confirmed junk; a leaderless club is not archived merely for lacking a co-leader, since that state is tolerated per the Club Lifecycle section.

Success Criteria:

- Sets status: "archived" in club data.
- Archiving is refused while the club still has a current member or co-leader. Someone who has died or deleted their account does not count. Archiving a club its members still hold would leave them attached to something they can neither open nor leave, holding one of their three club slots. A club that looks junk but still has people is made inactive instead, which takes it off the public club list and lets any member who joins or claims it revive it.
- Keeps the club record permanently.
- Records an audit log entry.

## 7.4 Vote Management

<< V2 SCOPE >> Voting and elections are version-two scope. The stories in this section are
design intent for that build and are not part of the v1 launch.

**Vote Status Lifecycle**

All votes have a status field constrained to the following valid values. No other status values are valid.

- `draft`; Vote created but not yet open. Valid transitions: → `open` (automatically when open_datetime is reached), → `canceled` (A_Cancel_Vote).
- `open`; Active voting period; eligible members can submit ballots. Valid transitions: → `closed` (automatically via SYS_Close_Vote when close_datetime is reached), → `canceled` (A_Cancel_Vote).
- `closed`; Voting period ended; awaiting tally. Valid transitions: → `published` (A_Publish_Vote_Results), → `canceled` (A_Cancel_Vote).
- `published`; Results published and visible to all eligible members. Terminal state; cannot be canceled or reversed.
- `canceled`; Vote voided before results were published. Terminal state.

### A_Create_Vote

Access: Only admins can configure and create voting topics.

Story: As an Administrator, I can create a vote (election or issue vote) so that eligible members can participate securely within a defined window.

Success Criteria:

- Admin defines: title, description, vote type (Election / Issue), nomination window (optional), voting window, ballot type (single-choice / multi-choice), and background materials (text + links/attachments).
- Admin selects the vote's bylaws validity rule, which fixes the thresholds the system checks at tally time: `membership_resolution` (adoption requires at least 10% of the eligible members to participate and a majority of the ballots cast), `bylaws_amendment` (the same 10% participation floor with a two-thirds affirmative share of the ballots cast), or `none` for a vote the bylaws thresholds do not bind. The rule is a configuration choice per vote, not a system constraint derived from vote type, and it is locked when the vote opens alongside the option set and the eligibility snapshot.
- Admin defines eligibility rules using member attributes and flags (Tier status, HoF, BAP, Board flags) or an explicit inclusion list. The eligibility rule set also includes `voting_members_of_group(group_id)`: when this rule is configured, eligible voters are members where `group_member_affiliations.group_id = group_id AND is_current = 1 AND is_voting = 1`, evaluated and snapshotted at vote-open time. The voting marker is what enfranchises, not membership: a roster can carry a director whose seat is filled but not yet seated, and that seat does not vote. Eligibility predicates can be combined (for example: Tier 2 AND `voting_members_of_group(finance_committee)`).
- System validates: date ordering, required fields, and that eligibility rules are internally consistent.
- For an election, the system warns, without blocking, when the nomination period is shorter than 30 days or starts outside the windows Article VII Section 2 of the bylaws allows, or the voting window falls outside September 1 to November 30 as Section 3 requires; the board decides the dates.
- The admin publishes the accepted nominations in the vote announcement and a news item; the platform has no separate nominations feature for this.
- A `bylaws_amendment` vote records the date its proposed text was published on the site, and cannot open until 10 days after that date, as the bylaws' amendment clause requires.
- System generates a unique vote ID and audit-log record of creation.
- For HoF elections, any member can submit nominations during the nomination window, but to be included in the ballot, the nominated candidates must provide an affidavit that explains their qualifications, basically their footbag career achievements. This information will be included as part of the vote’s background materials.
- Eligibility for candidates/options is enforced by the vote’s configured rules.
- At ballot open, the set of options is locked.
- Eligibility Changes: Members cannot gain or lose eligibility after vote opens, ensuring fairness.
- Eligibility is evaluated and snapshotted at the moment the vote transitions to `open` status. Eligible members at vote-open time are written as rows into `vote_eligibility_snapshot`. Members retain voting rights for the full voting window even if their tier, flags, or group membership change while the vote is open.
- Group-scoped votes follow the same encryption, receipt-token, decrypt-audit, and tally rules as all other votes; there is no lightweight or non-encrypted variant.
- If the referenced group in a `voting_members_of_group` rule is archived after the vote opens but before the vote closes, the open vote continues to completion using the frozen snapshot; the system creates an admin notification but does not cancel the vote automatically.
- Members may request a vote via `M_Contact_IFPA_Admin` using the "Vote creation request" category. The admin reviews the request through `A_Resolve_Contact_IFPA_Admin_Request` and then configures the vote through this story if approved.

### A_Publish_Vote_Results

Access: Only admins can publish vote results.

Story: As an Administrator, I can publish the results of a vote so that members can see outcomes.

Success Criteria:

- All decryptions logged to audit trail.
- Publish tally with transparent vote counts visible to all members**.**
- System provides tallies according to the configured ballot type.
- Admin can publish results and optionally include a short written summary.
- Publish creates a news item linking to the vote results page.
- System provides vote receipts/verification support as described in member voting stories.
- Publishing results does NOT automatically change member roles/flags (e.g., boardMember). Once the vote is certified, the site lists the winners with the status and its reason already filled in from the result, and an admin approves them in one click. The admin can change the reason, or leave out a winner who declines.
- The person responsible for the vote certifies it: the IFPA secretary for a Board vote, the Director of the Hall of Fame for a Hall of Fame vote, and likewise for any other honor.
- The system computes the bylaws validity check for the vote's configured validity rule and displays it beside the tally: the eligible-member count taken from the vote's eligibility snapshot, the number of ballots cast, the participation share against the 10% floor, and the affirmative share against the majority or two-thirds threshold, each marked met or not met. A vote whose validity rule is `none` displays the participation figures with no threshold verdict.
- The computed figures and the met/not-met outcome are recorded in the `vote.ballot_tallied` audit entry with the tally. The check is informational: it never blocks publication and never changes member roles or flags, and it does not certify the vote, which stays the certifying person's own decision.
- Tallying is permitted only when vote.status equals 'closed' AND current server timestamp exceeds vote.close_datetime. The system enforces both conditions to prevent early result access.
- Individual decrypted ballots are never logged or stored in plaintext. The system aggregates vote totals in memory and discards individual ballot contents immediately after counting. The tally writes one `vote.ballot_tallied` audit entry naming the administrator as actor and the vote as entity, carrying the aggregate result summary (totals only, not individual votes).
- Data Export / vote participation records: for each vote the member participated in, the export includes vote title, vote ID, and submission timestamp. The raw receipt token is not included in the export. Members who need to verify their ballot must use the receipt token from their original email.
- After HoF election results are published (or the vote is canceled), the cycle's nomination rows are closed out, so candidacy stays scoped to its own nomination year and the next cycle starts clean.

### A_Cancel_Vote

Access: Only admins can cancel a vote.

Story: As an admin, I can cancel a vote that has not yet had results published so that erroneous or compromised elections can be voided.

Success Criteria:

- Admin can cancel a vote in `draft`, `open`, or `closed` state. Votes in `published` state cannot be canceled.
- On cancellation: vote status set to `canceled`. All eligible members who have not yet voted receive a cancellation notification email. Already-cast ballots are retained in encrypted form for audit purposes but results are never published.
- Cancellation reason is required (free-text field, mandatory) and is audit-logged with admin ID, vote ID, reason, and timestamp.
- canceled votes are visible in vote history with status `canceled` and the cancellation reason displayed.

## 7.5 Email

### A_Send_Mailing_List_Email

Access: Only Admins can send email to general mailing lists from the platform. Event Organizer email is scoped to an organizer's own event participants and is handled via `EO_Email_Participants`, not via this story. Exception: the IFPA announce list (announce@footbag.org) may be sent to by any Tier 2 or Tier 3 member, as defined in M_Send_Announce_Email. << V2 SCOPE >> Member sending to a group is handled via `M_Email_Group`, not via this story; admins retain the ability to send to a group's associated `MailingList` via this story for exceptional platform-level notifications.

Story: As an admin, I can send announcements to a platform-configured mailing list so that I communicate with the community.

Success Criteria:

- Admin composes email and selects target list (newsletter, announce, board-announcements; in v2, also group-backed lists in exceptional cases).
- Organization-wide announce list is retained; only Admins may send to general mailing lists through this story. Exception: the IFPA announce list (announce@footbag.org) may be sent to by any Tier 2 or Tier 3 member via M_Send_Announce_Email; the Admin-only rule applies to all other mailing lists managed through this story.
- << V2 SCOPE >> Member sending to a group is the responsibility of `M_Email_Group`, including the `restricted_sending` and `subject_prefix` behaviors. An admin send via this story to a group-backed `MailingList` bypasses `restricted_sending` and is intended for critical platform notifications that must reach the group. Such a send lands in the group's record like any other message, as a new thread with no parent, readable on the group page per `M_Read_Group_Discussion`, so the record shows everything the group was sent and by whom. Such admin sends are audit-logged with admin ID, group ID, list ID, archive row, recipient count, and timestamp.
- System enumerates recipients from MailingListSubscription records for the chosen MailingList, applying subscription status.
- Sends to all subscribed members via outbox pattern.
- Email delivery respects bounce list.
- All sends logged to audit trail.
- Every bulk email to a subscription-backed list that members may manage carries the one-click unsubscribe headers, per `M_Unsubscribe_One_Click`. << V2 SCOPE >> A group-backed list carries none: membership of the group is what puts the member on it, so the message tells the reader how to leave the group on the site instead.
- Delivery status visible: senders see sent, bounced, and suppressed counts.
- Each mailing list has a configurable outbound alias/from-identity (e.g., announce@footbag.org), or the no-reply sender. Whichever is set, it sends without accepting replies.
- Each sent mailing list email is archived (subject/body/sender/list/timestamp/recipient count) and browseable by admins.
- Email body is plain text (no HTML).
- Before anything is sent, a check page shows the email exactly as recipients will receive it, with its sender, subject, list and number of recipients. The administrator confirms three things there: the list and number are right, the subject and message are proofread, and the names, dates, times, places and web addresses are checked. The send is refused until all three are confirmed, and the administrator can go back and edit with the text kept.
- An administrator's own send needs no approval from anyone else; its controls are the check page, permissions, audit logging, the one-click unsubscribe headers, and rate limits where applicable.

### A_Manage_Mailing_Lists

Access: Only admins can view and manage mailing lists.

Story: As an administrator, I can create, update, and archive mailing lists that are backed by MailingList and MailingListSubscription data objects, so that we can manage bulk email communications in a controlled and auditable way without hard-coding specific lists.

Success Criteria:

- The system seeds an initial set of core MailingList records (for example: newsletter, board-announcements, event-notifications, technical-updates, admin-alerts), but these are only an initial default set, not the full or fixed set of lists.
- Admins can create additional MailingList records at any time (for example: regional lists, project-specific lists), by specifying name, description, and whether the list is member-manageable or admin-only.
- For each MailingList, admins can view key analytics including total subscribers and counts by status (subscribed, unsubscribed, bounced, complained), based on MailingListSubscription records.
- Admins can change a subscription-backed MailingList’s status to archived so that it no longer appears in member subscription controls or new email send flows, while all historical mailing data and subscriptions remain preserved for audit and reporting. The admin-alerts list is the exception: it cannot be archived, because Team Alerts go to it.
- For member-manageable lists, subscription/unsubscription is primarily controlled by the member from their profile page; admins can only make limited manual adjustments in exceptional cases, never releasing a bounced or complained address, which only the member's own act does, and all such manual changes are audit-logged with admin identity, timestamp, and any reason given.
- For admin-only lists (for example admin-alerts), subscriptions are controlled by admin configuration or system roles rather than member toggles, and the rules for who is subscribed are clearly documented in the list metadata.
- `MailingList` records support two behavior fields: `subject_prefix` (string, max 32 chars, default empty; when non-empty, prepended to outgoing subjects in the form `[prefix] subject`); and `restricted_sending` (bool, default false for general lists and default true for group lists; when true, only the configured allowed-sender population may compose). On a general list both are the admin's. << V2 SCOPE >> On a group-backed list the admin sets their initial values when enabling the group's mail and the group's owner maintains them thereafter, per `GO_Configure_Email_Settings`; enabling and disabling the mail itself stays the admin's.
- A `MailingList` record is either subscription-backed or group-backed. A subscription-backed list takes its recipients from its `MailingListSubscription` rows, which members manage through `M_Manage_Email_Subscriptions`. << V2 SCOPE >> A group-backed list names a group and takes its recipients from that group's current roster when the send fans out; its subscription rows record deliverability state (bounced, complained, suppressed) and the roster remains the single record of membership.
- << V2 SCOPE >> Group-backed `MailingList` records are excluded from the member-facing `M_Manage_Email_Subscriptions` view, and their sends carry no unsubscribe control: membership of the group is what puts a member on the list, so the member leaves the group to stop receiving it, and every group message says so in its own text.
- << V2 SCOPE >> A group-backed `MailingList` sends from a no-reply from-identity, which is not admin-configurable. A group has no address of its own and takes no inbound mail, so a reachable reply address would send part of the group's record somewhere the group cannot read it. Replies are composed on the group page, per `M_Email_Group`.
- << V2 SCOPE >> When an Admin enables email on a group via `A_Create_Group` or `A_Edit_Group_Properties`, the system creates the associated group-backed `MailingList` naming that group.
- << V2 SCOPE >> When an Admin disables email on a group, the associated `MailingList` is archived per the existing archive semantics and accepts no further sends.

## 7.6 System Configuration

### A_View_Stripe_Config_And_Payments

Access: Only admins can view Stripe configuration and payment details.

Story: As an administrator, I can view a Stripe configuration and payments dashboard that shows test/live mode, webhook health, and recent payment volumes by category, so that I can quickly confirm that payments infrastructure is healthy and decide when to investigate deeper using the detailed payments and reconciliation views.

Success Criteria:

- The admin Stripe dashboard clearly shows whether the system is in test or live mode and when this mode was last changed.
- The dashboard shows webhook health, including the timestamp of the last successful webhook and counts of failures over a recent window (for example the last 24 hours), with obvious warning states when webhooks are failing or have been silent for too long.
- The dashboard shows which mode the loaded payment credential is actually in, test or live, taken from the credential the running process holds rather than from configuration, so a half-applied arming change is visible rather than silent. It shows no other key information: no identifier, no fragment of the key, and no age. Key rotation and its cadence are System Administrator responsibilities, tracked against the provider's own key records and the operator rotation runbook, not surfaced to application administrators who cannot act on them.
- The dashboard summarizes recent payment volume, broken down by category (donations, membership fees, event registrations) for a configurable time window (for example last 30 days), including both count and total amount, counting live-mode rows only and stating how many rows were set aside.
- From this dashboard, admins can navigate directly to the “All Payments” view and the “Reconciliation Issues” view described in A_Reconcile_Payments for deeper inspection.
- The dashboard is read-only and offers no state-changing control. It links to the “All Payments” and “Reconciliation Issues” views for deeper inspection, and to the payment provider's own event log for the per-delivery detail of a failed webhook. Halting live payments and rotating keys are System Administrator actions run by script, not application-administrator buttons: the payments pause flag has no application write path, and disarming payments requires the provider's webhook endpoint be disabled first. Where the dashboard shows a warning state, it names the operator procedure that clears it.
- << V2 SCOPE >> The dashboard gains a PayPal panel showing the same things for PayPal: whether it runs against PayPal's sandbox or live PayPal, taken from the credential the running process holds; PayPal webhook health; and PayPal's share of recent payment volume. Disarming PayPal requires its webhook be removed at PayPal first.

### A_Configure_System_Parameters

Access: Only admins can configure system-wide parameters.

Story: As an admin, I can view and adjust key system parameters in one place so that policies remain consistent, small changes do not require code deployments, and system behavior matches IFPA’s current decisions. Note that some parameters must be configured by an AWS System Administrator instead.

Success Criteria:

- There is a single System Parameters admin view that shows all supported configuration settings grouped into clear sections (for example: Membership and Pricing, Donations and Payments, Email and Notifications, Media Uploads, Data Retention and Cleanup, Grace Periods, System Health and Alarms, Session Timeout). The Media Uploads section allows an admin to view and adjust the photos per hour, photos per submit, size per photo and total per submit limits, each within a fixed maximum the code enforces.
- All Administrator-configurable system parameters have normative default values defined in the Configurable Parameters subsection of this document. The initial database creation process must load those defaults into the corresponding tables. Defaults reflect IFPA rules where applicable, and otherwise reflect privacy, security, and legal-retention requirements.
- The Membership and Pricing section allows an admin to view and adjust: Tier 1 IFPA Member price (USD). Tier 2 IFPA Organizer Member price (USD).
- The Donations and Payments section shows the "Pause payments" emergency switch (default: off) read-only, alongside the operator procedure that changes it. When set, new membership purchases, donations and paid event registrations are refused before any Stripe Checkout session is started, while existing payments and webhooks continue to process. An admin cannot toggle it: the application has no write path to the flag and none is planned, because halting live payments is a System Administrator action run by script. The same read-only treatment applies wherever this screen shows a flag the application does not own.
- << V2 SCOPE >> The same switch refuses new PayPal checkouts before any PayPal call is made, while PayPal webhooks keep processing so money already in flight settles.
- The Email and Notifications section allows an admin to view and adjust: Maximum email retry attempts for the outbox / notification sender (default: 12 attempts with exponential backoff; after max attempts the item is moved to a dead-letter queue/folder visible to admins). Time between outbox scans / notification runs (configurable; default 30 seconds via `outbox_poll_interval_seconds`) for SYS_Send_Email. The "pause sending" switch (default: off), which stops the worker from sending new outbox items while keeping newly enqueued items pending, is shown read-only here: it is set by operator script, never from the browser. Days-before-event for registration reminder emails in M_Register_For_Event (default: 7 days before event start). Two administrator-configurable days-before-Active-Player-expiry reminder offsets (defaults: 30 and 7 days). Day-of Active Player expiry notification (T+0) is built in and not separately configurable.
- All parameters on this screen: Show current values and defaults, why each default was chosen, and when and why the value was last changed, with short helper text explaining how each value is used (for example “Used by recurring donations job; do not set below X days without CTO approval”). Enforce safe ranges and validation so that admins cannot set obviously invalid values (for example negative days, zero retry count, or unparseable expressions). Are audit-logged when changed, including old value, new value, admin ID, timestamp, and the admin's reason, which is mandatory, and these changes appear in A_View_Audit_Logs / A_View_System_Health where appropriate.
- Changing any of these parameters does not require code deployment: the updated values are read from the SystemConfig data store and automatically picked up by the relevant jobs, flows, and admin views the next time they run.
- The Data Retention Configuration section allows an admin to view and adjust entity-specific retention periods, and states for each one what the period actually does, because "retention" means three different things across this screen and a single label for all of them misleads. The governing principle is that personal data ages out while the record does not:
  - **Anonymize** — the row is kept and its personal fields are cleared, so history and referential integrity survive: the member account deletion grace period, and payment record compliance retention. Both enforced by SYS_Cleanup_Soft_Deleted_Records.
  - **Delete** — the row is removed outright, used where the row *is* the personal data or has outlived its record value: the outbound-copy retention period, which removes a delivered message together with its recipient address and rendered body, and the audit log retention period, which removes audit rows older than the period (never less than seven years) through SYS_Purge_Audit_Entries. The per-send broadcast archive row, which names no recipient, is preserved indefinitely instead.
  - **Hold** — an archive obligation stating how long the record must be *kept*, never a deletion schedule and never a countdown: ballot retention. Nothing in the live database is trimmed by it. Ballot content is encrypted, and destroying IFPA vote records is a governance decision rather than a maintenance one. The stated window is what the archival tier must hold, and the screen presents it that way.
- Admin can create a new dues schedule entry with: tier product (eg: Tier 1 IFPA Member), amount in US dollars, effectiveStartDate, and required reason (“official rule change”, “board decision”, etc.).
- Only one schedule entry per tier product is active for a given effectiveStartDate: a newer entry for the same date takes over from the earlier one, and one dated today starts at once.
- Price schedule changes are audit-logged with admin ID, old active price, new price, effectiveStartDate, reason, timestamp.
- Past entries are immutable/read-only (no edit/delete); admins can only supersede by adding a new entry.

### A_Manage_Email_Templates

Access: Only admins can view or edit email templates. An unauthenticated visitor is redirected to log in; an authenticated non-admin receives 403.

Story: As an admin, I can edit the wording of the emails the platform sends and turn an email type off, so that the platform's voice and its policy can change without a code deployment, while which emails exist and where they are sent from stays under engineering control.

Success Criteria:

- A list view shows every registered template with its key, subject, enabled state, PII classification, and when it was last changed.
- An edit view changes four things and nothing else: subject, body, enabled flag, and PII classification. Templates cannot be created or deleted through the interface. A template's existence, its merge fields, and the code site that sends it are code, so an interface that could create one would only produce a template nothing ever sends.
- Bodies are plain text carrying logic-less single-brace `{token}` merge fields. Validation refuses doubled braces, unbalanced or nested braces, a malformed token, and any token outside the set that variant declares. The token set must match the declared set exactly: an omitted required token sends a broken email, such as a verification message with no link, and an unknown token reaches the member as literal braces.
- Subject and body are both required, and bounded at 300 and 20000 characters.
- Disabling a template suppresses that email type at send time without deleting its content. The edit view warns before a disable takes effect, most strongly for a restricted template, because those are the emails a member cannot complete an action without.
- The PII classification (public, internal, confidential, restricted) is a property of the template rather than of any one message, and records how private its content is. An admin may read any sent message on the email log as the recipient received it, except one that holds a live credential link.
- Every save that changes the template appends exactly one audit entry in the same transaction as the update, so a wording change that committed always carries its record; a save that changes nothing writes nothing.
- Editing an unknown template key is a 404.
- Template content is seeded from committed sidecars before go-live; from go-live the database is the sole source, per the curator content source-of-truth model.

### A_Manage_Admin_Role

Access: Only admins can grant or revoke the admin role for authorized members.

Story: As an admin, I can grant or revoke admin privileges so that I manage the admin team.

Success Criteria:

- Admin can select member and grant/revoke admin role. The role is refused for a member who is restricted or marked deceased and for the platform's own system account, and the member search on that form leaves them out.
- Granting admin requires a confirmation dialog and takes an optional reason. Tier 2 is an invariant of the role rather than a precondition on the person: a target holding less is granted Tier 2 in the same transaction, by the same rule the bootstrap paths apply, and a target already at Tier 2 or Tier 3 keeps the tier they hold. The audit row for the grant records the tier movement.
- Revoking admin requires: confirmation dialog, mandatory reason.
- Admin cannot revoke their own admin status (ensures there is always at least one admin).
- Every role change emails the affected member, saying whether the role was granted or revoked, and nothing else.
- All role changes audit-logged with admin ID, target member ID, action, any reason given, timestamp.
- Granting the admin role automatically subscribes the member to the Admin mailing list used for admin alerts.
- Revoking the admin role automatically unsubscribes the member from the Admin mailing list, without changing any of their other email subscriptions.
- Revoking the admin role raises the administrator-loss recruitment alert in the same transaction, per SYS_Detect_Admin_Loss.

### A_Bootstrap_First_Admin

Access: In development and staging, a register-time email allowlist; in production, the one signed-in member the operator named when provisioning the single-shot token.

Story: As the platform operator, I can bootstrap the first administrator account, so that a fresh deployment (or one with no usable admin left) reaches the governed steady state where A_Manage_Admin_Role takes over.

Success Criteria:

- Development and staging: an environment allowlist (`FOOTBAG_DEV_INITIAL_ADMIN_EMAILS`) grants the admin role at registration. A production process configured with the allowlist refuses to start, and the deploy pipeline refuses to write the value onto a production host, so the mechanism cannot exist in production.
- Production: an operator provisions a single-shot token in the platform's parameter store, naming the one member who may claim it and the reason; it expires after 24 hours. That member, signed in and submitting the matching token, receives the admin role, the Tier 2 invariant grant, and an audit row, in one transaction.
- The claim works whether or not another member still holds the admin role, because a lost admin still holds it. It adds an admin and never removes one: the new admin settles a lost one through the ordinary admin pages. Every failure shape (absent token, mismatch, malformed, expired, another member's token) returns the same non-revealing result, and the claim is rate-limited per IP and per member.
- The token parameter is deleted after a successful grant; the same path is the break-glass recovery when no usable admin remains.
- The audit row carries the operator's reason, which names no one, and the ids of the members who already held the role. The new admin is emailed as for any role change, and every other serving admin is emailed that a recovery grant was made.
- Steady-state admin grants and revocations remain owned by A_Manage_Admin_Role.

## 7.7 Configurable Parameters

Seed these defaults into the database-backed configuration store during initial database creation. Admins may change values only within validated ranges; all changes must be audit-logged. Story text may reference these defaults but must not redefine them. IFPA-derived values reflect the IFPA Memberships document (authoritative source). For membership pricing, the keys below are `system_config.config_key` literals.

### Membership Pricing / Dues (IFPA-derived)

- `tier1_price_cents = 1000` (Tier 1 IFPA Member dues; integer cents; valid `> 0`)
- `tier2_price_cents = 5000` (Tier 2 IFPA Organizer Member dues; integer cents; valid `> 0`)

### Donations and Payments

- `payments_paused = 0` (read-only guard: when set, the platform refuses new membership purchases, donations and paid event registrations before any provider call is made. The application has no write path to this flag and none is planned. Stopping payments during an incident is a System Administrator action rather than an application-administrator control: the fast stop is the operator pause script, which sets this flag in seconds and deliberately lets money already in flight settle, and disarming payments is the heavier stop for when the provider integration itself is the problem. See the System Administrator stories. DB literal `0/1`)
- `donation_rate_limit_per_hour = 20` (maximum donation checkout attempts per member per hour)
- `event_registration_rate_limit_per_hour = 20` (maximum paid event registration checkout attempts per member per hour)
- `reconciliation_window_days = 7` (lookback window the nightly reconciliation pass compares)
- `reconciliation_grace_minutes = 30` (age a record must reach before the reconciliation pass judges it; minimum 1)

### Active Player Windows / Lifecycle (IFPA-derived)

- `active_player_duration_days = 730 days` (Active Player grant duration; IFPA-rule-derived; changes only when IFPA adopts a later rule)
- `active_player_expiry_reminder_days_1 = 30 days` (valid `>= 1`)
- `active_player_expiry_reminder_days_2 = 7 days` (valid `>= 1` and `< active_player_expiry_reminder_days_1`)
- `vouch_rate_limit_max_per_hour = 5` (max vouch submissions per voucher per window)
- `vouch_rate_limit_window_minutes = 60` (sliding window in minutes over which a voucher's recorded vouches are counted)

### Email / Notifications / Outbox

- `outbox_max_retry_attempts = 12` (three to six hours of trying with the backoff below, so a mail provider outage of a few hours loses no mail)
- `outbox_poll_interval_seconds = 30 seconds`
- `outbox_sending_lease_seconds = 600 seconds` (lease before a stranded sending outbox row is reaped back to pending for retry)
- `outbox_retry_base_seconds = 60 seconds` (base interval for the exponential backoff applied after a definitive send failure)
- `outbox_throttle_retry_seconds = 120 seconds` (delay applied when the mail provider throttles, which does not consume a retry attempt)
- `outbox_batch_limit = 10` (messages the outbox worker sends in one polling pass, both streams together)
- `outbox_bulk_batch_limit = 5` (most of one polling pass bulk mail may take. Transactional mail fills each pass first, so a bulk run can never delay a password reset behind it; this caps how fast the bulk run itself goes)
- `bounce_rate_alarm_threshold_per_10k = 500` (bulk sending stops at or above this bounce rate, in ten-thousandths of messages sent, so 500 is five per cent; the mail provider advises staying below two per cent and reviews an account well above that. Transactional mail is unaffected)
- `complaint_rate_alarm_threshold_per_10k = 25` (bulk sending stops at or above this complaint rate, in ten-thousandths of messages sent, so 25 is a quarter of one per cent. The provider advises staying below a tenth of one per cent and reviews an account well above that; this is late enough that a small list's first complaint does not stop a run)
- `bulk_halt_min_sent_in_window = 500` (messages that must have been sent inside the health window before those two rates are judged at all, so one bounce or complaint against a small number of sends cannot stop a run)
- `bulk_send_paused = 0` (read-only on this screen, like the outbox and payments switches. Stops the bulk stream only: a send can be called off while verification, password reset and receipt mail keeps going out, so an operator never has to reach for the whole-outbox pause to stop a newsletter. Unlike the automatic feedback halt, it does not clear itself. Set by operator script, never from the browser. DB literal `0/1`)
- `email_outbox_paused = 0` (read-only on this screen, like the payments switch: the outbox worker halts on it and loses no queued rows, so a pause is recoverable in a way that disarming the sender is not. It is set by operator script, the sibling of the payments pause, never from the browser. DB literal `0/1`)
- `event_registration_reminder_days = 7 days`
- `event_results_reminder_days = 5 days` (before an event's 20-day results deadline; 1 to 19)

### Auth / Security Tokens

- `email_verify_expiry_hours = 24 hours`
- `password_reset_expiry_hours = 1 hour`
- `token_cleanup_threshold_days = 7 days`
- `login_rate_limit_max_attempts = 10` (maximum login attempts per email address and IP address within the window; once reached, further attempts from that pair are refused for the cooldown, and no account is locked)
- `login_rate_limit_window_minutes = 15` (fixed window in minutes for counting login attempts)
- `login_cooldown_minutes = 30` (how long attempts from that email address and IP address are refused once the limit is reached, unless the account's password is reset sooner)
- `register_rate_limit_max_attempts = 10` (maximum registration attempts per source IP within the window)
- `register_rate_limit_window_minutes = 15` (fixed window in minutes for counting registration attempts)
- `login_account_rate_limit_max_attempts = 30` (maximum login attempts against a single account across all IPs within the window, before further attempts are rate-limited; caps distributed credential-stuffing of one account)
- `login_account_rate_limit_window_minutes = 60` (fixed window in minutes for counting login attempts against a single account across all IPs)
- `password_reset_rate_limit_max_attempts = 5` (maximum password reset requests per email address within the window before requests are silently rate-limited)
- `password_reset_rate_limit_window_minutes = 60` (fixed window in minutes for counting password reset requests per email)
- `jwt_expiry_hours = 24` (lifetime of the main site session JWT; governs archive access expiry since no separate archive session is issued)
- `photo_upload_rate_limit_per_hour = 30` (maximum photos a member may upload per hour, counting each photo; administrators are not limited)
- `photo_upload_max_files_per_submit = 4` (maximum photos in one Share Media submit, for every uploader, administrators and the curator included; code maximum 20)
- `photo_upload_max_file_mb = 25` (maximum size of one photo in megabytes; code maximum 25)
- `photo_upload_max_submit_mb = 50` (maximum total size of the photos in one submit in megabytes, for every uploader, administrators and the curator included; code maximum 250)
- `avatar_upload_rate_limit_per_hour = 10` (maximum avatar uploads per member per hour)
- `video_submission_rate_limit_per_hour = 20` (maximum video link submissions per member per hour)
- `media_flag_rate_limit_per_hour = 10` (maximum media flags per member per hour to prevent abuse)
- `club_report_rate_limit_per_hour = 10` (maximum reports that a club is no longer active per member per hour to prevent abuse)
- `curator_write_rate_limit_per_hour = 60` (maximum curated-media writes per curator per hour)
- `group_email_rate_limit_per_hour = 30` (v2, ships with native groups; maximum messages one member may post to one group per hour; an abuse ceiling, set well above what a live debate needs)
- `announce_send_rate_limit_per_day = 1` (maximum community announcements of one organizer member sent per day, counted when one is published: on an administrator's approval, or on submit for a post only on the blog)
- `media_edit_rate_limit_per_hour = 60` (maximum edits to a member's own media per hour)
- `gallery_write_rate_limit_per_hour = 30` (maximum gallery creates, renames and deletes per member per hour)
- `profile_edit_rate_limit_per_hour = 20` (maximum profile edits per member per hour)
- `purchase_tier_rate_limit_per_hour = 20` (maximum tier-purchase attempts per member per hour)
- `password_change_rate_limit_max_attempts = 10` (maximum authenticated password-change attempts per member per window)
- `password_change_rate_limit_window_minutes = 15` (fixed window in minutes for counting password-change attempts per member)
- `verify_resend_rate_limit_max_attempts = 3` (maximum verify-email resend requests per email address per window)
- `verify_resend_rate_limit_window_minutes = 60` (fixed window in minutes for counting verify-email resend requests per email)
- `hp_claim_rate_limit_max_per_member = 5` (maximum claim confirmations (direct record claim, wizard card claim) per member within the window)
- `hp_claim_rate_limit_max_per_ip = 30` (maximum claim confirmations per IP address within the window)
- `hp_claim_view_rate_limit_max_per_member = 60` (maximum openings of a record's claim page per member within the window, counted apart from claim confirmations)
- `hp_claim_view_rate_limit_max_per_ip = 60` (maximum openings of a record's claim page per IP address within the window, counted apart from claim confirmations)
- `hp_claim_rate_limit_window_minutes = 60` (fixed window in minutes for counting claim confirmations)
- `declared_anchor_rate_limit_max_per_member = 10` (maximum declared former surnames and old emails a member may add per window)
- `declared_anchor_rate_limit_window_minutes = 60` (fixed window in minutes for counting declared-anchor additions)
- `onboarding_birth_date_change_max = 3` (maximum date-of-birth changes a member may make before onboarding completes, so the date cannot be used to probe old accounts)
- `link_help_request_rate_limit_max_per_member = 3` (maximum identity link-help requests a member may raise per window)
- `link_help_request_rate_limit_window_minutes = 1440` (fixed window in minutes for counting link-help requests)
- `bootstrap_claim_rate_limit_max_per_member = 5` (maximum first-administrator bootstrap claim attempts per member per window)
- `bootstrap_claim_rate_limit_max_per_ip = 5` (maximum bootstrap claim attempts per IP per window)
- `bootstrap_claim_rate_limit_window_minutes = 60` (fixed window in minutes for counting bootstrap claim attempts)
- `member_search_rate_limit_max_per_member = 30` (maximum member searches per member per window)
- `member_search_rate_limit_max_per_ip = 60` (maximum member searches per IP per window)
- `member_search_rate_limit_window_minutes = 1` (fixed window in minutes for counting member searches)

### Media Display

- `media_page_size = 24` (items per page on every paged media surface: Browse Media, named galleries, the member-galleries list and the curated-galleries list; valid 12 to 96)

### Retention / Cleanup

- `member_cleanup_grace_days = 90 days` (aligns with `M_Delete_Account` and `SYS_Cleanup_Soft_Deleted_Records`)
- `unfinished_account_cleanup_days = 90 days` (idle period after which SYS_Delete_Unfinished_Accounts deletes a prospective member's unfinished account)
- `deceased_cleanup_grace_days = 30 days` (grace period before contact data is cleared from a deceased member record, per `A_Mark_Member_Deceased`; allows correction of erroneous deceased flags)
- `payment_retention_days = 2555 days` (ANONYMIZE; minimum 7 years, do not reduce below minimum). Past this window a payment row keeps its financial record and has its identifying fields cleared.
- `audit_retention_days = 2555 days` (DELETE; minimum 2555 days, the seven years the record must be kept). The daily `SYS_Purge_Audit_Entries` job deletes audit rows older than this; the database refuses any delete inside the window.
- `ballot_retention_days = 2555 days` (HOLD, not a deletion schedule; governance/audit defensibility baseline). States how long ballots must be kept; nothing deletes them, because destroying IFPA vote records is a governance decision rather than a maintenance one.
- `outbox_retention_days = 90 days` (age at which a per-recipient outbound copy is deleted, per `SYS_Cleanup_Soft_Deleted_Records`: measured from `sent_at` for a delivered copy, from the last attempt for a dead-lettered one, and from an administrator's review for one parked for manual review, which is never deleted while unreviewed; the per-send broadcast archive is retained indefinitely and is not governed by this value)
- `reconciliation_expiry_days = 90 days`
- `reconciliation_summary_interval_days = 30` (cadence in days for the automated reconciliation digest, sent to the IFPA treasurer contact address rather than to admin-alerts, because the person answerable for the money needs it whether or not they hold a platform account at all and should not have to take the rest of the admin alert traffic to get it; valid `>= 1`)
- `admin_queue_digest_interval_days = 1` (cadence in days for the admin work-queue digest of open routine items sent to each admin)
- `admin_queue_stale_escalation_days = 3` (days an unclaimed routine work-queue item may stay open before it is listed, once, in the daily escalation email to all admins)
- `work_queue_topic_route_<topic>` (one switch per work-queue topic: finance, membership, platform, sanctioning, freestyle, moderation; `1` sends that topic's items in a daily digest to its queue address instead of the administrators' own digests, and unset or `0` leaves them in the administrators' digests, per `A_Manage_Work_Queue`)
- `admin_inactivity_alert_days = 180 days` (days without a sign-in before an administrator is surfaced for recruitment follow-up, per `SYS_Detect_Admin_Loss`; valid `>= 1`)
- `work_queue_resolve_rate_limit_per_hour = 120` (maximum work-queue resolutions per admin per hour)
- `system_health_window_hours = 24` (the recent window, in hours, that the system-health view aggregates outbound-email and scheduled-job counts over, per `A_View_System_Health`; valid `1`–`8760`)

## 7.8 Monitoring and Audit

### A_View_Dashboard

Access: Only admin users can view the admin dashboard.

Story: As an admin, I can view a consolidated dashboard Work Queue, an ordered list of items generated by the system so that I can quickly see what needs my attention.

Success Criteria:

- Dashboard shows a summarized Work Queue panel with details such as: pending event approvals, flagged media, election tasks (if any), payment reconciliation discrepancies, recurring donation failures, club without a leader, event without an organizer, email outbox failures/dead-letter items, any active unacknowledged alarms (acknowledged alarms are visible in A_Acknowledge_Alarm view but not counted in the dashboard summary), vote management.
- This dashboard does NOT show information that requires AWS console access (which is instead intended for the System Administrator role).
- Each count links to the corresponding detailed queue or screen (for example, event approval queue, moderation queue, payment reconciliation view).
- Work is shown as one card per kind: a Team Alert card only while one is open, then Someone Is Waiting and Housekeeping, each saying in one line what the kind is and why it matters, with its open count, its oldest age, how many items are unclaimed past the stale threshold, its count per topic, and one button to the queue for that kind.
- The Team Alert card and a system-health block needing attention (for example failed backups, alarmed cost thresholds, email outbox dead-letter growth) are the only coloured elements; every other state is said in words.
- Admin sees only data they are permitted to act on; no member personal data beyond what existing admin stories allow.
- The dashboard shows each work-queue topic the signed-in administrator owns, with its open count and how many of its items have gone unclaimed past the stale threshold, linking to the queue narrowed to that topic (`A_Manage_Work_Queue`).
- Dashboard view is read-only; all state changes happen in the underlying queues and flows already defined in other admin stories.

### A_Manage_Work_Queue

Access: Only admins can read the admin work queue or act on anything in it.

Story: As an administrator, I can see every open task the platform has raised, act on each one from its own page, say when I am handling something, and set aside what I cannot advance yet, so that the queue is a shared and current picture of what needs a person rather than a list nobody can tell the state of.

Success Criteria:

- Every task type is declared in one place: its display label, its kind (Team Alert, Someone Is Waiting or Housekeeping), one sentence each on what it is, why it matters and what to do, the entity types a row of that type may point at, how its evidence renders, and the ordered actions an administrator may take on it. A task type with no declaration cannot be enqueued, so an item can never reach the queue with no way to close it.
- Each action declares its own wording, whether it takes a note and whether that note is required, its own decision vocabulary where it has one, any further fields it needs, the audit event it writes where the queue writes one, and whether the member is told. A decision is validated only against the vocabulary of the action being taken, so one family's decisions can never be recorded against another's.
- Every item page reads the same way: what the task is, why it matters and what to do, who or what it concerns, the evidence, who is holding it, then the actions. An administrator who learns one item page can work every type.
- An administrator can claim an open item to say they are handling it, which drops it from every other administrator's digest. A claim is a coordination signal and not a lock: it expires on the same measure the queue uses for an item going stale, after which the item returns to every digest and can be claimed again, and the item still names who held it last so the next administrator can ask rather than repeat the work.
- Each administrator is emailed a periodic digest of the open routine items on a configured cadence. An item left open, unclaimed and unresolved past the stale threshold escalates once, listed in at most one email a day to the administrators' alert list. A Team Alert is in neither, because it emailed every administrator when it was raised.
- An administrator can park an item they cannot advance yet, with an optional reason. A parked item leaves the working queue, every digest and the escalation sweep, and is listed separately with who parked it and any reason given. Parking carries no deadline and no expiry: the item returns when the member answers a question on it, or when any administrator takes it back. Its status stays open throughout, so the duplicate probe that stops a second item being raised for the same matter, and both close paths, still see it.
- Parking is offered only on the task types whose declaration allows it. Except for a link-help request (`A_Review_Member_Link_Help_Requests`), a matter where the member is waiting for an answer is answered, not set aside.
- Every task type declares its topic, or none for a matter every administrator shares, such as losing an administrator or an event with no organizer. Each topic has one accountable owner, an administrator whom any other administrator may change, with a mandatory audit row. Every item names its topic and owner, or says it is shared. Ownership is orientation, never a lock: every administrator can claim, park and resolve every item.
- The queue lists one kind at a time, Team Alert first, then Someone Is Waiting, then Housekeeping, one compact line per item naming its task, its topic, how long it has waited and, where the member has been asked a question, whether it is still unanswered, oldest first and paged. Plain links narrow it to the signed-in administrator's own topics, to one topic, to the shared items or to unclaimed items, and lead back to everything. Parked items are listed on a page of their own.
- Each topic has a fixed queue address, whose recipients are managed outside the platform and all hold the admin role, because the digest links into the queue. Each topic also has a switch that is off by default. While a topic is on, its address receives a daily digest of that topic's open, unparked items that no one holds a live claim on, and all of that topic's items leave the administrators' own digests. Team Alerts and the stale escalation still reach every administrator. A bounce or complaint from a topic address switches that topic off and alerts every administrator. A topic address receives only the daily digest; a task type that needs same-day action is declared a Team Alert instead, which emails every administrator when it is raised.
- Non-admin authenticated users receive 403 from the queue and from every action on it; unauthenticated traffic is redirected to login.

### A_Resolve_Contact_IFPA_Admin_Request

Access: Administrators can review, respond to, and resolve `member_contact_request` and `content_report` items in the admin work queue.

Story: As an administrator, I can review a member's contact request from the admin work queue, take the requested action (or document why no action is taken), and resolve the queue item so that the member's account issue is handled and the resolution is auditable.

Success Criteria:

- The admin work-queue dashboard at `/admin/work-queue` lists open `member_contact_request` and `content_report` items under Someone Is Waiting.
- Each item's page displays the task-type label, the member's display name with a link to their profile, the opened date, the `reason_text` (category label + first 200 chars of the message), and the full message from `detail_text`.
- Each item's page carries a resolve form with a decision-label dropdown (Corrected, Denied, Duplicate, Out of scope) and a required free-text resolution note (up to 500 characters).
- On resolve, `work_queue_items` is updated with `status='resolved'`, `resolved_at`, `resolved_by_member_id=<admin>`, `decision_label`, and `reason_text=<resolution note>`.
- On resolve, one `audit_entries` row is written with `actor_type='admin'`, `action_type='support.contact_request_resolved'`, `reason_text=<decision_label>`, and `metadata_json` carrying the decision label and original queue item id; the resolution note stays on the work-queue row.
- On resolve, an email reply is dispatched to the member's `login_email` via the `SesAdapter` containing the decision label, the resolution note, and instructions to submit a new request if further assistance is needed. The templated reply does not echo the member's original message back.
- If the resolution requires changing a member field (display_name, slug, tier, identity link), the admin performs that change through the relevant admin tool. The contact-request resolution itself never mutates member rows; it only transitions queue state, writes audit, and sends email.
- An administrator cannot resolve a contact request they submitted themselves; the platform refuses and says another administrator must review it.
- Resolving an item with an invalid decision label or empty resolution note returns 422 with a field-level error. Resolving an unknown or already-resolved queue id returns 404.
- Non-admin authenticated users receive 403 from `/admin/work-queue` and the resolve action; unauthenticated traffic is redirected to login.

### A_Resolve_Website_Problem_Report

Access: Administrators can review, file and dismiss `website_problem_report` items in the admin work queue.

Story: As an administrator, I can review a member's website problem report, turn it into a bug report when it warrants one, or dismiss it, so that real faults reach the bug tracker and the rest are closed.

Success Criteria:

- A website problem report is a Someone Is Waiting item in the platform topic (`A_Manage_Work_Queue`). A member's report is not a bug report: the administrator decides whether one is warranted.
- The item page shows every field the member entered, the reporting member with a link to their profile, the submission date and the browser description.
- The item page shows the report as bug report text ready to copy: the summary and error message, the affected page, the steps and the browser description, with the reporting member's name, email address, profile address and member ID replaced. The administrator removes any other personal detail and files the bug report by hand. An administrator who cannot file one leaves the item open and unclaimed for one who can. The platform sends nothing to GitHub, and this page carries no link to it.
- Mark bug report filed resolves the item with a required note naming the bug report. The administrator records it only after filing; an item whose bug report was never filed stays open. It writes one `audit_entries` row with `action_type='support.problem_report_filed'`.
- Dismiss closes the item as `dismissed` with an optional note, and writes one `audit_entries` row with `action_type='support.problem_report_dismissed'`.
- Neither action emails the member; apart from the confirmation sent on submission, the member is mailed about the report only when an administrator asks them a question (`A_Message_Member`). Neither action mutates member rows.

### A_View_System_Health

Access: Only admins can view overall system health in the application UI. Important note: AWS/System Administrator features related to AWS health/cost/performance (including AWS console/CloudWatch access and infrastructure operations) require special access and are out of scope for this document. We describe only Application Admin role features here, not AWS System Administrator features.

Story: As an admin, I receive alerts on flagged media, webhook failures, backups, and budget alarms so that I can act quickly.

Success Criteria:

- The health view is built only from data the platform records itself. Infrastructure health — processor, memory, storage, backup runs, origin availability, and spend against budget — is monitored outside the application and reaches an admin as an alarm under A_Acknowledge_Alarm, not as a card here. The application queries no infrastructure metric or billing service.
- No direct links to AWS consoles (including CloudWatch), CLI tooling, or infrastructure controls are exposed in the Application Administrator UI.
- Health view shows at least: Email delivery status, as bounce and complaint rates over a configurable recent window, counted by recipient rather than by notification and expressed against what was sent in that same window, with a dash rather than a rate when nothing was sent. Email outbox status: what was sent is counted over the window, because that is a volume figure, while everything waiting or in trouble (pending, sending, failed, dead-lettered, and held for manual review) is counted over all time, because a message stuck since before the window opened is exactly what this view exists to surface; plus whether “pause sending” is enabled. Every scheduled job with its last outcome, the age of its last success, and its runs and failures in the window, where a run the platform reaped after a crash counts as a failure. The number of alarms no admin has acknowledged.
- Behind the aggregate outbox figures, admins can open a per-message outbound-email log: one row per message showing recipient, template, and delivery status (pending, sending, sent, failed, dead-lettered, or held for manual review). Where the mail provider has reported a bounce or a complaint against that message, the row says so and when, because the first question after a bad send is which send it was, and delivery status alone answers only what happened at the moment of sending. An admin can open a message and read it as the recipient received it, because that is what helps resolve a member's problem. A reason for opening it is optional, and each opening is audit-logged with the admin, the message, the time and any reason given. A message that holds a live credential link (account verification, password reset, bounced-address recovery), or whose text was not kept, is shown as its template filled with example data, marked as an example. The log is read-only about content: nothing on it edits, resends or deletes a message. It carries exactly one act, on a message in a terminal failure state (dead-lettered, or held for manual review), which no other part of the platform can move: an admin records that they looked at it and judged it settled, with an optional note, and that review is audited. It asserts nothing about delivery, so the message keeps its status and the all-time figures above keep counting it; what it ends is the message's claim on the dashboard's urgent block, which otherwise has no resolution short of the row ageing out of retention. A message the sender may still deliver is not reviewable.

### A_View_Audit_Logs

Access: Only admins can view detailed audit logs.

Story: As an admin, I can view and filter audit logs and periodic summaries so that I maintain oversight of key actions and investigate issues.

Success Criteria:

- Audit log view lists entries with at least: timestamp, actor (admin, system, or member), action type, affected entity (such as member, event, media, payment, election), and a short description or reason where available.
- Entries are sorted by timestamp, newest first. With no dates chosen, a browse shows the last 90 days ending today; a member's, an actor's or an entity's history shows its whole span.
- Admin can filter logs by: date range (from/to); topic/category (for example: membership changes, pricing changes, elections, content moderation, payments, system alarms, configuration changes); actor type (admin vs system vs member); a specific member (matching rows where that member is the actor or the affected entity, or is named in the row's metadata); a specific actor; a specific affected entity (matching rows on that entity or naming it in their metadata); and action type. A self-action filter surfaces rows where the acting admin is the affected member.
- Filtering uses the structured filters above; the app does not provide free-text search over reason or metadata content, which is done with an external tool when needed.
- Audit coverage includes at least: membership tier changes, pricing updates, event sanction approvals, media takedown decisions, freestyle content edits (trick rows, aliases, sources, and modifier links), election operations (create, publish, decrypt), admin role changes, alarm acknowledgments, club cleanup decisions, and reconciliation issues raised and resolved. A scheduled job's runs are recorded on its job-run record.
- Monthly summary view shows counts per category (for example: number of tier changes, number of event approvals, number of takedowns) to support lightweight reporting.
- Logs retain limited identifiers necessary for traceability (IDs, not email addresses), consistent with privacy rules in Global Behaviors and the Design Decisions document.
- All audit log data is read-only; no UI allows editing or deleting existing entries.
- The filtered view exports to CSV (RFC 4180) or JSON for incident-response handoff. The export takes a required From and To window of at most 90 days and returns every row in it, preserving the ids-not-email-addresses guarantee.

### A_Acknowledge_Alarm

Access: Only admins can acknowledge platform alarms and document responses.

Story: As an admin, I can acknowledge AWS alarms so that I record incident handling.

Success Criteria:

- Alarm dashboard with acknowledge action.
- Acknowledgment recorded in audit log.
- Alarms include at least: Abnormally high email bounce or complaint rates. Backup failures or missed runs. Monthly cost passing its ceiling. Processor, memory, or storage pressure on the host. Loss of origin availability.
- When an alarm is acknowledged, the system records: Who acknowledged it. When it was acknowledged. An optional note describing actions taken.
- Platform alarms reach the application over a polled queue rather than a pushed endpoint: each alarm state change is published to a notification topic and read from a queue the background worker polls, and the platform exposes no endpoint for them. The read is authorized by the host's runtime role, so the feed carries no shared secret. The worker rejects any message whose publishing topic is not one configured for the feed (the main alarm topic, and the second-region topic that carries the backup copy of AWS Health notices and the alarms raised in that region), which establishes that a message belongs to this feed rather than to another subscription onto the same queue, and a feed with no main topic configured refuses every delivery. Each notification, including a subscription confirmation, is processed exactly once by claiming its message identifier. A message the platform fails to record is left on the queue and delivered again, and the queue's dead-letter policy holds one the platform can never handle rather than letting it block the rest.
- A state change into alarm is recorded as an active alarm naming the alarm and the reason given; a state change into insufficient-data is recorded the same way at warning severity; a state change back to normal clears the most recent recorded alarm of that name. State changes are applied in the order the monitoring service recorded them, never the order they arrive: a change older than one already applied for that alarm is recorded and changes nothing. A redelivered notification leaves the record as it stands.
- An acknowledged alarm stays on record as acknowledged, clears when the platform reports that alarm back to normal, and a later recurrence of the same alarm is raised afresh for the admins to see.
- A notice that has no return to normal (an AWS Health event, a security finding, a backup deleted by hand, or any other notification on a feed topic that is not an alarm state change) is recorded as an active alarm naming its source and what it reports. Further notices about the same event or finding update that record while it is unacknowledged. Acknowledging it is what ends it: it stays on record as acknowledged, and a later notice about it is raised afresh.
- While any alarm is unacknowledged, every admin page carries a banner saying how many need attention, linking to the alarm dashboard, so an alarm is seen wherever an admin is working.
- When the background worker has stopped running its scheduled jobs, alarms can no longer reach the application, so the same banner says so and that alarm emails still arrive; it is judged from the job records the web process reads, never from the feed itself.

## 7.9 Group Management

<< V2 SCOPE >> Ships with native groups in v2; not part of the v1 launch.

### A_Create_Group

Access: Only Admins can create groups, regardless of type. Members may request group creation via `M_Contact_IFPA_Admin` using the "Group creation request" category. The admin reviews the request through `A_Resolve_Contact_IFPA_Admin_Request` and then configures the group through this story if approved.

Story: As an Admin, I can create a group with all configurable properties and assign its initial owner so that I provision IFPA governance, working, and social groups.

Success Criteria:

- Form includes: name (required, max 80 chars, not required to be globally unique); slug (required, unique, the group's URL identity); description (long-form text); type (enum: `group`, `committee`, `board`, `panel`, `fellows`); official (bool, default false); policy (enum: `public`, `private`, default `private`); restrict_membership (bool, default true); email_enabled (bool, default false); state (enum: `active`, `inactive`, `archived`, default `active`); parent_group_id (optional, must reference an existing non-archived group; subcommittee nesting depth is unlimited); initial owner member ID (required, must be a Tier 1+ member).
- At most one group may carry `type='board'`. Creating a second is rejected with a specific message naming the existing one. Creating a board group confers nothing on anybody by itself: the roster follows standing an administrator has set, per `A_Grant_HoF_BAP_Board_Status`.
- If `email_enabled=true`, the system creates the associated group-backed `MailingList` naming the new group, sends it from a no-reply identity, and applies admin-set initial values for `subject_prefix` and `restricted_sending`, which the group's owner maintains thereafter. The list's recipients are the group's members, so it needs no seeding.
- This story provisions new platform groups only. Committee and sanctioning correspondence uses apex `@footbag.org` addresses, and no group reproduces a legacy list address: a platform group has no address of its own, because the platform receives no inbound email. Group mail is composed on the group page and distributed via SES.
- The initial owner receives an email notification with the group name, type, and owner responsibilities.
- Admin sees a clear success message and a link to the newly created group's page.
- Validation errors (e.g., invalid parent_group_id, initial owner not Tier 1+) are surfaced with specific messages and the form preserves user input.
- Creation is audit-logged with admin ID, group ID, all property values, initial owner ID, timestamp.

### A_Edit_Group_Properties

Access: Only Admins can edit admin-controlled group properties.

Story: As an Admin, I can edit admin-controlled group properties so that I can adjust governance settings, rename groups, toggle the official flag, change visibility, enable or disable email, change membership restriction, and reparent subcommittees.

Success Criteria:

- Admin can edit: name, slug, type, official, policy (public/private), restrict_membership, email_enabled, state, parent_group_id. Changing `type` to `board` is rejected while another board group exists.
- Admin cannot edit owner-editable fields (description, member-facing notes) via this story; those are managed in `GO_Edit_Group`. An Admin who is also a group owner can edit both surfaces via their respective routes.
- Enabling email on a previously disabled group creates the associated group-backed `MailingList`, whose recipients are the group's current members and whose from-identity is no-reply.
- Disabling email on a previously enabled group archives the associated `MailingList`.
- Setting `state='inactive'` hides the group from `M_Browse_Groups_Directory` but preserves member access, its discussion, and its mail. Setting `state='active'` restores directory visibility. `archived` is not set here; archiving is `A_Archive_Group`, which carries the roster and list consequences.
- Changing `restrict_membership` from false to true does not remove existing members but blocks future self-joins via `M_Join_Group`.
- Changing `parent_group_id` does not move members, ballots, or email; the change is navigational only.
- Renaming the group preserves the existing member set, ballots, mailing list, and audit history.
- All edits are audit-logged with admin ID, group ID, fields changed, old values, new values, timestamp.

### A_Manage_Group_Roster

Access: Only Admins. This story owns every roster row on a `type='board'` group, and the governance fields on any group's rows. Ordinary membership of every other group is managed by that group's owners via `GO_Manage_Members`.

Story: As an Admin, I maintain the board's roster as the platform's record of who sits on it, in what office, by what authority, for what term, and with what vote, so that the site's badges, its ballots, and its published board list all follow one record.

Success Criteria:

- Admin can add a member to the roster, setting `role`, `office`, `is_voting`, `seat_basis` (`elected` or `appointed`), `seat_reference` (free text naming the election or the bylaw provision), `term_start`, and `display_order`. `term_end` is left empty while the member serves.
- A roster row on a `type='board'` group exists because an administrator set that member's board standing through `A_Grant_HoF_BAP_Board_Status`, which adds the row in the same transaction as the flag and the tier. The roster is not a second way to confer standing: an administrator managing this roster sets and clears the governance fields on a row, and adds or removes a director by setting or clearing their standing.
- Standing and voting are independent. A director with `is_voting=0` holds the flag, Tier 3, and the badge, and casts no ballot. The form states this where the marker is set, because a seat filled by appointment or awaiting its seating vote is the ordinary case rather than an error.
- Admin can end a membership: `is_current=0`, `term_end` stamped, the row and all its governance fields retained. On a board group, ending a director's membership is clearing their standing through `A_Grant_HoF_BAP_Board_Status`, which clears the flag and reverts the member to the underlying tier in the same transaction.
- Admin can correct any governance field on a current or ended row. A correction records old and new values.
- Ending the last membership carrying `is_voting=1` is allowed and raises no block: whether the board can act is a bylaws question the platform does not adjudicate. It is surfaced as a notice on the admin work queue so it is visible rather than silent.
- Validation: `term_end` may not precede `term_start`; `seat_reference` is required when `seat_basis` is set; a member may hold at most one current row per group.
- The roster reads the same everywhere it appears: the group page, the ballot eligibility in `A_Create_Vote`, and the group's mailing list all resolve from these rows rather than from a copy.
- Every action is audit-logged with admin ID, group ID, target member ID, fields changed, old and new values, and mandatory reason text on any removal.

### A_Reassign_Group_Owner

Access: Only Admins can reassign group ownership and remediate "Group Needs Owner" admin work-queue items. Ownership is a group-management role and is separate from board standing: granting it confers no tier and no badge, and on a board group the roster itself is managed in `A_Manage_Group_Roster`.

Story: As an Admin, I have full control over group owner rosters so that groups remain operable when leadership breaks down.

Success Criteria:

- Admin can assign a group owner from the Tier 1+ member base (audit-logged).
- Admin can demote a group owner or co-owner back to ordinary group member, or remove their affiliation entirely (audit-logged with mandatory reason text). On a board group, removing an affiliation carries the standing consequences specified in `A_Manage_Group_Roster`.
- Admin can change a member's role between owner and co-owner within a group, subject to the sole-owner-promotion-first invariant.
- Groups with zero owners are flagged "Group Needs Owner" and appear in an admin work queue.
- Admin can resolve a "Group Needs Owner" item by assigning a new owner via this story, or by archiving the group via `A_Archive_Group` if defunct.
- All admin owner-management actions are audit-logged with actor identity, timestamp, before and after values, and reason text.

### A_Archive_Group

Access: Only Admins can archive a group.

Story: As an Admin, I can archive a defunct group so that I can remove it from active operation while preserving historical record.

Success Criteria:

- Archiving sets the group's `state` to `archived`. Group records are never permanently deleted and do not use the soft-delete (`deleted_at`) pattern.
- Archived groups are excluded from `M_Browse_Groups_Directory` and from all email send flows. Their former members and Admins retain read access to the group page, its roster, and its discussion, which render read-only; the group stays listed in each former member's `M_View_My_Groups`. Nothing in an archived group is deleted or aged out.
- Each remaining `group_member_affiliations` row for the archived group has `is_current` set to 0 and `term_end` stamped with the archive date. Rows and their governance fields are preserved so historical affiliation is recoverable. Archiving a board group clears the board standing of every member still holding it, in the same transaction, which clears the flag and reverts each of them to their underlying tier per `A_Grant_HoF_BAP_Board_Status`.
- The associated `MailingList` (if any) is archived in the same transaction per the existing archive semantics.
- Subcommittees of the archived group (rows with `parent_group_id` pointing to the archived group) are not auto-archived; the Admin must archive them separately if appropriate. The `parent_group_id` reference remains valid for historical navigation, even though the parent is archived.
- Group-scoped active votes (per `A_Create_Vote` with `voting_members_of_group(group_id)` eligibility) are not canceled automatically; the system creates an admin notification recommending review via `A_Cancel_Vote`.
- Archive action is audit-logged with admin ID, group ID, reason, timestamp.

# 8. Background System Jobs

Background jobs are the system actor: automated processes that run on a clock, continuously, in response to a system event, or on the host and its storage. They are not user stories, but they exist so that the success criteria of the user stories above are met. Every background job's story, in one form, and the catalogue of every job that runs, are in the Background Jobs document (`docs/BACKGROUND_JOBS.md`).

# 9. System Administrator Stories

System Administrator stories are not application User Stories, but instead they are DevOps actions performed by technical staff with access to the AWS console, CLI, and related operational tooling. This summary is not an exhaustive list, but it clarifies the boundary between what an Application Administrator (user-role) can do and what must be handled by a System Administrator (developer role) responsible for infrastructure provisioning, deployment operations, and ongoing platform maintenance. All System Administrator AWS actions are logged via CloudTrail.

The System Administrator role covers the operational work required to deploy, secure, and operate the platform in production. Responsibilities include provisioning and maintaining AWS infrastructure (e.g., Lightsail, S3, CloudFront, SES, IAM, Parameter Store/KMS) using infrastructure as code; managing environments and deployments (CI/CD, configuration, rollbacks); rotating and safeguarding secrets/keys and webhook credentials; configuring domains/DNS and TLS certificates; SQLite data storage (versioning, backups, restore testing, and configuration); configuring and monitoring scheduled/background jobs; setting up logging/metrics/alerts and cost controls; applying security updates and access reviews; and leading incident response and operational troubleshooting.

Halting live payments in an incident belongs here rather than to the Application Administrator, and there are two stops rather than one.

The fast stop is the payments-pause script, which sets the platform's runtime pause switch in seconds. New membership purchases, donations and paid event registrations are refused immediately, before any eligibility check or provider call, while webhooks keep processing so money already in flight still settles and still grants what it paid for. Stopping that too would take a member's money and give them nothing. The switch is append-only in the configuration table, so every pause and resume stays on the record with the reason given. It is a System Administrator action rather than an application-administrator control: the application has no write path to that flag and none is planned.

The full stop is disarming, for when the provider integration itself is the problem: disable the Stripe webhook endpoint in the Dashboard, then run the arming script to dark, which rewrites the environment values file, applies Terraform and deploys. It swaps the live adapter out entirely, takes a few minutes, and the order matters — a dark host verifies webhook signatures against the stub secret, so an endpoint left enabled fails every delivery and the provider retries for days before disabling it itself. The same two-level arrangement applies to halting outbound mail.

<< V2 SCOPE >> PayPal has the same two stops. The pause switch already stops both providers. PayPal is disarmed on its own switch, independently of card payments: remove the PayPal webhook at PayPal, then run the arming script to take PayPal dark. The order matters for the same reason, since PayPal retries a failed delivery for days.

**END OF User Stories DOCUMENT**