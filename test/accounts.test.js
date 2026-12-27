import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JSDOM } from 'jsdom';
import { createAccounts, WATCH, fillScript } from '../desktop/accounts.js';

let dir;
let file;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-accounts-')); file = path.join(dir, 'accounts.json'); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

// A stand-in for the system's encryption: not readable, and only its own.
const crypt = (on = true) => ({
  isEncryptionAvailable: () => on,
  encryptString: (s) => Buffer.from('v1' + [...s].reverse().join('')),
  decryptString: (b) => { const s = b.toString(); if (!s.startsWith('v1')) throw new Error('not ours'); return [...s.slice(2)].reverse().join(''); }
});

describe('saved sign-ins', () => {
  it('keeps nothing until saving is on, and never a password in plain text', () => {
    let at = 1;
    let changes = 0;
    const make = () => createAccounts({ file, crypt: crypt(), now: () => at++, onChange: () => { changes++; } });
    const accounts = make();
    expect(accounts.saving()).toBe(false);
    accounts.setSaving(true);
    accounts.save({ site: 'deepseek', email: ' a@example.com ', password: 'first-secret' });
    accounts.save({ site: 'deepseek', email: 'b@example.com', password: 'other-secret' });
    accounts.save({ site: 'deepseek', email: 'A@example.com', password: 'new-secret' });
    expect(changes).toBe(4);
    // The last used first; signing in again replaces the old password.
    expect(accounts.list('deepseek').map((a) => a.email)).toEqual(['A@example.com', 'b@example.com']);
    expect(JSON.stringify(accounts.list())).not.toContain('secret');
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/new-secret|other-secret|first-secret/);
    const again = make();
    expect(again.saving()).toBe(true);
    const [a, b] = again.list('deepseek');
    expect(again.open(a.id)).toEqual({ site: 'deepseek', email: 'A@example.com', password: 'new-secret' });
    expect(again.list('claude')).toEqual([]);
    expect(again.remove(b.id)).toBe(true);
    expect(again.remove(b.id)).toBe(false);
    expect(make().list().map((x) => x.id)).toEqual([a.id]);
    expect(fs.readdirSync(dir)).toEqual(['accounts.json']);
  });

  it('does without when the system has no encryption, or cannot read an entry', () => {
    const none = createAccounts({ file, crypt: crypt(false) });
    expect(none.setSaving(true)).toBe(false);
    expect(none.save({ site: 'deepseek', email: 'a@example.com', password: 'x' })).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ saving: true, accounts: [{ id: '1', site: 'deepseek', email: 'a@example.com', secret: Buffer.from('from another PC').toString('base64'), usedAt: 1 }, { id: '2' }] }));
    const some = createAccounts({ file, crypt: crypt() });
    expect(some.list()).toHaveLength(1);
    expect(some.open('1')).toBeNull();
    fs.writeFileSync(file, '{"saving":tr');
    expect(createAccounts({ file, crypt: crypt() }).list()).toEqual([]);
  });

  describe('in the sign-in page', () => {
    const page = (url = 'https://chat.deepseek.com/sign_in', html = '<input type="text"><input type="password"><div role="button">Log in</div><div role="button">Log in with Google</div>') => {
      const { window } = new JSDOM(html, { url, runScripts: 'outside-only' });
      Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { get() { return this.hidden ? null : this.parentNode; } });
      return { window, doc: window.document, fields: () => [...window.document.querySelectorAll('input')].map((i) => i.value) };
    };

    it('fills both fields and says so to the page, but only on its own site', () => {
      const p = page();
      const heard = [];
      p.doc.addEventListener('input', (e) => heard.push(e.target.type));
      const odd = 'p"\'`\\</script>${x}\u2028é';
      expect(p.window.eval(fillScript('chat.deepseek.com', 'a@example.com', odd))).toBe(true);
      expect(p.fields()).toEqual(['a@example.com', odd]);
      expect(heard).toEqual(['text', 'password']);
      for (const url of ['https://chat.deepseek.com.example.com/sign_in', 'http://chat.deepseek.com/sign_in']) {
        const other = page(url);
        expect(other.window.eval(fillScript('chat.deepseek.com', 'a@example.com', 'x'))).toBe(false);
        expect(other.fields()).toEqual(['', '']);
      }
      expect(page(undefined, '<input type="text">').window.eval(fillScript('chat.deepseek.com', 'a', 'b'))).toBe(false);
    });

    it('hears what you sign in with, by click or Enter, and nothing half typed', async () => {
      const p = page();
      let got = null;
      p.window.eval(WATCH).then((v) => { got = v; });
      const [email, password] = p.doc.querySelectorAll('input');
      const [login, google] = p.doc.querySelectorAll('[role=button]');
      email.value = 'a@example.com';
      login.click();
      await new Promise((r) => setTimeout(r, 5));
      expect(got).toBeNull();
      password.value = 'secret';
      password.dispatchEvent(new p.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 5));
      expect(got).toEqual({ email: 'a@example.com', password: 'secret' });
      // Another way in: what stands in the fields is not that account.
      p.window.eval(WATCH).then((v) => { got = v; });
      google.click();
      await new Promise((r) => setTimeout(r, 5));
      expect(got).toEqual({ other: true });
    });
  });
});
