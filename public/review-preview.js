// The project page works without this script, with a button that does the same. When another commit
// is chosen for a review, the list of checks is replaced by a fresh one from the server, which says
// which of them can run on that commit. What the person ticked or unticked stays as they left it.
(function () {
  'use strict';

  var select = document.querySelector('.review-form select[name="commitSha"]');
  var status = document.getElementById('review-preview-status');
  var form = select && select.form;
  if (!select || !status || !window.fetch || !window.DOMParser) return;

  function list() {
    return document.getElementById('review-checks');
  }

  var ticked = {};
  form.addEventListener('change', function (event) {
    if (event.target.name === 'checks') ticked[event.target.value] = event.target.checked;
  });

  // Counts the choices, so that a slow answer about an earlier one is dropped.
  var turn = 0;

  function show() {
    var sha = select.value;
    var mine = ++turn;
    if (list().getAttribute('data-commit') === sha) {
      list().removeAttribute('aria-busy');
      status.textContent = '';
      return;
    }
    list().setAttribute('aria-busy', 'true');
    status.textContent = 'Looking at which checks can run on commit ' + sha.slice(0, 7) + '...';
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
          status.textContent = 'It could not be told which checks can run on commit ' + sha.slice(0, 7) + '. What is said below is about another commit.';
          return;
        }
        Array.prototype.forEach.call(fresh.querySelectorAll('input[name="checks"]'), function (box) {
          if (!box.disabled && Object.prototype.hasOwnProperty.call(ticked, box.value)) box.checked = ticked[box.value];
        });
        list().parentNode.replaceChild(document.importNode(fresh, true), list());
        status.textContent = '';
      });
  }

  select.addEventListener('change', show);
  // A browser can bring back an earlier choice when the page is loaded again or gone back to.
  window.addEventListener('pageshow', show);
})();
