// The export page works without this script: the text can be selected by hand or downloaded.
// It shows the Copy button, which copies the box named by data-copy and then says so.
(function () {
  'use strict';

  Array.prototype.forEach.call(document.querySelectorAll('button[data-copy]'), function (button) {
    var box = document.getElementById(button.getAttribute('data-copy'));
    if (!box) return;
    var status = document.querySelector('[data-copy-status]');
    var label = button.textContent;
    var timer = 0;

    function say(text, hint) {
      button.textContent = text;
      if (status) status.textContent = hint;
      window.clearTimeout(timer);
      timer = window.setTimeout(function () {
        button.textContent = label;
      }, 4000);
    }
    function copied() {
      say('Copied', 'The whole report is on the clipboard.');
    }
    // Browsers offer the clipboard only over https and on this machine; elsewhere the older way is tried.
    function copySelected() {
      box.focus();
      box.select();
      var done = false;
      try {
        done = document.execCommand('copy');
      } catch (_error) {
        done = false;
      }
      if (done) copied();
      else say(label, 'The browser did not allow copying. The text is selected: copy it with the keyboard.');
    }

    button.hidden = false;
    button.addEventListener('click', function () {
      if (window.navigator.clipboard && window.navigator.clipboard.writeText) {
        window.navigator.clipboard.writeText(box.value).then(copied, copySelected);
      } else {
        copySelected();
      }
    });
  });
})();
