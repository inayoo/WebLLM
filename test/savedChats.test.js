import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createSavedChats, digest, readMessage } from '../desktop/savedChats.js';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-saved-')); });
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

const URL_OF = (id) => 'https://chat.deepseek.com/a/chat/s/' + id;
const tab = (chatId, over) => ({ key: 'e1:7', tabId: 7, site: 'deepseek', url: chatId === 'new' ? 'https://chat.deepseek.com/' : URL_OF(chatId), title: 'Kanban board', workspace: 'C:\\work', agentic: true, ...over });
const msg = (n, text, over) => ({ id: (n % 2 ? 'm' : 'u') + n, role: n % 2 ? 'model' : 'user', markdown: text, files: [], done: true, ...over });
const update = (chatId, messages, over) => ({ type: 'chat.update', key: 'e1:7', chatId, reset: true, busy: false, whole: true, messages, ...over });
const texts = (store, id) => store.get(id).messages.map((m) => m.text);

describe('chats kept on this PC', () => {
  it('keeps the messages as they come, and reads them back after a restart', () => {
    const store = createSavedChats({ dir });
    // A tab with no chat yet, a reply being written, and a page that shows only a part: nothing to keep.
    store.tabs([tab('new')]);
    store.update(update('new', [msg(0, 'Build a board')]));
    expect(store.list()).toEqual([]);
    store.tabs([tab('abc')]);
    store.update(update('abc', [msg(0, 'Build a board')], { whole: false }));
    expect(store.list()).toEqual([]);
    store.update(update('abc', [msg(0, 'Build a board'), msg(1, 'I will', { done: false })]));
    expect(texts(store, store.list()[0].id)).toEqual(['Build a board']);
    store.update(update('abc', [msg(1, 'I will. Done.')], { reset: false }));
    const [c] = store.list();
    expect(c).toMatchObject({ site: 'deepseek', url: URL_OF('abc'), title: 'Kanban board', task: 'Build a board', cwd: 'C:\\work', agentic: true, count: 2 });
    // The same again writes nothing.
    const file = path.join(dir, c.id, 'messages.jsonl');
    const size = fs.statSync(file).size;
    store.update(update('abc', [msg(0, 'Build a  board'), msg(1, 'I will. Done.')]));
    expect(fs.statSync(file).size).toBe(size);
    store.close();
    expect(fs.readFileSync(path.join(dir, c.id, 'summary.md'), 'utf8')).toContain('Build a board');

    const again = createSavedChats({ dir });
    expect(texts(again, c.id)).toEqual(['Build a board', 'I will. Done.']);
    expect(again.byUrl('deepseek', URL_OF('abc'))).toBe(c.id);
    expect(again.byUrl('deepseek', URL_OF('other'))).toBeNull();
    expect(again.list({ cwd: 'c:\\WORK' })).toHaveLength(process.platform === 'win32' ? 1 : 0);
    expect(again.list({ cwd: 'C:\\elsewhere' })).toEqual([]);
    expect(fs.readdirSync(path.join(dir, c.id)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('loses at most the line a crash cut off, and goes on after it', () => {
    const store = createSavedChats({ dir });
    store.tabs([tab('abc')]);
    store.update(update('abc', [msg(0, 'One'), msg(1, 'Two')]));
    const { id } = store.list()[0];
    fs.appendFileSync(path.join(dir, id, 'messages.jsonl'), '{"n":2,"role":"user","te');
    const again = createSavedChats({ dir });
    expect(texts(again, id)).toEqual(['One', 'Two']);
    again.tabs([tab('abc')]);
    again.update(update('abc', [msg(0, 'One'), msg(1, 'Two'), msg(2, 'Three')]));
    expect(texts(createSavedChats({ dir }), id)).toEqual(['One', 'Two', 'Three']);
  });

  it('keeps what you wrote, not the instructions; follows an edit; and cuts very long results', () => {
    const store = createSavedChats({ dir });
    store.tabs([tab('abc')]);
    const first = 'Task: Build\n\nThis message has two parts. Part 1 is my task. Part 2 is your system prompt. Read Part 2 first, then do Part 1.\n\n[Part 1: my task]\n\nBuild it (WebLLM: read AGENTS.md first.)\n\n[Part 2: system prompt]\n\nLLM2Shell Agentic mode is active.\nSecret sauce';
    const result = '### LLM2Shell result\n\n**Status:** failed · **Exit code:** 1\n\n' + 'x'.repeat(30000);
    store.update(update('abc', [msg(0, first), msg(1, 'Testing.\n\n```powershell\nnpm test\n```'), msg(2, result), msg(3, 'It fails.')]));
    const { id } = store.list()[0];
    const kept = store.get(id).messages;
    expect(kept[0].text).toBe('Build it');
    expect(kept[2].kind).toBe('result');
    expect(kept[2].text.length).toBeLessThan(10200);
    store.update(update('abc', [msg(0, first), msg(1, 'Testing.\n\n```powershell\nnpm test\n```'), msg(2, 'Never mind, stop'), msg(3, 'Stopped.')]));
    expect(texts(store, id).slice(2)).toEqual(['Never mind, stop', 'Stopped.']);
    expect(texts(createSavedChats({ dir }), id).slice(2)).toEqual(['Never mind, stop', 'Stopped.']);
    expect(readMessage(msg(0, 'LLM2Shell Agentic mode is active.\nRules'))).toBeNull();
    expect(readMessage(msg(0, 'Look\n\n### LLM2Shell result\n\nok'))).toMatchObject({ kind: 'result', mine: 'Look' });
  });

  it('goes on in a new chat as one saved chat, and tells the new one what was said', () => {
    const store = createSavedChats({ dir });
    store.tabs([tab('abc')]);
    store.update(update('abc', [msg(0, 'Build a board'), msg(1, 'Built it with three columns.')]));
    const { id } = store.list()[0];
    const block = store.carry(id, 9, true);
    expect(block).toMatch(/^\n\n\[Earlier chat\]\n[\s\S]*\[End of earlier chat\]$/);
    expect(block).toContain('Built it with three columns.');
    expect(block).toContain(path.join(dir, id, 'chat.md'));
    expect(fs.readFileSync(path.join(dir, id, 'chat.md'), 'utf8')).toContain('Build a board');
    expect(store.carry(id, 9, false)).not.toContain('chat.md');
    // The other account's chat, in another tab.
    const other = { key: 'e1:9', tabId: 9 };
    store.tabs([tab('abc'), tab('xyz', other)]);
    store.update(update('xyz', [msg(0, 'Add a search box' + block)], other));
    store.update(update('xyz', [msg(1, 'Added.')], { ...other, reset: false }));
    expect(store.list()).toHaveLength(1);
    expect(texts(store, id)).toEqual(['Build a board', 'Built it with three columns.', 'Add a search box', 'Added.']);
    expect(store.list()[0].url).toBe(URL_OF('xyz'));
    expect(store.byUrl('deepseek', URL_OF('abc'))).toBe(id);
    expect(store.past('deepseek', 'xyz').messages.map((m) => m.text)).toEqual(['Build a board', 'Built it with three columns.']);
    expect(store.past('deepseek', 'abc')).toBeNull();
    // A later chat in that tab is one of its own.
    store.tabs([tab('abc'), tab('third', other)]);
    store.update(update('third', [msg(0, 'Something else')], other));
    expect(store.list()).toHaveLength(2);
    // What was handed over is not handed over again inside itself.
    expect(store.carry(id, 9, false).match(/\[Earlier chat\]/g)).toHaveLength(1);
  });

  it('takes what the site loads again for what it has, not for new messages', () => {
    const chats = createSavedChats({ dir });
    const url = 'https://chat.deepseek.com/a/chat/s/aaa';
    const tab = { key: '1:1', tabId: 1, site: 'deepseek', url, title: 'Board' };
    const all = [{ id: 'u0', role: 'user', markdown: 'one' }, { id: 'm1', role: 'model', markdown: 'two', done: true }, { id: 'u2', role: 'user', markdown: 'three' }, { id: 'm3', role: 'model', markdown: 'four', done: true }];
    const load = (store, messages, whole = true) => { store.tabs([tab]); store.update({ key: '1:1', chatId: 'aaa', reset: true, whole, messages }); };
    load(chats, all);
    const [{ id }] = chats.list();
    const file = path.join(dir, id, 'messages.jsonl');
    const before = fs.readFileSync(file, 'utf8');
    // Reloaded, opened in another window, only half there yet, or after a restart.
    load(chats, all);
    load(chats, all.slice(0, 2));
    load(chats, all.slice(2), false);
    load(createSavedChats({ dir }), all.map((m) => ({ ...m, markdown: m.markdown + ' ' })));
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(chats.list()).toHaveLength(1);
    expect(chats.get(id).messages.map((m) => m.text)).toEqual(['one', 'two', 'three', 'four']);
  });

  it('keeps both ways a chat went on, when you go back to the first chat', () => {
    const chats = createSavedChats({ dir });
    const at = (c) => 'https://chat.deepseek.com/a/chat/s/' + c;
    const say = (c, texts) => {
      chats.tabs([{ key: '1:' + c, tabId: c === 'aaa' ? 1 : 2, site: 'deepseek', url: at(c), title: 'Board', workspace: 'C:\\work' }]);
      chats.update({ key: '1:' + c, chatId: c, reset: true, whole: true, messages: texts.map((t, i) => ({ id: (i % 2 ? 'm' : 'u') + i, role: i % 2 ? 'model' : 'user', markdown: t, done: true })) });
    };
    const texts = (id) => chats.get(id).messages.map((m) => m.text);
    say('aaa', ['one', 'two']);
    const [{ id }] = chats.list();
    chats.carry(id, 2);
    say('bbb', ['three', 'four']);
    expect(texts(id)).toEqual(['one', 'two', 'three', 'four']);
    // Only looking at the first chat: the saved one still goes on in the second.
    say('aaa', ['one', 'two']);
    expect(chats.list()).toMatchObject([{ id, url: at('bbb'), count: 4 }]);
    // Writing there: two chats from here on.
    say('aaa', ['one', 'two', 'other three', 'other four']);
    expect(texts(id)).toEqual(['one', 'two', 'three', 'four']);
    expect(chats.get(id).url).toBe(at('bbb'));
    const other = chats.byUrl('deepseek', at('aaa'));
    expect(other).not.toBe(id);
    expect(chats.byUrl('deepseek', at('bbb'))).toBe(id);
    expect(chats.get(other)).toMatchObject({ url: at('aaa'), cwd: 'C:\\work', task: 'one' });
    expect(texts(other)).toEqual(['one', 'two', 'other three', 'other four']);
    // Both go on by themselves, also after a restart.
    say('bbb', ['three', 'four', 'five']);
    const again = createSavedChats({ dir });
    expect(again.get(id).messages.map((m) => m.text)).toEqual(['one', 'two', 'three', 'four', 'five']);
    expect(again.get(other).messages).toHaveLength(4);
    expect(again.past('deepseek', 'bbb').messages.map((m) => m.text)).toEqual(['one', 'two']);
    expect(again.past('deepseek', 'aaa')).toBeNull();
  });

  it('keeps the rest of a chat when you change an old message in its first part', () => {
    const chats = createSavedChats({ dir });
    const say = (c, list) => {
      chats.tabs([{ key: '1:' + c, tabId: c === 'aaa' ? 1 : 2, site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/' + c, title: 'Board' }]);
      chats.update({ key: '1:' + c, chatId: c, reset: true, whole: true, messages: list.map((t, i) => ({ id: (i % 2 ? 'm' : 'u') + i, role: i % 2 ? 'model' : 'user', markdown: t, done: true })) });
    };
    say('aaa', ['one', 'two']);
    const [{ id }] = chats.list();
    chats.carry(id, 2);
    say('bbb', ['three', 'four']);
    say('aaa', ['changed', 'new two']);
    expect(chats.get(id).messages.map((m) => m.text)).toEqual(['one', 'two', 'three', 'four']);
    expect(chats.get(chats.byUrl('deepseek', 'https://chat.deepseek.com/a/chat/s/aaa')).messages.map((m) => m.text)).toEqual(['changed', 'new two']);
  });

  it('keeps DeepSeek’s own summary without the request for it', () => {
    const store = createSavedChats({ dir });
    store.tabs([tab('abc')]);
    store.update(update('abc', [msg(0, 'Build a board'), msg(1, 'Built.'), msg(2, 'Sum up this chat'), msg(3, 'You wanted a board. It is built.')]));
    const { id } = store.list()[0];
    store.summarize(id, 'You wanted a board. It is built.');
    expect(texts(store, id)).toEqual(['Build a board', 'Built.']);
    expect(texts(createSavedChats({ dir }), id)).toEqual(['Build a board', 'Built.']);
    expect(store.carry(id, null, false)).toContain('## Where it stood, summed up by DeepSeek\n\nYou wanted a board. It is built.');
    // The page still shows them: they stay hidden.
    store.update(update('abc', [msg(0, 'Build a board'), msg(1, 'Built.'), msg(2, 'Sum up this chat'), msg(3, 'You wanted a board. It is built.'), msg(4, 'Next')]));
    expect(texts(store, id)).toEqual(['Build a board', 'Built.', 'Next']);
  });

  it('sums up a long chat within its budget: every request, the commands and the newest messages', () => {
    const list = [];
    for (let i = 0; i < 60; i++) {
      list.push({ n: i * 3, role: 'user', text: 'Request number ' + i + ' ' + 'word '.repeat(20) });
      list.push({ n: i * 3 + 1, role: 'model', text: 'Step.\n\n```powershell\nnpm run step' + i + '\n```\n' + 'answer '.repeat(80) });
      list.push({ n: i * 3 + 2, role: 'user', kind: 'result', text: '### LLM2Shell result\n\n**Status:** x · **Exit code:** ' + (i === 59 ? 1 : 0) + '\n\n' + 'out '.repeat(600) });
    }
    const text = digest({ site: 'deepseek', task: 'A long one', cwd: 'C:\\work', at: 0 }, list, 12000);
    expect(text.length).toBeLessThanOrEqual(12000);
    expect(text).toContain('- Request number 0 ');
    expect(text).toContain('- Request number 59 ');
    expect(text).toMatch(/\(\d+ more left out here\)/);
    expect(text).toContain('- `npm run step59` (failed, exit code 1)');
    expect(text).toContain('- `npm run step58`\n');
    expect(text).toMatch(/## The last messages \(\d+ before them left out\)/);
    expect(text).not.toContain('### LLM2Shell result');
    expect((text.match(/^```/gm) || []).length % 2).toBe(0);
  });

  it('deletes only a chat of its own, and leaves other folders alone', () => {
    const store = createSavedChats({ dir });
    fs.mkdirSync(path.join(dir, 'my-own-folder'));
    store.tabs([tab('abc')]);
    store.update(update('abc', [msg(0, 'One')]));
    const { id } = store.list()[0];
    expect(store.remove('..')).toBe(false);
    expect(store.remove('../' + id)).toBe(false);
    expect(store.remove(id)).toBe(true);
    expect(store.list()).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(['my-own-folder']);
  });
});
