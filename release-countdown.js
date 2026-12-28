(function () {
  'use strict';

  var clock = document.getElementById('releaseCdClock');
  var done = document.getElementById('releaseCdDone');
  if (!clock) return;

  var deadline = new Date(clock.getAttribute('data-deadline') || '2027-01-01T12:00:00+03:00').getTime();
  if (!Number.isFinite(deadline)) return;

  var fields = {
    days: clock.querySelector('[data-cd="days"]'),
    hours: clock.querySelector('[data-cd="hours"]'),
    minutes: clock.querySelector('[data-cd="minutes"]'),
    seconds: clock.querySelector('[data-cd="seconds"]'),
  };
  var timer = null;
  var finished = false;

  function pad(value) {
    var n = Math.max(0, Math.floor(value));
    return n < 10 ? '0' + n : String(n);
  }

  function setText(el, value) {
    if (!el) return;
    var text = String(value);
    if (el.textContent !== text) el.textContent = text;
  }

  function finish() {
    if (finished) return;
    finished = true;
    if (timer) clearInterval(timer);
    timer = null;
    clock.hidden = true;
    if (done) done.hidden = false;
  }

  function tick() {
    var left = deadline - Date.now();
    if (left <= 0) {
      finish();
      return;
    }
    var totalSeconds = Math.floor(left / 1000);
    var days = Math.floor(totalSeconds / 86400);
    var hours = Math.floor((totalSeconds % 86400) / 3600);
    var minutes = Math.floor((totalSeconds % 3600) / 60);
    var seconds = totalSeconds % 60;
    setText(fields.days, pad(days));
    setText(fields.hours, pad(hours));
    setText(fields.minutes, pad(minutes));
    setText(fields.seconds, pad(seconds));
  }

  tick();
  if (!finished) timer = setInterval(tick, 1000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && !finished) tick();
  });
  window.addEventListener('pagehide', function () {
    if (timer) clearInterval(timer);
    timer = null;
  });
})();
