(function () {
  'use strict';
  // The event hashtag is #event_, the first day's year, then a part made from
  // the title. Only that last part is the creator's to edit, so the script keeps
  // the shown year in step with the first day and fills the editable part from
  // the title until the creator types their own. Without a script the field is
  // left blank and the server makes the same part from the title.
  var titleInput = document.getElementById('title');
  var dateInput = document.getElementById('start_date');
  var cityInput = document.getElementById('city');
  var countryInput = document.getElementById('country');
  var worldsInput = document.getElementById('is_worlds');
  var slugInput = document.getElementById('slug');
  var prefix = document.querySelector('[data-event-slug-prefix]');
  if (!titleInput || !dateInput || !slugInput || !prefix) return;

  var lastAutoSlug = '';
  // Whether a value the server showed back has been checked against the
  // default yet; that waits for the letter table.
  var shownBackChecked = false;
  var LOCKED_PLACEHOLDER = 'Fill in the event title, first day, city and country first';
  // The site's one folding rule (fold-token.js), so the suggestion is exactly
  // what the server would make from the title.
  var fold = window.footbagFold;

  function year() {
    var m = /^(\d{4})-/.exec(dateInput.value);
    return m ? m[1] : '';
  }

  function isWorlds() {
    return !!(worldsInput && worldsInput.checked);
  }

  // The server's suggestion rule (suggestEventSlug): the folded title, without
  // a standalone year equal to the event's own, since the hashtag already
  // carries it; an event ticked as the World Footbag Championships takes the
  // standard worlds and host country instead. A title holding letters with no a
  // to z form suggests nothing, so the creator types a hashtag.
  function suggestion() {
    if (isWorlds()) {
      var country = countryInput ? fold.slugify(countryInput.value) : '';
      return country ? 'worlds_' + country : 'worlds';
    }
    if (fold.hasUnconvertible(titleInput.value)) return '';
    var y = year();
    return fold.slugify(titleInput.value)
      .split('_')
      .filter(function (part) { return part !== '' && part !== y; })
      .join('_');
  }

  // Every required field the default is made from, or may come to be made
  // from: the title, the first day's year, and for a Worlds the host country.
  // The city is required as well, so the field waits for it too and opens on a
  // complete event rather than on part of one.
  function requiredFilled() {
    var city = cityInput ? cityInput.value.trim() !== '' : true;
    var country = countryInput ? countryInput.value !== '' : true;
    return titleInput.value.trim() !== '' && year() !== '' && city && country;
  }

  function refresh() {
    prefix.textContent = '#event_' + (year() || 'YYYY') + '_';
    // The field opens only once every required field is entered, already
    // holding the standard default (for a Worlds, worlds and the host
    // country). A locked field is read only rather than disabled, so a
    // keyboard or screen reader still reaches it and hears why; sent empty,
    // the server makes the same default itself. A field already holding a
    // value (a form shown back after an error) is never locked.
    var ready = requiredFilled() || slugInput.value !== '';
    slugInput.readOnly = !ready;
    slugInput.placeholder = ready ? '' : LOCKED_PLACEHOLDER;
    if (!ready) return;
    // Until the letter table is in, nothing is suggested and the server makes
    // the part from the title on submit instead.
    if (!fold || !fold.isLoaded()) return;
    // A form shown back after an error holds the hashtag the server kept. When
    // that is the default for the fields as they stand, it is still the
    // default, so ticking Worlds or changing the title replaces it; anything
    // else was the creator's own and is kept.
    if (!shownBackChecked) {
      shownBackChecked = true;
      if (slugInput.value !== '' && slugInput.value === suggestion()) lastAutoSlug = slugInput.value;
    }
    var current = slugInput.value;
    if (current !== '' && current !== lastAutoSlug) return;
    var generated = suggestion();
    slugInput.value = generated;
    lastAutoSlug = generated;
    // The line under the field names the hashtag the suggestion makes.
    if (window.footbagHashtagField) window.footbagHashtagField.refresh(slugInput);
  }

  titleInput.addEventListener('blur', refresh);
  titleInput.addEventListener('input', refresh);
  dateInput.addEventListener('change', refresh);
  dateInput.addEventListener('input', refresh);
  if (cityInput) cityInput.addEventListener('input', refresh);
  if (countryInput) countryInput.addEventListener('change', refresh);
  if (worldsInput) worldsInput.addEventListener('change', refresh);

  // A whole hashtag pasted into the field loses its #event_ and year
  // (hashtag-field.js), as the server drops them, and the line under the field
  // says so, naming the first day's year when the pasted one differs. Returns
  // whether the field was changed.
  var field = window.footbagHashtagField;
  var note = fold && field ? fold.attachNote(slugInput, slugInput.parentNode) : null;
  function removePrefix() {
    if (!note) return false;
    var line = field.removePastedPrefix(slugInput, 'event', year());
    if (line) note.set(line); else note.clear();
    return line !== '';
  }
  slugInput.addEventListener('blur', removePrefix);

  // Enter submits without leaving the field, so the removal happens here too:
  // the creator sees the result and submits again.
  var form = slugInput.closest('form');
  if (form) {
    form.addEventListener('submit', function (e) {
      if (removePrefix()) {
        e.preventDefault();
        slugInput.focus();
      }
    });
  }

  refresh();
  if (fold) fold.ready.then(function (ok) { if (ok) refresh(); });
})();
