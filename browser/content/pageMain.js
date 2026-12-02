/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Runs in the Gemini page's own JavaScript context (manifest "world": "MAIN").
 *
 * 1. Reads the source of an interactive preview from Gemini's code editor
 *    (Monaco), which the extension's isolated content script cannot see.
 *
 * 2. Keeps Gemini moving in a background tab. Browsers throttle a hidden
 *    tab's timers (to once a minute after a few minutes) and stop its
 *    animation frames, so Gemini's upload, its Send button and its rendering
 *    stall while LLM2Shell waits on them. While the tab is hidden and the
 *    extension has work, it sends a "pump" message about four times a second;
 *    each pump runs Gemini's timers that are already due and its queued
 *    frames, inside the Angular zone they were scheduled in. Nothing runs
 *    earlier than it asked to, and a visible tab is not touched.
 */
(function () {
  if (window.__llm2shellMain) return;
  window.__llm2shellMain = true;

  // ------------------------------------------------------------ pump
  var nativeSetTimeout = window.setTimeout;
  var nativeClearTimeout = window.clearTimeout;
  var nativeSetInterval = window.setInterval;
  var nativeClearInterval = window.clearInterval;
  var nativeRaf = window.requestAnimationFrame;
  var nativeCaf = window.cancelAnimationFrame;
  var timers = new Map(); // id -> { due, fn, args, zone, every }
  var frames = new Map(); // id -> { fn, zone }

  function currentZone() {
    return window.Zone && window.Zone.current ? window.Zone.current : null;
  }
  function invoke(zone, fn, args) {
    try {
      if (zone && zone.run) zone.run(fn, window, args);
      else fn.apply(window, args);
    } catch (e) {
      nativeSetTimeout(function () { throw e; }, 0);
    }
  }
  function hidden() { return document.visibilityState === 'hidden'; }

  window.setTimeout = function (fn, delay) {
    if (typeof fn !== 'function') return nativeSetTimeout.apply(window, arguments);
    var args = Array.prototype.slice.call(arguments, 2);
    var entry = { due: performance.now() + (Number(delay) || 0), fn: fn, args: args, zone: currentZone() };
    var id = nativeSetTimeout(function () {
      if (timers.get(id) !== entry) return;
      timers.delete(id);
      fn.apply(window, args); // the native path keeps its own zone wrapping
    }, delay);
    timers.set(id, entry);
    return id;
  };
  window.clearTimeout = function (id) {
    timers.delete(id);
    return nativeClearTimeout(id);
  };
  window.setInterval = function (fn, every) {
    if (typeof fn !== 'function') return nativeSetInterval.apply(window, arguments);
    var args = Array.prototype.slice.call(arguments, 2);
    var period = Math.max(4, Number(every) || 0);
    var entry = { due: performance.now() + period, fn: fn, args: args, zone: currentZone(), every: period };
    var id = nativeSetInterval(function () {
      if (timers.get(id) !== entry) return;
      if (performance.now() + 1 < entry.due) return; // a pump already ran this one
      entry.due = performance.now() + period;
      fn.apply(window, args);
    }, every);
    timers.set(id, entry);
    return id;
  };
  window.clearInterval = function (id) {
    timers.delete(id);
    return nativeClearInterval(id);
  };
  if (nativeRaf) {
    window.requestAnimationFrame = function (fn) {
      var entry = { fn: fn, zone: currentZone() };
      var id = nativeRaf.call(window, function (time) {
        if (frames.get(id) !== entry) return;
        frames.delete(id);
        fn(time);
      });
      frames.set(id, entry);
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      frames.delete(id);
      return nativeCaf.call(window, id);
    };
  }

  function pump() {
    if (!hidden()) return;
    var now = performance.now();
    var due = [];
    timers.forEach(function (entry, id) { if (entry.due <= now) due.push([id, entry]); });
    due.sort(function (a, b) { return a[1].due - b[1].due; });
    due.forEach(function (pair) {
      var id = pair[0];
      var entry = pair[1];
      if (timers.get(id) !== entry) return;
      if (entry.every) entry.due = now + entry.every;
      else { timers.delete(id); nativeClearTimeout(id); }
      invoke(entry.zone, entry.fn, entry.args);
    });
    if (frames.size) {
      var queued = Array.from(frames.entries());
      frames.clear();
      queued.forEach(function (pair) {
        nativeCaf.call(window, pair[0]);
        invoke(pair[1].zone, pair[1].fn, [performance.now()]);
      });
    }
  }

  // ------------------------------------------------------ messages
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.source !== window || !data || data.source !== 'llm2shell') return;
    if (data.type === 'pump') { pump(); return; }
    if (data.type !== 'read-immersive') return;
    var code = null;
    try {
      var chips = document.querySelectorAll('immersive-entry-chip');
      var chip = chips[data.index];
      var monaco = window.monaco;
      if (chip && monaco && monaco.editor && monaco.editor.getEditors) {
        var editors = monaco.editor.getEditors();
        for (var i = 0; i < editors.length; i++) {
          var node = editors[i].getContainerDomNode && editors[i].getContainerDomNode();
          var model = editors[i].getModel && editors[i].getModel();
          if (node && model && chip.contains(node)) { code = model.getValue(); break; }
        }
      }
    } catch (e) {
      code = null;
    }
    window.postMessage({ source: 'llm2shell-main', type: 'immersive', nonce: data.nonce, code: code }, '*');
  });
})();
