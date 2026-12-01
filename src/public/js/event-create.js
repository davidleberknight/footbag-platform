(function () {
  'use strict';
  // The event hashtag is #event_, the first day's year, then a part made from
  // the title. Only that last part is the creator's to edit, so the script keeps
  // the shown year in step with the first day and fills the editable part from
  // the title until the creator types their own. Without a script the field is
  // left blank and the server makes the same part from the title.
  var titleInput = document.getElementById('title');
  var dateInput = document.getElementById('start_date');
  var slugInput = document.getElementById('slug');
  var prefix = document.querySelector('[data-event-slug-prefix]');
  if (!titleInput || !dateInput || !slugInput || !prefix) return;

  var lastAutoSlug = '';
  // The site's one folding rule (fold-token.js), so the suggestion is exactly
  // what the server would make from the title.
  var fold = window.footbagFold;

  function year() {
    var m = /^(\d{4})-/.exec(dateInput.value);
    return m ? m[1] : '';
  }

  // The server's suggestion rule: the folded title, without a standalone year
  // equal to the event's own, since the hashtag already carries it.
  function suggestion() {
    var y = year();
    return fold.slugify(titleInput.value)
      .split('_')
      .filter(function (part) { return part !== '' && part !== y; })
      .join('_');
  }

  function refresh() {
    prefix.textContent = '#event_' + (year() || 'YYYY') + '_';
    // Until the letter table is in, nothing is suggested and the server makes
    // the part from the title on submit instead.
    if (!fold || !fold.isLoaded()) return;
    var current = slugInput.value;
    if (current !== '' && current !== lastAutoSlug) return;
    var generated = suggestion();
    slugInput.value = generated;
    lastAutoSlug = generated;
  }

  titleInput.addEventListener('blur', refresh);
  titleInput.addEventListener('input', refresh);
  dateInput.addEventListener('change', refresh);
  dateInput.addEventListener('input', refresh);

  refresh();
  if (fold) fold.ready.then(function (ok) { if (ok) refresh(); });
})();
