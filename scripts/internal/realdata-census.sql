-- Census queries of scripts/realdata-staging.sh census mode.
--
-- Counts how many rows of the live database fall into each combination of
-- member state, and each shape of migrated legacy account and historical
-- record, so a tester can see which real combinations no seeded persona
-- covers. Every output line is
--
--   RDI_CENSUS <kind>:<key>=<count>
--
-- and every key is built only from fixed literals chosen by CASE and from
-- counts of flags, never from a column's own text, so nothing a member wrote
-- or any personal value can reach the output. The workstation filter refuses
-- any other line shape.
--
-- Kinds and key fields (each field is <letter><digit or letter>):
--
--   member   one row per combination over members:
--            s system, d deceased, p personal data purged, x deleted,
--            r restricted, v email verified, e email status (o ok,
--            b bounced, c complained, s suppressed), t completed onboarding
--            tasks (0-3), h HoF or BAP honoree, l legacy account linked,
--            k historical record linked.
--   legacy   one row per combination over legacy accounts:
--            e email addresses held (0-3), d date of birth held, n real name
--            held, c country held, h HoF, b BAP, k a historical record points
--            at it, q that record is flagged deceased, m claimed, t tier
--            evidence (four digits: ever paid Tier 2, lifetime Tier 1, annual
--            Tier 1 active at cutover, Board at cutover), u duplicate
--            normalized display name, i import source (l legacy site data,
--            f system fixture, t test, n none, o other).
--   history  one row per combination over historical records:
--            k legacy account linked, h HoF, b BAP, q deceased, r has
--            competition results, u duplicate name, m linked to a live
--            member.

SELECT 'RDI_CENSUS member:' || key || '=' || COUNT(*)
FROM (
  SELECT
    's' || m.is_system
    || '.d' || m.is_deceased
    || '.p' || (m.personal_data_purged_at IS NOT NULL)
    || '.x' || (m.deleted_at IS NOT NULL)
    || '.r' || (m.restricted_at IS NOT NULL)
    || '.v' || (m.email_verified_at IS NOT NULL)
    || '.e' || CASE m.email_status WHEN 'ok' THEN 'o' WHEN 'bounced' THEN 'b'
                                   WHEN 'complained' THEN 'c' WHEN 'suppressed' THEN 's'
                                   ELSE 'z' END
    || '.t' || MIN(3, (SELECT COUNT(*) FROM member_onboarding_tasks t
                       WHERE t.member_id = m.id AND t.state = 'completed'))
    || '.h' || (m.is_hof = 1 OR m.is_bap = 1)
    || '.l' || (m.legacy_member_id IS NOT NULL)
    || '.k' || (m.historical_person_id IS NOT NULL) AS key
  FROM members m
)
GROUP BY key
ORDER BY key;

SELECT 'RDI_CENSUS legacy:' || key || '=' || COUNT(*)
FROM (
  SELECT
    'e' || ((lm.legacy_email IS NOT NULL AND lm.legacy_email <> '')
            + (lm.legacy_email2 IS NOT NULL AND lm.legacy_email2 <> '')
            + (lm.legacy_email3 IS NOT NULL AND lm.legacy_email3 <> ''))
    || '.d' || (lm.birth_date IS NOT NULL AND lm.birth_date <> '')
    || '.n' || (lm.real_name IS NOT NULL AND lm.real_name <> '')
    || '.c' || (lm.country IS NOT NULL AND lm.country <> '')
    || '.h' || lm.is_hof
    || '.b' || lm.is_bap
    || '.k' || (hp.person_id IS NOT NULL)
    || '.q' || COALESCE(hp.is_deceased, 0)
    || '.m' || (lm.claimed_by_member_id IS NOT NULL)
    || '.t' || lm.legacy_ever_paid_tier2 || lm.legacy_ever_paid_tier1_lifetime
            || lm.legacy_tier1_annual_active_at_cutover || lm.legacy_was_board_at_cutover
    || '.u' || (lm.display_name_normalized IS NOT NULL AND EXISTS (
                 SELECT 1 FROM legacy_members o
                 WHERE o.display_name_normalized = lm.display_name_normalized
                   AND o.legacy_member_id <> lm.legacy_member_id))
    || '.i' || CASE lm.import_source WHEN 'legacy_site_data' THEN 'l'
                                     WHEN 'system_fixture' THEN 'f'
                                     WHEN 'test' THEN 't'
                                     ELSE CASE WHEN lm.import_source IS NULL THEN 'n' ELSE 'o' END
                                     END AS key
  FROM legacy_members lm
  LEFT JOIN historical_persons hp ON hp.legacy_member_id = lm.legacy_member_id
)
GROUP BY key
ORDER BY key;

SELECT 'RDI_CENSUS history:' || key || '=' || COUNT(*)
FROM (
  SELECT
    'k' || (hp.legacy_member_id IS NOT NULL)
    || '.h' || (hp.hof_member = 1)
    || '.b' || (hp.bap_member = 1)
    || '.q' || hp.is_deceased
    || '.r' || (COALESCE(hp.placement_count, 0) > 0)
    || '.u' || EXISTS (SELECT 1 FROM historical_persons o
                       WHERE lower(o.person_name) = lower(hp.person_name)
                         AND o.person_id <> hp.person_id)
    || '.m' || EXISTS (SELECT 1 FROM members m
                       WHERE m.historical_person_id = hp.person_id
                         AND m.deleted_at IS NULL) AS key
  FROM historical_persons hp
)
GROUP BY key
ORDER BY key;
