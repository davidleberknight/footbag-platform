/**
 * A field where a person types one hashtag or profile URL: the fixed prefix it
 * already shows, and the line under it naming the finished value once it is
 * entered.
 *
 * A club field already shows #club_ and its country, and an event field #event_ and the first
 * day's year, so a whole hashtag pasted into one loses that prefix rather than
 * storing it twice, and the line under the field says so. This is the same rule
 * the server applies (stripStandardPrefix in src/services/typedTokenRules.ts),
 * and a unit test runs one table of cases against both.
 *
 * Every field marked data-hashtag-result-lead also gets a result line. As the
 * person types, and when they press Enter in the field or leave it, the line
 * shows the finished
 * hashtag or address, prefix and year included, or the server's own refusal
 * when the value breaks the pattern (checkTypedSlug and tagRuleRefusal in
 * typedTokenRules.ts, one shared table of cases against both). Enter there
 * checks the value instead of sending the form, and a form holding a refused
 * value is held so the person sees why. The server checks again on submit, so a
 * page without this script stores the same value or refuses it the same way.
 *
 * Used by club-create.js and event-create.js, which load it after fold-token.js,
 * and on its own by every other single-value hashtag field.
 */
(function () {
  'use strict';

  var PREFIX = { event: /^#?event_(\d{4})_/i, club: /^#?club_/i };

  // The server's limits (TOKEN_RULES in typedTokenRules.ts).
  var RULES = {
    tagMaxLength: 100, profileUrlMinLength: 2, profileUrlMaxLength: 70,
    clubHashtagMinLength: 2, clubHashtagMaxLength: 100,
  };

  var NOTE = {
    event: '#event_ and the year are already filled in, so they were removed from what you typed.',
    club: '#club_ and the country are already filled in, so they were removed from what you typed.',
    year: "That year differs from the first day's, so your hashtag uses {year}.",
    needsYear: "Choose the first day to see the hashtag with its year.",
  };

  // What was typed, without a pasted prefix: the rest, whether a prefix was
  // there, and for an event the year the pasted prefix carried.
  // A club's country goes only with a pasted #club_: typed alone it may open the
  // city's own name.
  function stripPrefix(kind, typed, country) {
    var text = String(typed).trim();
    var m = PREFIX[kind] ? PREFIX[kind].exec(text) : null;
    var rest = m ? text.slice(m[0].length) : text;
    if (m && kind === 'club' && country && rest.toLowerCase().indexOf(country + '_') === 0) {
      rest = rest.slice(country.length + 1);
    }
    return {
      rest: rest,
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
    var result = stripPrefix(kind, input.value, kind === 'club' ? countryFor(input) : '');
    if (result.stripped) input.value = result.rest;
    return noteFor(kind, result, eventYear || '');
  }

  // A typed value judged by the server's pattern rules: for a profile URL, a
  // club or an event, the folded slug (checkTypedSlug); for any other hashtag,
  // the folded tag (tagRuleRefusal). Returns { ok: true, slug } or
  // { ok: false, message } in the server's own words. Needs the fold table.
  function check(kind, typed, country) {
    var fold = window.footbagFold;
    if (kind === 'tag') {
      var asTyped = String(typed).trim().replace(/^#+/, '');
      if (fold.hasUnconvertible(asTyped)) {
        return { ok: false, message: '#' + asTyped + ' cannot be used: a hashtag needs letters a to z or digits, and these letters have no a to z form.' };
      }
      var body = fold.slugify(asTyped);
      if (body === '') {
        return { ok: false, message: '#' + asTyped + ' cannot be used: a hashtag uses only the letters a to z, digits and underscores.' };
      }
      var tag = '#' + body;
      if (tag.length > RULES.tagMaxLength) {
        return { ok: false, message: tag.slice(0, 40) + '… is longer than ' + RULES.tagMaxLength + ' characters, the most a hashtag can be.' };
      }
      return { ok: true, slug: body };
    }
    var what = kind === 'profile' ? 'Your profile URL' : 'The hashtag';
    if (fold.hasUnconvertible(typed)) {
      return { ok: false, message: what + ' needs letters a to z or digits, and these letters have no a to z form.' };
    }
    var slug = fold.slugify(typed);
    if (kind === 'event') {
      if (slug.length === 0) {
        return { ok: false, message: 'The hashtag needs at least one letter or digit after the year.' };
      }
      if (('#event_0000_' + slug).length > RULES.tagMaxLength) {
        return { ok: false, message: 'The hashtag is too long. Including #event_ and the year, it must be 100 characters or fewer.' };
      }
    } else if (kind === 'profile') {
      if (slug.length < RULES.profileUrlMinLength) {
        return { ok: false, message: 'Profile URL must be at least ' + RULES.profileUrlMinLength + ' characters.' };
      }
      if (slug.length > RULES.profileUrlMaxLength) {
        return { ok: false, message: 'Profile URL must be ' + RULES.profileUrlMaxLength + ' characters or fewer.' };
      }
    } else {
      if (slug.length < RULES.clubHashtagMinLength) {
        return { ok: false, message: 'The hashtag needs at least 2 characters after #club_.' };
      }
      if (('#club_' + (country ? country + '_' : '') + slug).length > RULES.clubHashtagMaxLength) {
        return { ok: false, message: 'The hashtag is too long. Including #club_, it must be 100 characters or fewer.' };
      }
    }
    return { ok: true, slug: slug };
  }

  // The finished value as it is shown: the prefix and the year or country a field
  // carries, or the profile address.
  function finished(kind, slug, year, country) {
    if (kind === 'event') return '#event_' + (year || 'YYYY') + '_' + slug;
    if (kind === 'club') return '#club_' + (country ? country + '_' : '') + slug;
    if (kind === 'profile') return 'footbag.org/members/' + slug;
    return '#' + slug;
  }

  // The first day's year for an event field, read from the date field the
  // input names, or '' before one is chosen.
  function yearFor(input) {
    var id = input.getAttribute('data-hashtag-year-from');
    var date = id ? document.getElementById(id) : null;
    var m = date ? /^(\d{4})-/.exec(date.value) : null;
    return m ? m[1] : '';
  }

  // The short country name a club's hashtag opens with: the chosen option's in
  // the country list the input names, or the one a club already on file carries.
  function countryFor(input) {
    var id = input.getAttribute('data-hashtag-country-from');
    var list = id ? document.getElementById(id) : null;
    if (!list) return input.getAttribute('data-hashtag-country-token') || '';
    var option = list.options[list.selectedIndex];
    return (option && option.getAttribute('data-hashtag-token')) || '';
  }

  var watched = [];

  // Shows the finished value, or why it is refused, on the field's result line;
  // an empty field shows nothing. Returns false when the value is refused. A
  // profile URL, club or event value is written back in its folded form, the
  // form the server stores, except while the person is still typing (live),
  // when rewriting the field would swallow a space before the next word.
  function refresh(input, live) {
    var entry = null;
    for (var i = 0; i < watched.length; i++) if (watched[i].input === input) entry = watched[i];
    var fold = window.footbagFold;
    if (!entry || !fold || !fold.isLoaded()) return true;
    var kind = entry.kind;
    var typed = input.value.trim();
    var country = kind === 'club' ? countryFor(input) : '';
    if (kind === 'event' || kind === 'club') typed = stripPrefix(kind, typed, country).rest;
    if (typed === '') {
      entry.line.textContent = '';
      entry.line.className = 'form-hint';
      if (entry.staticHint) entry.staticHint.hidden = false;
      return true;
    }
    var result = check(kind, typed, country);
    if (entry.staticHint) entry.staticHint.hidden = true;
    // A refusal waits for the person to leave the field or send the form: one
    // letter into a club hashtag is too short only until the second is typed.
    if (!result.ok && live) {
      entry.line.className = 'form-hint';
      entry.line.textContent = '';
      return true;
    }
    if (!result.ok) {
      entry.line.className = 'form-field-error';
      entry.line.textContent = result.message;
      return false;
    }
    if (!live && kind !== 'tag' && input.value !== result.slug) input.value = result.slug;
    var year = kind === 'event' ? yearFor(input) : '';
    entry.line.className = 'form-hint';
    // An event's hashtag carries the first day's year, which may be next
    // year's, so it is named only once that day is chosen.
    entry.line.textContent = kind === 'event' && !year
      ? NOTE.needsYear
      : input.getAttribute('data-hashtag-result-lead') + ' ' + finished(kind, result.slug, year, country);
    return true;
  }

  // Gives one field its result line and the moments it is checked: leaving the
  // field, Enter in it, a change to the date its year comes from, and submit.
  function watch(input) {
    for (var i = 0; i < watched.length; i++) if (watched[i].input === input) return;
    var kind = input.getAttribute('data-hashtag-kind');
    if (kind !== 'event' && kind !== 'club' && kind !== 'profile') kind = 'tag';
    var line = document.createElement('p');
    line.className = 'form-hint';
    line.id = (input.id || 'hashtag') + '-result';
    line.setAttribute('data-hashtag-result', '');
    line.setAttribute('aria-live', 'polite');
    // Under the field: after its prefix group, or after the whole form where the
    // field sits in a one-line filter form, so the row it shares with its button
    // keeps its height.
    var parent = input.parentNode;
    var group = parent.classList && parent.classList.contains('hashtag-prefix-group') ? parent
      : parent.tagName === 'FORM' ? parent : input;
    group.parentNode.insertBefore(line, group.nextSibling);
    var described = input.getAttribute('aria-describedby');
    input.setAttribute('aria-describedby', described ? described + ' ' + line.id : line.id);
    var hintId = input.getAttribute('data-hashtag-static-hint');
    watched.push({
      input: input, kind: kind, line: line,
      staticHint: hintId ? document.getElementById(hintId) : null,
    });

    input.addEventListener('blur', function () { refresh(input); });
    // The finished value follows each keystroke, so it is in view the moment
    // anything is entered, not only once the field is left.
    input.addEventListener('input', function () { refresh(input, true); });
    // Enter in a field naming something permanent (a profile URL, a club's or
    // an event's hashtag) checks the value where it stands, running the page's
    // own handling of a left field first, and leaves sending the form to its
    // button. In a field that only looks a hashtag up, Enter still sends the
    // form, which the submit check below holds if the value is refused.
    if (kind !== 'tag') {
      input.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        input.dispatchEvent(new Event('blur'));
      });
    }
    var dateId = input.getAttribute('data-hashtag-year-from');
    var date = dateId ? document.getElementById(dateId) : null;
    if (date) {
      var onDate = function () { if (input.value.trim() !== '') refresh(input); };
      date.addEventListener('change', onDate);
      date.addEventListener('input', onDate);
    }
    var form = input.closest('form');
    if (form) {
      form.addEventListener('submit', function (e) {
        if (!refresh(input)) {
          e.preventDefault();
          input.focus();
        }
      });
    }
    var countryId = input.getAttribute('data-hashtag-country-from');
    var countryList = countryId ? document.getElementById(countryId) : null;
    if (countryList) {
      countryList.addEventListener('change', function () { if (input.value.trim() !== '') refresh(input); });
    }
    if (window.footbagFold) {
      window.footbagFold.ready.then(function (ok) {
        if (ok && input.value.trim() !== '') refresh(input);
      });
    }
  }

  function watchAll() {
    var inputs = document.querySelectorAll('input[data-hashtag-result-lead]');
    for (var i = 0; i < inputs.length; i++) watch(inputs[i]);
  }

  window.footbagHashtagField = {
    stripPrefix: stripPrefix, noteFor: noteFor, removePastedPrefix: removePastedPrefix,
    check: check, countryFor: countryFor, refresh: refresh, watch: watch, watchAll: watchAll,
  };

  // Deferred page scripts run before DOMContentLoaded, so waiting for it puts a
  // page's own handling of a left field first, to run before the result line
  // is drawn. Deferred scripts run while the document already reads
  // 'interactive', so only 'complete' means the event has passed.
  if (document.readyState === 'complete') {
    watchAll();
  } else {
    document.addEventListener('DOMContentLoaded', watchAll);
  }
})();
