/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Turn a rendered chat message (Gemini's, ChatGPT's or Claude's HTML) back into Markdown, so the
 * LLM2Shell desktop app can show it with its own styling. Handles headings,
 * paragraphs, lists, tables, quotes, links, images, inline code, and code
 * blocks with their language label. Buttons, icons, screen-reader labels and
 * LLM2Shell's own toolbars are skipped.
 */
(function (root) {
  // Generated images and interactive previews are sent to the app as files
  // instead of as Markdown, so their widgets are skipped here.
  var SKIP_TAGS = /^(BUTTON|SVG|MAT-ICON|STYLE|SCRIPT|TEMPLATE|NOSCRIPT|GEM-ICON-BUTTON|MESSAGE-ACTIONS|MAT-MENU|SOURCES-LIST|SOURCE-FOOTNOTE|GENERATED-IMAGE|IMMERSIVE-ENTRY-CHIP|IFRAME)$/;
  var BLOCK_SELECTOR = 'p,pre,ul,ol,table,h1,h2,h3,h4,h5,h6,blockquote,hr,code-block,div,section,li';

  function skip(el) {
    if (SKIP_TAGS.test(el.tagName)) return true;
    if (el.hasAttribute('hidden') || el.getAttribute('data-awt-toolbar') === '1') return true;
    // ChatGPT marks its code-block headers and action bars as not content.
    if (el.getAttribute('data-markdown-copy') === 'exclude' || el.hasAttribute('data-conversation-role')) return true;
    // Claude marks text a reader skips (the "Claude responded" heading, a
    // code block's language label) as left out of find.
    if (el.hasAttribute('data-find-omitted')) return true;
    var cls = typeof el.className === 'string' ? el.className : '';
    return /\b(cdk-visually-hidden|screen-reader|visually-hidden|code-block-decoration|awt-toolbar|sr-only)\b/.test(cls);
  }

  function fence(code, lang) {
    var runs = String(code).match(/`{3,}/g) || [];
    var size = 3;
    for (var i = 0; i < runs.length; i++) size = Math.max(size, runs[i].length + 1);
    var marks = new Array(size + 1).join('`');
    return marks + (lang || '') + '\n' + String(code).replace(/\n+$/, '') + '\n' + marks;
  }

  function codeLang(el) {
    // The label span, not the whole header: it also holds the copy button.
    var label = el.querySelector && (el.querySelector('.code-block-decoration > span') || el.querySelector('.code-block-decoration span'));
    var text = label ? (label.textContent || '').trim() : '';
    if (text && text.length < 24 && text.indexOf('\n') === -1) return text.toLowerCase().replace(/\s+/g, '');
    var code = el.querySelector ? el.querySelector('code') : null;
    // ChatGPT: <code data-code-language="python">.
    var attr = code && (code.getAttribute('data-code-language') || code.getAttribute('data-language'));
    if (attr && /^[\w+#-]{1,24}$/.test(attr)) return attr.toLowerCase();
    var cls = code && typeof code.className === 'string' ? code.className : '';
    var match = cls.match(/(?:language|lang)-([\w+#-]+)/);
    return match ? match[1].toLowerCase() : '';
  }

  function codeText(el) {
    var code = el.tagName === 'PRE' ? (el.querySelector('code') || el) : (el.querySelector('pre code') || el.querySelector('pre') || el);
    return code.textContent || '';
  }

  // ChatGPT (2026): <div data-code-block> with a header label ("powershell"),
  // and the code either in <pre><code> or, for runnable languages, in an
  // editor whose lines are <div>s. The wrapper holds the exact code.
  function chatgptCode(el) {
    var holder = el.closest && el.closest('[data-chatgpt-copy-code]');
    if (holder) return holder.getAttribute('data-chatgpt-copy-code');
    var pre = el.querySelector('pre');
    if (pre) return codeText(pre);
    var editor = el.querySelector('[data-language]');
    if (!editor) return '';
    var lines = editor.children.length ? Array.prototype.map.call(editor.children, function (l) { return l.textContent || ''; }) : [editor.textContent || ''];
    return lines.join('\n');
  }

  function chatgptLang(el) {
    var editor = el.querySelector('[data-language]');
    if (editor) return editor.getAttribute('data-language').toLowerCase();
    var head = el.querySelector('[data-markdown-copy="exclude"]');
    if (head) {
      for (var i = 0; i < head.children.length; i++) {
        var t = (head.children[i].textContent || '').trim();
        if (t && t.length < 24 && !head.children[i].querySelector('button')) return t.toLowerCase().replace(/\s+/g, '');
      }
    }
    return codeLang(el);
  }

  // The language of a Claude code block ("" when unnamed), or null when the
  // element is not one.
  function claudeCodeLang(el) {
    if (el.getAttribute('role') !== 'group' || !el.querySelector('pre')) return null;
    var match = /^\s*(.*?)\s*code\s*$/i.exec(el.getAttribute('aria-label') || '');
    if (!match) return null;
    return /^[\w+#.-]{1,24}$/.test(match[1]) ? match[1].toLowerCase() : '';
  }

  // ---------------------------------------------------------------- inline
  function inline(node) {
    if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, ' ');
    if (node.nodeType !== 1 || skip(node)) return '';
    var tag = node.tagName;
    if (tag === 'BR') return '\n';
    if (tag === 'IMG') {
      var src = node.getAttribute('src') || '';
      return /^(https?:|data:image\/)/.test(src) ? '![' + (node.getAttribute('alt') || 'image') + '](' + src + ')' : '';
    }
    var inner = '';
    for (var i = 0; i < node.childNodes.length; i++) inner += inline(node.childNodes[i]);
    if (tag === 'CODE') {
      var text = node.textContent || '';
      var tick = /`/.test(text) ? '``' : '`';
      return text.trim() ? tick + (tick.length > 1 ? ' ' + text + ' ' : text) + tick : '';
    }
    if (!inner.trim()) return inner;
    if (tag === 'STRONG' || tag === 'B') return wrap(inner, '**');
    if (tag === 'EM' || tag === 'I') return wrap(inner, '*');
    if (tag === 'DEL' || tag === 'S') return wrap(inner, '~~');
    if (tag === 'A') {
      var href = node.getAttribute('href') || '';
      return /^https?:/.test(href) ? '[' + inner.trim() + '](' + href + ')' : inner;
    }
    return inner;
  }

  // Keep the spaces outside the markers: "** bold**" would not render.
  function wrap(text, mark) {
    var lead = text.match(/^\s*/)[0];
    var trail = text.match(/\s*$/)[0];
    return lead + mark + text.trim() + mark + trail;
  }

  // ----------------------------------------------------------------- block
  function blocks(el) {
    var out = [];
    var line = '';
    function flush() {
      var text = line.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
      if (text) out.push(text);
      line = '';
    }
    for (var i = 0; i < el.childNodes.length; i++) {
      var node = el.childNodes[i];
      if (node.nodeType === 3) { line += node.nodeValue.replace(/\s+/g, ' '); continue; }
      if (node.nodeType !== 1 || skip(node)) continue;
      var tag = node.tagName;
      var md = block(node, tag);
      if (md === null) { line += inline(node); continue; }
      flush();
      if (md) out.push(md);
    }
    flush();
    return out.join('\n\n');
  }

  // Markdown for a block element, or null when it is inline content.
  function block(node, tag) {
    var heading = /^H([1-6])$/.exec(tag);
    if (heading) return new Array(Number(heading[1]) + 1).join('#') + ' ' + inline(node).trim();
    if (tag === 'P') return blocks(node);
    if (tag === 'PRE' || tag === 'CODE-BLOCK') return fence(codeText(node), codeLang(node));
    if (node.hasAttribute('data-code-block')) return fence(chatgptCode(node), chatgptLang(node));
    // Claude (2026): <div role="group" aria-label="powershell code"> around the <pre>.
    var claudeLang = claudeCodeLang(node);
    if (claudeLang !== null) return fence(codeText(node), claudeLang);
    // DeepSeek (2026): <div class="md-code-block"> with a banner (language,
    // Copy, Download) above the <pre>.
    if (node.classList && node.classList.contains('md-code-block') && node.querySelector('pre')) {
      var dsLabel = node.querySelector('.md-code-block-banner span');
      var dsLang = dsLabel ? (dsLabel.textContent || '').trim() : '';
      return fence(codeText(node.querySelector('pre')), /^[\w+#.-]{1,24}$/.test(dsLang) ? dsLang.toLowerCase() : '');
    }
    if (tag === 'HR') return '---';
    if (tag === 'UL' || tag === 'OL') return list(node, tag === 'OL');
    if (tag === 'TABLE') return table(node);
    if (tag === 'BLOCKQUOTE') return blocks(node).split('\n').map(function (l) { return '> ' + l; }).join('\n');
    if (tag === 'LI') return blocks(node);
    // Containers (div, section, custom elements): blocks if they hold any.
    if (node.querySelector && node.querySelector(BLOCK_SELECTOR)) return blocks(node);
    if (/^(DIV|SECTION|ARTICLE|HEADER|FOOTER|FIGURE)$/.test(tag)) return blocks(node);
    return null;
  }

  function list(node, ordered) {
    var items = [];
    var n = Number(node.getAttribute('start')) || 1;
    for (var i = 0; i < node.children.length; i++) {
      var li = node.children[i];
      if (li.tagName !== 'LI' || skip(li)) continue;
      var marker = ordered ? (n++) + '. ' : '- ';
      var pad = new Array(marker.length + 1).join(' ');
      var body = blocks(li).replace(/\n\n+/g, '\n');
      items.push(marker + body.split('\n').join('\n' + pad));
    }
    return items.join('\n');
  }

  function table(node) {
    var rows = [];
    var trs = node.querySelectorAll('tr');
    for (var i = 0; i < trs.length; i++) {
      var cells = [];
      for (var j = 0; j < trs[i].children.length; j++) {
        var cell = trs[i].children[j];
        if (cell.tagName === 'TD' || cell.tagName === 'TH') cells.push(inline(cell).trim().replace(/\|/g, '\\|').replace(/\n/g, ' '));
      }
      if (cells.length) rows.push('| ' + cells.join(' | ') + ' |');
      if (i === 0 && cells.length) rows.push('|' + cells.map(function () { return ' --- '; }).join('|') + '|');
    }
    return rows.join('\n');
  }

  function toMarkdown(el) {
    if (!el) return '';
    return blocks(el).replace(/\n{3,}/g, '\n\n').trim();
  }

  root.LLM2ShellToMarkdown = toMarkdown;
  if (typeof module !== 'undefined' && module.exports) module.exports = toMarkdown;
})(typeof window !== 'undefined' ? window : globalThis);
