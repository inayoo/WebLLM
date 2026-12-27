'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Sign-ins you asked the app to keep, so that it can fill them in next time.
 * The passwords are encrypted by the system for your user (Windows' DPAPI,
 * through Electron's safeStorage), and leave this file only to go into the
 * sign-in page they belong to: the window and the terminal get the emails.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MOST = 20; // accounts kept for one site

/**
 * @param {object} options
 * @param {string} options.file
 * @param {object} options.crypt  Electron's safeStorage
 * @param {() => void} [options.onChange]
 * @param {() => number} [options.now]
 */
function createAccounts({ file, crypt, onChange = () => {}, now = Date.now }) {
  let data = null;
  function read() {
    if (data) return data;
    let got = null;
    try { got = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* none yet */ }
    const list = got && Array.isArray(got.accounts) ? got.accounts : [];
    data = { v: 1, saving: Boolean(got && got.saving === true), accounts: list.filter((a) => a && a.id && a.site && a.email && typeof a.secret === 'string') };
    return data;
  }
  // In one step, so a crash leaves the old file or the new one.
  function write(next) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (_) { return false; }
    data = next;
    onChange();
    return true;
  }
  // Without the system's encryption nothing is kept: never in plain text.
  function available() {
    try {
      if (!crypt.isEncryptionAvailable()) return false;
      return !(crypt.getSelectedStorageBackend && process.platform === 'linux' && crypt.getSelectedStorageBackend() === 'basic_text');
    } catch (_) { return false; }
  }
  return {
    available,
    /** The last used first, without their passwords. */
    list(site) {
      if (!available()) return [];
      return read().accounts.filter((a) => !site || a.site === site).sort((a, b) => b.usedAt - a.usedAt).map(({ id, site: at, email, usedAt }) => ({ id, site: at, email, usedAt }));
    },
    saving: () => available() && read().saving,
    setSaving(on) { return available() && write({ ...read(), saving: on === true }); },
    save({ site, email, password }) {
      const name = String(email || '').trim().slice(0, 200);
      if (!available() || !site || !name || !password) return false;
      let secret;
      try { secret = crypt.encryptString(String(password)).toString('base64'); } catch (_) { return false; }
      const all = read().accounts;
      const same = (a) => a.site === site && a.email.toLowerCase() === name.toLowerCase();
      const old = all.find(same);
      const mine = [{ id: old ? old.id : crypto.randomBytes(8).toString('hex'), site, email: name, secret, usedAt: now() },
        ...all.filter((a) => a.site === site && !same(a)).sort((a, b) => b.usedAt - a.usedAt)].slice(0, MOST);
      return write({ ...read(), accounts: [...all.filter((a) => a.site !== site), ...mine] });
    },
    remove(id) { return read().accounts.some((a) => a.id === id) && write({ ...read(), accounts: read().accounts.filter((a) => a.id !== id) }); },
    /** For the sign-in page only (appBrowser.js). */
    open(id) {
      const found = read().accounts.find((a) => a.id === id);
      if (!found || !available()) return null;
      try { return { site: found.site, email: found.email, password: crypt.decryptString(Buffer.from(found.secret, 'base64')) }; } catch (_) { return null; }
    }
  };
}

// ------------------------------------------------------- the page's own side
// These run in the sign-in page, in a world of their own that the page's
// scripts cannot reach.
const FIELDS = `const secret = [...document.querySelectorAll('input[type=password]')].find((i) => i.offsetParent !== null);
  const all = [...document.querySelectorAll('input')].filter((i) => i.offsetParent !== null);
  const email = secret && all.slice(0, all.indexOf(secret)).reverse().find((i) => /^(text|email|tel)$/.test(i.type));`;

// Answers with what is in the fields at your next click or Enter; or with
// {other: true} when you sign in another way.
const WATCH = `new Promise((resolve) => {
  const look = (e) => {
    if (e.type === 'keydown' && e.key !== 'Enter') return;
    const on = e.target && e.target.closest && e.target.closest('button,[role=button],a');
    ${FIELDS}
    const other = e.type === 'click' && on && /google|apple|wechat|sign up|forgot/i.test(on.textContent || '');
    if (!other && (!secret || !email || !secret.value || !email.value)) return;
    document.removeEventListener('click', look, true);
    document.removeEventListener('keydown', look, true);
    resolve(other ? { other: true } : { email: email.value, password: secret.value });
  };
  document.addEventListener('click', look, true);
  document.addEventListener('keydown', look, true);
})`;

// Types into the fields the way a password manager does.
const fillScript = (host, email, password) => `(() => {
  if (location.protocol !== 'https:' || location.hostname !== ${JSON.stringify(host)}) return false;
  ${FIELDS}
  if (!secret || !email) return false;
  const put = (field, value) => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  };
  put(email, ${JSON.stringify(String(email))});
  put(secret, ${JSON.stringify(String(password))});
  return true;
})()`;

module.exports = { createAccounts, WATCH, fillScript };
