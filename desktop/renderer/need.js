/* The head of the small window (need.html): its words, and its close button,
   which the app hears as this page's address changing (desktop/appBrowser.js). */
(function () {
  var query = new URLSearchParams(window.location.search);
  document.title = query.get('title') || 'WebLLM';
  document.getElementById('title').textContent = document.title;
  document.getElementById('host').textContent = query.get('host') || '';
  document.getElementById('close').onclick = function () { window.location.hash = 'close'; };
})();
