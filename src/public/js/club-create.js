(function () {
  'use strict';
  var nameInput = document.getElementById('name');
  var cityInput = document.getElementById('city');
  var countryInput = document.getElementById('country');
  var slugInput = document.getElementById('slug');
  var prefix = document.querySelector('[data-club-slug-prefix]');
  if (!cityInput || !slugInput) return;

  // The country opens every club hashtag and is not the creator's to edit, so the
  // fixed part in front of the field follows the country chosen above it.
  function showCountry() {
    if (!prefix || !window.footbagHashtagField) return;
    prefix.textContent = '#club_' + (window.footbagHashtagField.countryFor(slugInput) || 'COUNTRY') + '_';
  }
  showCountry();
  if (countryInput) countryInput.addEventListener('change', showCountry);

  var lastAutoSlug = '';
  // Whether a value the server showed back has been checked against the
  // default yet; that waits for the letter table.
  var shownBackChecked = false;

  // The site's one folding rule (fold-token.js), so "Zürich" suggests "zurich",
  // exactly what the server stores. Until its letter table is in, nothing is
  // suggested and the server folds on submit instead.
  var fold = window.footbagFold;
  function slugPreview(text) {
    return fold && fold.isLoaded() ? fold.slugify(text) : '';
  }
  // The line sits directly under the hashtag field, after its fixed-prefix group.
  var note = fold ? fold.attachNote(slugInput, slugInput.parentNode) : null;

  function suggestFromCity() {
    // The hashtag is suggested from the club's location, or may be its own
    // name, so the field opens only once the name, city and country are
    // entered, already holding the city's default. A locked field is read only
    // rather than disabled, so a keyboard or screen reader still reaches it and
    // hears why; sent empty, the server makes the same default itself. A field
    // already holding a value (a form shown back after an error) is never
    // locked.
    var named = nameInput ? nameInput.value.trim() !== '' : true;
    var placed = countryInput ? countryInput.value !== '' : true;
    var ready = (named && placed && cityInput.value.trim() !== '') || slugInput.value !== '';
    slugInput.readOnly = !ready;
    slugInput.placeholder = ready ? '' : 'Fill in the club name, city and country first';
    if (!ready) return;
    if (!fold || !fold.isLoaded()) return;
    // A form shown back after an error holds the hashtag the server kept. When
    // that is the default made from the city as it stands, it is still the
    // default, so changing the city replaces it; anything else was the
    // creator's own and is kept.
    if (!shownBackChecked) {
      shownBackChecked = true;
      if (slugInput.value !== '' && slugInput.value === slugPreview(cityInput.value)) lastAutoSlug = slugInput.value;
    }
    var current = slugInput.value;
    if (current !== '' && current !== lastAutoSlug) return;
    var generated = slugPreview(cityInput.value);
    slugInput.value = generated;
    lastAutoSlug = generated;
    if (note) note.clear();
    // The line under the field names the hashtag the suggestion makes.
    if (window.footbagHashtagField) window.footbagHashtagField.refresh(slugInput);
  }
  cityInput.addEventListener('blur', suggestFromCity);
  cityInput.addEventListener('input', suggestFromCity);
  if (nameInput) nameInput.addEventListener('input', suggestFromCity);
  if (countryInput) countryInput.addEventListener('change', suggestFromCity);

  // A typed hashtag is folded the way the server will store it, and the line
  // under the field says what changed and why. Capitals alone change silently,
  // and a value that needs no folding clears any earlier line. Returns whether
  // the field was changed.
  function foldTyped() {
    if (!note) return false;
    // A pasted #club_ is removed first (hashtag-field.js), as the server removes
    // it, and the line under the field says so.
    var field = window.footbagHashtagField;
    var stripLine = field ? field.removePastedPrefix(slugInput, 'club') : '';
    if (!fold.isLoaded()) {
      if (stripLine) note.set(stripLine); else note.clear();
      return stripLine !== '';
    }
    var typed = slugInput.value.trim();
    // Letters with no a to z form are refused by the server, never folded away,
    // so the value is left as typed for that refusal to name.
    if (fold.hasUnconvertible(typed)) {
      if (stripLine) note.set(stripLine); else note.clear();
      return stripLine !== '';
    }
    var folded = typed === '' || typed === lastAutoSlug ? '' : slugPreview(typed);
    if (!folded || folded === typed.toLowerCase()) {
      if (stripLine) note.set(stripLine); else note.clear();
      return stripLine !== '';
    }
    slugInput.value = folded;
    // The result line under it already names the finished hashtag, so this
    // line says only why the value changed.
    note.set((stripLine ? stripLine + ' ' : '') + 'A club hashtag uses only the letters a to z, digits and underscores, so accented letters become plain ones and other characters become underscores.');
    return true;
  }

  slugInput.addEventListener('blur', foldTyped);

  // Enter submits without leaving the field, so the fold happens here too: the
  // creator sees the folded hashtag and submits again, as without a script.
  var form = slugInput.closest('form');
  if (form) {
    form.addEventListener('submit', function (e) {
      if (foldTyped()) {
        e.preventDefault();
        slugInput.focus();
      }
    });
  }

  suggestFromCity();
  if (fold) fold.ready.then(function (ok) { if (ok) suggestFromCity(); });
})();
