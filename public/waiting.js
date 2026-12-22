// The site works without this script. It adds two things to pages with a question form.
//
// 1. A form with data-waiting shows that text on its button once it is sent and cannot be sent
//    twice by a second click.
// 2. While a question waits for its answer (the conversation list carries data-pending), the
//    list is replaced by a fresh copy from the server every few seconds, so the answer shows
//    without a reload and without touching what the person is typing.
(function () {
  'use strict';

  Array.prototype.forEach.call(document.querySelectorAll('form[data-waiting]'), function (form) {
    var button = form.querySelector('button[type="submit"]');
    if (!button) return;
    var label = button.textContent;
    form.addEventListener('submit', function (event) {
      if (form.getAttribute('aria-busy') === 'true') {
        event.preventDefault();
        return;
      }
      form.setAttribute('aria-busy', 'true');
      button.disabled = true;
      button.textContent = form.getAttribute('data-waiting') || label;
    });
    // A page restored from the browser's history is not waiting for anything.
    window.addEventListener('pageshow', function () {
      form.removeAttribute('aria-busy');
      button.disabled = false;
      button.textContent = label;
    });
  });

  var LIST_ID = 'conversation';
  var EVERY_MS = 4000;
  function pending() {
    var list = document.getElementById(LIST_ID);
    return list !== null && list.getAttribute('data-pending') === 'true';
  }
  if (!pending() || !window.fetch || !window.DOMParser) return;

  var asking = false;
  var timer = window.setInterval(function () {
    if (asking || document.hidden) return;
    asking = true;
    window
      .fetch(window.location.pathname, { credentials: 'same-origin', headers: { accept: 'text/html' } })
      .then(function (response) {
        return response.ok ? response.text() : null;
      })
      .then(function (text) {
        if (text === null) return;
        var fresh = new DOMParser().parseFromString(text, 'text/html').getElementById(LIST_ID);
        var current = document.getElementById(LIST_ID);
        // No list in the answer: signed out, or an error page. Leave the page as it is.
        if (!fresh || !current) return;
        if (fresh.innerHTML !== current.innerHTML) current.parentNode.replaceChild(document.importNode(fresh, true), current);
        if (!pending()) window.clearInterval(timer);
      })
      .catch(function () {
        // The next round tries again.
      })
      .then(function () {
        asking = false;
      });
  }, EVERY_MS);
})();
