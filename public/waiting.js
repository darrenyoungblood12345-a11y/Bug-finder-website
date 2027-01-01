// The site works without this script. It also aligns cliff shading when navigation text reflows.
//
// 1. A form with data-waiting shows that text on its button once it is sent and cannot be sent
//    twice by a second click.
// 2. While a question waits for its answer (the conversation list or the list of chats carries
//    data-pending), both lists are replaced by fresh copies from the server every few seconds,
//    so the answer shows without a reload and without touching what the person is typing. A
//    refresh waits while keyboard focus is inside either list, to avoid removing the focused link.
(function () {
  'use strict';

  // Keep each link's photo mask in the cliff's coordinate system even if text wraps.
  // Without script the links and the CSS current-page marker still work.
  var rail = document.querySelector('.site-header');
  var nav = rail && rail.querySelector('.site-nav');
  if (nav) {
    var links = nav.querySelectorAll('.site-nav__link');
    function alignCliff() {
      var top = rail.getBoundingClientRect().top;
      Array.prototype.forEach.call(links, function (link) {
        var offset = link.getBoundingClientRect().top - top + rail.scrollTop + 'px';
        if (link.style.getPropertyValue('--cliff-row-y') !== offset) link.style.setProperty('--cliff-row-y', offset);
      });
    }
    alignCliff();
    window.addEventListener('resize', alignCliff);
    if (window.ResizeObserver) {
      var observer = new window.ResizeObserver(alignCliff);
      observer.observe(rail);
      Array.prototype.forEach.call(rail.children, function (child) { observer.observe(child); });
      Array.prototype.forEach.call(links, function (link) { observer.observe(link); });
    }
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(alignCliff, function () {});
  }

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
      // A form can have a button per chat: the one that was pressed says that it is sending.
      if (event.submitter) {
        button = event.submitter;
        label = button.textContent;
      }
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

  // The open chat's messages, and the list of chats beside it.
  var LIST_IDS = ['conversation', 'chat-list'];
  var EVERY_MS = 4000;
  function pending() {
    return LIST_IDS.some(function (id) {
      var list = document.getElementById(id);
      return list !== null && list.getAttribute('data-pending') === 'true';
    });
  }
  if (!pending() || !window.fetch || !window.DOMParser) return;

  // The conversation names the chat it shows: the address of the page may stand for "the chat
  // with the newest message", which can become another chat while this one is open.
  function source() {
    var conversation = document.getElementById('conversation');
    var path = (conversation && conversation.getAttribute('data-source')) || window.location.pathname;
    return path + window.location.search;
  }

  var asking = false;
  var timer = window.setInterval(function () {
    var focusInList = LIST_IDS.some(function (id) {
      var list = document.getElementById(id);
      return list && list.contains(document.activeElement);
    });
    if (asking || document.hidden || focusInList) return;
    asking = true;
    window
      .fetch(source(), { credentials: 'same-origin', headers: { accept: 'text/html' } })
      .then(function (response) {
        return response.ok ? response.text() : null;
      })
      .then(function (text) {
        if (text === null) return;
        var page = new DOMParser().parseFromString(text, 'text/html');
        // No list of chats in the answer: signed out, or an error page. Leave the page as it is.
        if (!page.getElementById('chat-list')) return;
        LIST_IDS.forEach(function (id) {
          var fresh = page.getElementById(id);
          var current = document.getElementById(id);
          if (!fresh || !current) return;
          if (fresh.outerHTML !== current.outerHTML) current.parentNode.replaceChild(document.importNode(fresh, true), current);
        });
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
