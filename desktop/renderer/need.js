/* The head of the small window (need.html): its words, and its close button,
   which the app hears as this page's address changing (desktop/appBrowser.js). */
(function () {
  var query = new URLSearchParams(window.location.search);
  document.title = query.get('title') || 'WebLLM';
  document.getElementById('title').textContent = document.title;
  document.getElementById('host').textContent = query.get('host') || '';
  document.getElementById('close').onclick = function () { window.location.hash = 'close'; };

  // Over a sign-in form: accounts to fill in (desktop/accounts.js).
  if (!window.need) return;
  var save = document.getElementById('save');
  save.onclick = function () { window.need.saving(save.getAttribute('aria-checked') !== 'true'); };
  window.need.onAccounts(function (state) {
    document.getElementById('accounts').hidden = !state.offer;
    save.setAttribute('aria-checked', String(state.saving));
    var list = document.getElementById('list');
    list.hidden = !state.list.length;
    list.textContent = '';
    state.list.forEach(function (account) {
      var pick = document.createElement('button');
      pick.type = 'button';
      pick.textContent = account.email;
      pick.title = 'Fill in this account';
      pick.onclick = function () { window.need.fill(account.id); };
      list.appendChild(pick);
    });
  });
  window.need.ready();
})();
