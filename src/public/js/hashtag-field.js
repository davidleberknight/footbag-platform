/**
 * The fixed prefix of a club or event hashtag field, applied as the person types.
 *
 * A club field already shows #club_ and an event field #event_ and the first
 * day's year, so a whole hashtag pasted into one loses that prefix rather than
 * storing it twice, and the line under the field says so. This is the same rule
 * the server applies (stripStandardPrefix in src/services/typedTokenRules.ts),
 * and a unit test runs one table of cases against both. The server strips again
 * on submit, so a page without this script stores the same value.
 *
 * Used by club-create.js and event-create.js, which load it after fold-token.js.
 */
(function () {
  'use strict';

  var PREFIX = { event: /^#?event_(\d{4})_/i, club: /^#?club_/i };

  var NOTE = {
    event: '#event_ and the year are already filled in, so they were removed from what you typed.',
    club: '#club_ is already filled in, so it was removed from what you typed.',
    year: "That year differs from the first day's, so your hashtag uses {year}.",
  };

  // What was typed, without a pasted prefix: the rest, whether a prefix was
  // there, and for an event the year the pasted prefix carried.
  function stripPrefix(kind, typed) {
    var text = String(typed).trim();
    var m = PREFIX[kind] ? PREFIX[kind].exec(text) : null;
    return {
      rest: m ? text.slice(m[0].length) : text,
      stripped: !!m,
      pastedYear: m && m[1] ? m[1] : '',
    };
  }

  // The line saying what the strip did, or '' when nothing was stripped. A
  // pasted event year that differs from the first day's is named, since the
  // hashtag silently takes the first day's.
  function noteFor(kind, result, eventYear) {
    if (!result.stripped) return '';
    if (kind !== 'event') return NOTE.club;
    if (eventYear && result.pastedYear !== eventYear) {
      return NOTE.event + ' ' + NOTE.year.replace('{year}', eventYear);
    }
    return NOTE.event;
  }

  // Strips a pasted prefix from the field in place and returns the line to show.
  function removePastedPrefix(input, kind, eventYear) {
    var result = stripPrefix(kind, input.value);
    if (result.stripped) input.value = result.rest;
    return noteFor(kind, result, eventYear || '');
  }

  window.footbagHashtagField = {
    stripPrefix: stripPrefix, noteFor: noteFor, removePastedPrefix: removePastedPrefix,
  };
})();
