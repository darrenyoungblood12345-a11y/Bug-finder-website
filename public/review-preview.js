// The project page works without this script, with a button that does the same. When another commit
// is chosen for a review, the list of checks is replaced by a fresh one from the server, which says
// which of them can run on that commit. What the person ticked or unticked stays as they left it.
// Until that list is there no review can be started: the boxes on the page are for another commit.
// The server refuses such a form too.
(function () {
  'use strict';

  var select = document.querySelector('.review-form select[name="commitSha"]');
  var status = document.getElementById('review-preview-status');
  var start = document.getElementById('review-start');
  var form = select && select.form;
  if (!select || !status || !start || !window.fetch || !window.DOMParser) return;

  function list() {
    return document.getElementById('review-checks');
  }

  /** Whether the boxes on the page are those of the chosen commit. */
  function matches() {
    return list().getAttribute('data-commit') === select.value;
  }

  // Only what the person changed themselves, so that a box which was ticked for one commit by
  // itself is not taken for a choice about the next one.
  var ticked = {};
  form.addEventListener('change', function (event) {
    if (event.target.name === 'checks') ticked[event.target.value] = event.target.checked;
  });
  form.addEventListener('submit', function (event) {
    if (!matches()) event.preventDefault();
  });

  function say(text, canRetry) {
    status.textContent = text;
    if (!canRetry) return;
    var again = document.createElement('button');
    again.type = 'button';
    again.className = 'button';
    again.textContent = 'Try again';
    again.addEventListener('click', function () {
      // The button goes away with the text it is in, so the keyboard must not be left on it.
      select.focus();
      show();
    });
    status.appendChild(document.createTextNode(' '));
    status.appendChild(again);
  }

  // Counts the choices, so that a slow answer about an earlier one is dropped.
  var turn = 0;

  function show() {
    var sha = select.value;
    var mine = ++turn;
    // A browser can also bring back a button as it was when the page was left.
    start.disabled = !start.hasAttribute('data-can-start') || !matches();
    if (matches()) {
      list().removeAttribute('aria-busy');
      say('');
      return;
    }
    list().setAttribute('aria-busy', 'true');
    say('Looking at which checks can run on commit ' + sha.slice(0, 7) + '...');
    window
      .fetch(form.getAttribute('action').replace(/\/reviews$/, '') + '?commit=' + encodeURIComponent(sha), { credentials: 'same-origin', headers: { accept: 'text/html' } })
      .then(function (response) {
        return response.ok ? response.text() : '';
      })
      .catch(function () {
        return '';
      })
      .then(function (text) {
        if (mine !== turn) return;
        var fresh = new DOMParser().parseFromString(text, 'text/html').getElementById('review-checks');
        // No list, or one about another commit: signed out, GitHub or the lab did not answer, or the commit is gone.
        if (!fresh || fresh.getAttribute('data-commit') !== sha) {
          list().removeAttribute('aria-busy');
          say('The checks for commit ' + sha.slice(0, 7) + ' could not be loaded, so a review of it cannot be started yet. The list below is about another commit.', true);
          return;
        }
        Array.prototype.forEach.call(fresh.querySelectorAll('input[name="checks"]'), function (box) {
          if (!box.disabled && Object.prototype.hasOwnProperty.call(ticked, box.value)) box.checked = ticked[box.value];
        });
        list().parentNode.replaceChild(document.importNode(fresh, true), list());
        show();
      });
  }

  select.addEventListener('change', show);
  // A browser can bring back an earlier choice when the page is loaded again or gone back to.
  window.addEventListener('pageshow', show);
})();
