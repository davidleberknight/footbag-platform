/**
 * Tag chip input: progressive enhancement for tag text fields.
 *
 * Targets <input> or <textarea> elements with a data-tag-chips attribute.
 * Replaces the plain text field with a chip container where each tag renders
 * as a removable chip. Includes debounced autocomplete via /tags/suggest.
 *
 * Graceful degradation: without this script, the plain text input works
 * as before. The form submits the hidden input's space-separated value.
 */
(function () {
  'use strict';

  var DEBOUNCE_MS = 250;
  var MAX_RESULTS = 8;
  // The server's limit on hashtags per item (TOKEN_RULES.tagsPerItem).
  var MAX_CHIPS = 30;
  // The server's limit on one hashtag's length, '#' included (TOKEN_RULES.tagMaxLength).
  var MAX_TAG_LENGTH = 100;

  // A typed tag's body as the field sends it: folded by the site's one rule
  // (fold-token.js), with no leading '#'. A field that saves hashtags keeps the
  // capitals a member typed, because their own hashtag is shown as they wrote
  // it; a search field matches in lowercase and shows it so. Until that rule's
  // letter table is in, the tag is kept as typed, its spaces made underscores as
  // the rule makes them, and the server folds the rest on save, so a chip never
  // shows a token the server would store differently.
  function canFold() {
    return !!(window.footbagFold && window.footbagFold.isLoaded());
  }
  function tagBody(container, raw) {
    var stripped = String(raw).trim().replace(/^#+/, '');
    if (!canFold()) return stripped.replace(/\s+/g, '_');
    var kind = container.getAttribute('data-hashtag-kind');
    return kind === 'tags' || kind === 'query'
      ? window.footbagFold.keptTag(stripped).slice(1)
      : window.footbagFold.slugify(stripped);
  }

  // The hashtags in a text, by the site's one rule (fold-token.js): what was
  // typed until it is committed is one hashtag, and each '#' starts a new one.
  // The rule needs no letter table, so it holds before the table arrives.
  function splitHashtags(text) {
    return window.footbagFold.splitHashtags(text);
  }

  var inputs = document.querySelectorAll('input[data-tag-chips], textarea[data-tag-chips]');
  if (!inputs.length) return;

  for (var i = 0; i < inputs.length; i++) {
    initChipInput(inputs[i]);
  }

  function initChipInput(original) {
    var name = original.getAttribute('name');
    var placeholder = original.getAttribute('placeholder') || '';

    // Hidden input carries the form value
    var hidden = document.createElement('input');
    hidden.type = 'hidden';
    hidden.name = name;
    hidden.value = original.value;

    // Container wraps chips + text input. It holds chips and a field, not
    // options, so it carries no list role of its own.
    var container = document.createElement('div');
    container.className = 'tag-chip-input-container';

    // Text input for typing new tags. It takes over the original field's id and
    // accessible name, so the page's visible <label for> (or its aria-label)
    // names the field the reader actually types into, not the hidden original.
    var textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.className = 'tag-chip-input-field';
    textInput.placeholder = placeholder;
    textInput.setAttribute('autocomplete', 'off');
    var originalId = original.getAttribute('id');
    var originalName = original.getAttribute('aria-label');
    if (originalId) {
      original.removeAttribute('id');
      textInput.id = originalId;
    }
    if (originalName) {
      textInput.setAttribute('aria-label', originalName);
    } else if (!originalId) {
      textInput.setAttribute('aria-label', 'Add tag');
    }

    // Autocomplete dropdown
    var dropdown = document.createElement('ul');
    dropdown.className = 'tag-chip-autocomplete';
    dropdown.setAttribute('role', 'listbox');
    dropdown.style.display = 'none';

    container.appendChild(textInput);
    container.appendChild(dropdown);

    // Replace original input
    original.parentNode.insertBefore(hidden, original);
    original.parentNode.insertBefore(container, original);
    original.style.display = 'none';
    original.removeAttribute('name');

    // A field where a member applies tags asks the suggestions to leave out the
    // tags only the platform applies.
    if (original.hasAttribute('data-tag-entry')) container.setAttribute('data-tag-entry', '');
    // What kind of hashtag field this is: 'tags' applies hashtags to media,
    // so it refuses the ones only the platform applies and checks a typed event
    // or club hashtag against the events and clubs that hold one.
    var kind = original.getAttribute('data-hashtag-kind');
    if (kind) container.setAttribute('data-hashtag-kind', kind);

    // The line that says what folding did, directly under the field.
    if (window.footbagFold) container.foldNote = window.footbagFold.attachNote(textInput, container);

    var tokens = parseTokens(hidden.value);
    for (var t = 0; t < tokens.length; t++) {
      var stored = tagBody(container, tokens[t]);
      if (stored) addChip(container, textInput, hidden, stored);
    }

    // A suggested tag clicked elsewhere on the form (tag-suggestions.js) becomes a chip.
    hidden.addEventListener('tag-chips:add', function (e) {
      e.preventDefault();
      // It goes in beside whatever is still being typed. The site offered it, so
      // it is not checked against the events and clubs the public can see: an
      // organizer is offered their own draft event's hashtag.
      commitTag(container, textInput, hidden, e.detail, true);
    });

    // Keyboard events on the text input. Enter and Tab commit the suggestion
    // lit with the arrow keys, else what is in the box; a space is part of the
    // hashtag being typed and commits nothing.
    textInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === 'Tab') {
        var lit = dropdown.querySelector('.tag-chip-autocomplete-item--active');
        if (lit) {
          e.preventDefault();
          takeSuggestion(container, textInput, hidden, lit);
        } else if (splitHashtags(textInput.value).length > 0) {
          var left = commitText(container, textInput, hidden, textInput.value);
          textInput.value = left;
          // Tab still leaves a box holding a refused hashtag, so it never traps focus.
          if (e.key === 'Enter' || left === '') e.preventDefault();
        } else if (e.key === 'Enter') {
          // Don't submit form on enter in empty chip input
          e.preventDefault();
        }
      } else if (e.key === 'Backspace' && textInput.value === '') {
        var chips = container.querySelectorAll('.tag-chip-input-chip');
        if (chips.length > 0) {
          removeChip(container, chips[chips.length - 1], hidden);
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusDropdownItem(dropdown, 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusDropdownItem(dropdown, -1);
      } else if (e.key === 'Escape') {
        hideDropdown(dropdown);
      }
    });

    // Debounced autocomplete fetch
    var timer = null;
    textInput.addEventListener('input', function () {
      // The lit suggestion answered the text before this edit.
      var lit = dropdown.querySelector('.tag-chip-autocomplete-item--active');
      if (lit) lit.classList.remove('tag-chip-autocomplete-item--active');
      // A '#' typed after other text ends that hashtag: the text before it
      // becomes a chip at once and the box keeps the '#', ready for the next.
      // A pasted list becomes chips the same way, its last hashtag left in the box.
      var typed = textInput.value;
      var at = typed.lastIndexOf('#');
      if (at > 0 && typed.slice(0, at).trim().length > 0) {
        var kept = commitText(container, textInput, hidden, typed.slice(0, at));
        textInput.value = (kept ? kept + ' ' : '') + typed.slice(at);
      }
      clearTimeout(timer);
      var q = suggestQuery(textInput);
      if (q.length === 0) {
        hideDropdown(dropdown);
        return;
      }
      timer = setTimeout(function () {
        fetchSuggestions(q, dropdown, container, textInput, hidden);
      }, DEBOUNCE_MS);
    });

    // Hide dropdown on blur (with slight delay for click to register)
    textInput.addEventListener('blur', function () {
      clearTimeout(timer);
      setTimeout(function () { hideDropdown(dropdown); }, 200);
    });

    // Click on container focuses the text input
    container.addEventListener('click', function (e) {
      if (e.target === container) {
        textInput.focus();
      }
    });

    // Flush any uncommitted text into chips when the form submits, so a tag
    // typed but not yet turned into a chip (e.g. typed then "Browse" clicked
    // without pressing Enter) is still included in the submitted value.
    var form = original.closest('form');
    if (form) {
      form.addEventListener('submit', function (e) {
        var left = commitText(container, textInput, hidden, textInput.value);
        textInput.value = left;
        if (left === '') return;
        // A refused hashtag has no chip, so the server would never hear of it
        // and the form would be saved without it. The form waits, with the line
        // under the field saying why.
        e.preventDefault();
        var closed = container.closest('details:not([open])');
        if (closed) closed.open = true;
        textInput.focus();
      });
    }
  }

  function parseTokens(value) {
    return splitHashtags(value);
  }

  // Commits every hashtag in the text as a chip and returns the ones that could
  // not be added (letters with no a to z form, the chip limit reached), for the
  // box to keep so the member can change them. The line under the field gives
  // the reason for each one left, whatever was added after it.
  function commitText(container, textInput, hidden, text) {
    var pieces = splitHashtags(text);
    var left = [];
    var reasons = [];
    for (var i = 0; i < pieces.length; i++) {
      if (commitTag(container, textInput, hidden, pieces[i])) continue;
      left.push(pieces[i]);
      var reason = refusal(container, pieces[i]);
      if (reason && reasons.indexOf(reason) === -1) reasons.push(reason);
    }
    if (reasons.length > 0 && container.foldNote) container.foldNote.set(reasons.join(' '));
    return left.join(' ');
  }

  function suggestQuery(textInput) {
    return textInput.value.trim().replace(/^#/, '');
  }

  function syncHidden(container, hidden) {
    var chips = container.querySelectorAll('.tag-chip-input-chip');
    var vals = [];
    for (var i = 0; i < chips.length; i++) {
      vals.push('#' + chips[i].getAttribute('data-tag'));
    }
    hidden.value = vals.join(' ');
  }

  // Says what folding did to the tag just added, under the field, so the member
  // sees the stored tag before saving. It speaks only of a chip actually added;
  // lowering capitals alone gets no line, and a clean tag clears it.
  function showFoldNote(container, typed, token) {
    var note = container.foldNote;
    if (!note) return;
    // Without the letter table nothing was folded here; the server folds on save
    // and its saved message says what changed.
    if (!canFold()) {
      note.clear();
      return;
    }
    var asTyped = String(typed).trim().replace(/^#+/, '');
    if (asTyped.toLowerCase() === token.toLowerCase()) {
      note.clear();
      return;
    }
    note.set('Added #' + token + ' for the #' + asTyped + ' you typed. Hashtags use only the letters a to z, digits and underscores, so accented letters become plain ones and other characters become underscores.');
  }

  // The chip already holding this hashtag, whatever capitals either has.
  function chipFor(container, token) {
    var chips = container.querySelectorAll('.tag-chip-input-chip');
    for (var i = 0; i < chips.length; i++) {
      if (chips[i].getAttribute('data-tag').toLowerCase() === token.toLowerCase()) return chips[i];
    }
    return null;
  }

  // Why the field cannot take a hashtag, in the server's words (tagRuleRefusal),
  // or '' when it can. Nothing is dropped without a word.
  function refusal(container, typed) {
    // Letters the rule cannot convert are refused, as the server refuses them.
    var asTyped = String(typed).trim().replace(/^#+/, '');
    if (canFold() && window.footbagFold.hasUnconvertible(asTyped)) {
      return '#' + asTyped + ' cannot be used: a hashtag needs letters a to z or digits, and these letters have no a to z form.';
    }
    var token = tagBody(container, typed);
    if (token.length === 0) {
      return asTyped === '' ? '' : '#' + asTyped + ' cannot be used: a hashtag uses only the letters a to z, digits and underscores.';
    }
    if (('#' + token).length > MAX_TAG_LENGTH) {
      return ('#' + token).slice(0, 40) + '… is longer than ' + MAX_TAG_LENGTH + ' characters, the most a hashtag can be.';
    }
    // The uploader and curator markers are added by the platform, so a media
    // tag field refuses them as the server does.
    if (container.getAttribute('data-hashtag-kind') === 'tags' && isPlatformTag(token.toLowerCase())) {
      return '#by_ and #curated are added automatically, so you do not type them.';
    }
    if (!chipFor(container, token) && container.querySelectorAll('.tag-chip-input-chip').length >= MAX_CHIPS) {
      return 'At most ' + MAX_CHIPS + ' hashtags can be added at once.';
    }
    return '';
  }

  // Adds one hashtag as a chip; true when the field now carries it. The text box
  // is the caller's: a refused hashtag stays there for the member to change, and
  // one still being typed is untouched. `offered` marks a hashtag the site itself
  // suggested.
  function commitTag(container, textInput, hidden, typed, offered) {
    var why = refusal(container, typed);
    if (why) {
      if (container.foldNote) container.foldNote.set(why);
      return false;
    }
    var token = tagBody(container, typed);
    if (token.length === 0) return false;
    hideDropdown(container.querySelector('.tag-chip-autocomplete'));
    if (chipFor(container, token)) return true;

    var chip = addChip(container, textInput, hidden, token);
    showFoldNote(container, typed, token);
    if (container.getAttribute('data-hashtag-kind') === 'tags' && /^(event|club)_/i.test(token)) {
      if (!offered) checkStandardTag(container, textInput, hidden, token, chip);
    } else if (container.hasAttribute('data-tag-entry')) {
      offerStandardTag(container, textInput, hidden, token, chip);
    }
    return true;
  }

  // Takes one entry of the suggestion list in place of the text that found it.
  function takeSuggestion(container, textInput, hidden, item) {
    if (commitTag(container, textInput, hidden, item.getAttribute('data-normalized'))) textInput.value = '';
    textInput.focus();
  }

  // A tag only the platform applies: an uploader's #by_ or the curator's #curated.
  function isPlatformTag(token) {
    return token.indexOf('by_') === 0 || token === 'curated';
  }

  // A typed event or club hashtag that no public event or open club holds
  // would not bring the item into any gallery, so the member is told, beside
  // the nearest real one where a word match finds it. It only warns: the
  // hashtag stays, since the member may mean it as their own.
  function checkStandardTag(container, textInput, hidden, token, chip) {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', '/tags/suggest?standard=' + encodeURIComponent(token));
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.onload = function () {
      if (xhr.status !== 200) return;
      if (!container.contains(chip)) return;
      var answer;
      try { answer = JSON.parse(xhr.responseText); } catch (e) { return; }
      if (!answer || answer.held) return;
      var warn = document.createElement('p');
      warn.className = 'form-hint';
      warn.setAttribute('data-unheld-standard', token);
      warn.textContent = 'No event or club has #' + token + ' yet. Check the spelling, or keep it as your own hashtag.';
      container.parentNode.insertBefore(warn, container.nextSibling);
      if (answer.suggestion) showSwapOffer(container, textInput, hidden, token, answer.suggestion);
    };
    xhr.send();
  }

  // A freeform hashtag whose words match a public event's or club's name gets
  // a one-click swap for that event's or club's standard hashtag. It only
  // offers: the typed hashtag stays unless the member presses Use It.
  function offerStandardTag(container, textInput, hidden, token, chip) {
    if (/^(event|club|player|by|set|concept)_/i.test(token)) return;
    var xhr = new XMLHttpRequest();
    xhr.open('GET', '/tags/suggest?didYouMean=' + encodeURIComponent(token));
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.onload = function () {
      if (xhr.status !== 200) return;
      // An answer arriving after its chip was removed offers nothing: the
      // member no longer has the hashtag it would swap.
      if (!container.contains(chip)) return;
      var hit;
      try { hit = JSON.parse(xhr.responseText)[0]; } catch (e) { return; }
      if (!hit || !hit.normalized) return;
      showSwapOffer(container, textInput, hidden, token, hit);
    };
    xhr.send();
  }

  // The one-click swap of a typed hashtag for the event's or club's own.
  function showSwapOffer(container, textInput, hidden, token, hit) {
    var box = document.createElement('p');
    box.className = 'form-hint';
    box.setAttribute('data-did-you-mean', token);
    box.appendChild(document.createTextNode('Did you mean ' + hit.display + ' (' + hit.name + ')? '));
    var use = document.createElement('button');
    use.type = 'button';
    use.className = 'btn btn-outline btn-sm';
    use.textContent = 'Use It';
    use.addEventListener('click', function () {
      var chips = container.querySelectorAll('.tag-chip-input-chip');
      for (var i = 0; i < chips.length; i++) {
        if (chips[i].getAttribute('data-tag') === token) removeChip(container, chips[i], hidden);
      }
      commitTag(container, textInput, hidden, hit.normalized);
      if (box.parentNode) box.parentNode.removeChild(box);
    });
    box.appendChild(use);
    container.parentNode.insertBefore(box, container.nextSibling);
  }

  function addChip(container, textInput, hidden, token) {
    var chip = document.createElement('span');
    chip.className = 'tag-chip-input-chip';
    chip.setAttribute('data-tag', token);
    chip.textContent = '#' + token;

    var removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'tag-chip-input-chip-remove';
    removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', 'Remove ' + token);
    removeBtn.addEventListener('click', function () {
      removeChip(container, chip, hidden);
      textInput.focus();
    });

    chip.appendChild(removeBtn);
    container.insertBefore(chip, textInput);
    syncHidden(container, hidden);
    return chip;
  }

  function removeChip(container, chip, hidden) {
    // An offer to swap this hashtag, and any warning about it, go with it.
    var lines = container.parentNode.querySelectorAll(
      '[data-did-you-mean="' + chip.getAttribute('data-tag') + '"], [data-unheld-standard="' + chip.getAttribute('data-tag') + '"]');
    for (var j = 0; j < lines.length; j++) lines[j].parentNode.removeChild(lines[j]);
    chip.parentNode.removeChild(chip);
    syncHidden(container, hidden);
    // The line spoke of the last chip added; once chips change it is stale.
    if (container.foldNote) container.foldNote.clear();
  }

  function fetchSuggestions(query, dropdown, container, textInput, hidden) {
    var url = '/tags/suggest?q=' + encodeURIComponent(query)
      + (container.hasAttribute('data-tag-entry') ? '&entry=1' : '');
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.onload = function () {
      // An answer for text since committed or changed, or for a field since
      // left, would open a list nobody is waiting for.
      if (suggestQuery(textInput) !== query || document.activeElement !== textInput) return;
      if (xhr.status !== 200) {
        hideDropdown(dropdown);
        return;
      }
      try {
        var results = JSON.parse(xhr.responseText);
        renderDropdown(dropdown, results, container, textInput, hidden);
      } catch (e) {
        hideDropdown(dropdown);
      }
    };
    xhr.onerror = function () { hideDropdown(dropdown); };
    xhr.send();
  }

  function renderDropdown(dropdown, results, container, textInput, hidden) {
    dropdown.innerHTML = '';
    if (!results || results.length === 0) {
      hideDropdown(dropdown);
      return;
    }

    var shown = 0;
    for (var j = 0; j < results.length && shown < MAX_RESULTS; j++) {
      // Leave out tags already added.
      if (chipFor(container, results[j].normalized.replace(/^#/, ''))) continue;

      var li = document.createElement('li');
      li.className = 'tag-chip-autocomplete-item';
      li.setAttribute('role', 'option');
      li.setAttribute('data-normalized', results[j].normalized);
      // An event's or club's hashtag found by a word of its name says which one.
      if (results[j].kind === 'event' || results[j].kind === 'club') {
        var kind = document.createElement('span');
        kind.className = 'tag-chip-autocomplete-count';
        kind.textContent = (results[j].kind === 'event' ? 'Event: ' : 'Club: ') + results[j].name + ' ';
        li.appendChild(kind);
        li.appendChild(document.createTextNode(results[j].display));
      } else {
        li.textContent = results[j].display;
      }
      li.addEventListener('mousedown', function (e) {
        e.preventDefault();
        takeSuggestion(container, textInput, hidden, e.currentTarget);
      });

      dropdown.appendChild(li);
      shown++;
    }

    if (shown > 0) {
      dropdown.style.display = 'block';
    } else {
      hideDropdown(dropdown);
    }
  }

  function hideDropdown(dropdown) {
    dropdown.style.display = 'none';
    dropdown.innerHTML = '';
  }

  function focusDropdownItem(dropdown, direction) {
    var items = dropdown.querySelectorAll('.tag-chip-autocomplete-item');
    if (items.length === 0) return;

    var current = dropdown.querySelector('.tag-chip-autocomplete-item--active');
    var idx = -1;
    if (current) {
      current.classList.remove('tag-chip-autocomplete-item--active');
      for (var i = 0; i < items.length; i++) {
        if (items[i] === current) { idx = i; break; }
      }
    }

    idx += direction;
    if (idx < 0) idx = items.length - 1;
    if (idx >= items.length) idx = 0;

    items[idx].classList.add('tag-chip-autocomplete-item--active');
    items[idx].scrollIntoView({ block: 'nearest' });
  }
})();
