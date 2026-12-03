/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * A small Markdown renderer for the desktop app. Input comes from Gemini, so
 * every piece of text is HTML-escaped; links must be http(s) and open in the
 * default browser; images must be https or data:image. Code blocks get a
 * header with the language, COPY, and RUN for shell languages.
 */
(function (root) {
  'use strict';

  var SHELL = /^(bash|sh|zsh|shell|powershell|pwsh|ps1|cmd|bat|batch|console|terminal|shellscript)$/i;
  var FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
  var LIST = /^( *)([-*+]|\d{1,9}[.)])( +|$)/;
  var TABLE_RULE = /^ *\|? *:?-{2,}:? *(\| *:?-{2,}:? *)*\|? *$/;

  function esc(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function safeImage(src) {
    return /^https:\/\//i.test(src) || /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src);
  }

  // ---------------------------------------------------------------- inline
  function inline(text) {
    var slots = [];
    function hold(html) { slots.push(html); return '\u0000' + (slots.length - 1) + '\u0000'; }
    var s = String(text);
    // Code spans first, so nothing inside them is formatted.
    s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, function (_, ticks, code) {
      if (/^ .* $/.test(code)) code = code.slice(1, -1);
      return hold('<code>' + esc(code) + '</code>');
    });
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, function (all, alt, src) {
      return safeImage(src) ? hold('<img alt="' + esc(alt) + '" src="' + esc(src) + '" loading="lazy">') : all;
    });
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, function (_, label, href) {
      return hold('<a href="' + esc(href) + '" data-external>' + inlineFormat(esc(label)) + '</a>');
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g, function (_, lead, url) {
      return lead + hold('<a href="' + esc(url) + '" data-external>' + esc(url) + '</a>');
    });
    s = inlineFormat(esc(s));
    return s.replace(/\u0000(\d+)\u0000/g, function (_, n) { return slots[Number(n)]; });
  }

  function inlineFormat(s) {
    return s
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
      .replace(/__(?=\S)([\s\S]*?\S)__/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>')
      .replace(/\n/g, '<br>');
  }

  // ----------------------------------------------------------------- block
  var ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/></svg>';
  var ICON_RUN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg>';
  var ICON_EXPAND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';
  var TICKER_LINES = 60;

  // Shell blocks are one quiet line: the command in gray, fading out toward
  // icon buttons for copy, run and expand. While the reply is written or the
  // command runs, the app steps through its lines with a ripple of light.
  function shellBlock(code, label) {
    var lines = code.split('\n').filter(function (line) { return line.trim(); });
    if (!lines.length) lines = [''];
    var shown = lines.slice(0, TICKER_LINES).map(function (line) {
      return '<span class="shell-line">' + esc(line) + '</span>';
    }).join('');
    var count = lines.length;
    return '<div class="code shell" data-lang="' + esc(label) + '" data-lines="' + count + '">' +
      '<div class="shell-row"><span class="shell-lang">' + esc(label) + '</span><div class="shell-ticker" title="' + esc(label) + '"><div class="shell-lines">' + shown + '</div></div>' +
      '<span class="code-actions">' +
      '<button type="button" class="ico" data-action="copy" title="Copy" aria-label="Copy">' + ICON_COPY + '</button>' +
      '<button type="button" class="ico run" data-action="run" title="Run in this session\'s terminal" aria-label="Run">' + ICON_RUN + '</button>' +
      '<button type="button" class="ico expand" data-action="expand" aria-expanded="false" title="Show the whole command' +
      (count > 1 ? ' (' + count + ' lines)' : '') + '" aria-label="Show the whole command">' + ICON_EXPAND + '</button>' +
      '</span></div><pre><code>' + esc(code) + '</code></pre></div>';
  }

  function codeBlock(code, lang) {
    var label = (lang || 'text').toLowerCase();
    if (SHELL.test(label)) return shellBlock(code, label);
    return '<div class="code" data-lang="' + esc(label) + '"><div class="code-head"><span class="code-lang">' +
      esc(label) + '</span><span class="code-actions"><button type="button" data-action="copy">COPY</button>' +
      '</span></div><pre><code>' + esc(code) + '</code></pre></div>';
  }

  function indentOf(line) { return line.match(/^ */)[0].length; }

  function startsBlock(line, next) {
    return FENCE.test(line) || /^ {0,3}#{1,6}\s/.test(line) || /^ {0,3}>/.test(line) || LIST.test(line) ||
      /^ {0,3}([-*_])( *\1){2,} *$/.test(line) || (line.indexOf('|') !== -1 && next !== undefined && TABLE_RULE.test(next));
  }

  function splitRow(line) {
    var cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/);
    return cells.map(function (cell) { return cell.trim().replace(/\\\|/g, '|'); });
  }

  function parseList(lines, i) {
    var first = lines[i].match(LIST);
    var indent = first[1].length;
    var ordered = /\d/.test(first[2]);
    var start = ordered ? parseInt(first[2], 10) : 1;
    var items = [];
    var loose = false;
    while (i < lines.length) {
      var m = lines[i].match(LIST);
      if (!m || m[1].length !== indent || /\d/.test(m[2]) !== ordered) break;
      var width = m[0].length;
      var content = [lines[i].slice(width)];
      i++;
      while (i < lines.length) {
        var line = lines[i];
        if (!line.trim()) {
          var next = lines[i + 1];
          if (next !== undefined && next.trim() && indentOf(next) > indent) { content.push(''); loose = true; i++; continue; }
          break;
        }
        var lm = line.match(LIST);
        if (lm && lm[1].length <= indent) break;
        if (!lm && indentOf(line) <= indent) break;
        content.push(line.slice(Math.min(indentOf(line), width)));
        i++;
      }
      items.push(content.join('\n'));
      if (i < lines.length && !lines[i].trim()) {
        var after = lines[i + 1];
        var am = after && after.match(LIST);
        if (am && am[1].length === indent) { loose = true; i++; }
      }
    }
    var html = items.map(function (item) {
      var body = render(item);
      if (!loose) body = body.replace(/^<p>([\s\S]*?)<\/p>/, '$1');
      return '<li>' + body + '</li>';
    }).join('');
    var tag = ordered ? 'ol' : 'ul';
    return { html: '<' + tag + (ordered && start !== 1 ? ' start="' + start + '"' : '') + '>' + html + '</' + tag + '>', next: i };
  }

  function render(markdown) {
    var lines = String(markdown || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
    var out = [];
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (!line.trim()) { i++; continue; }

      var fence = line.match(FENCE);
      if (fence) {
        var marker = fence[1];
        var code = [];
        i++;
        while (i < lines.length && !(lines[i].trim().indexOf(marker) === 0 && /^[`~]+$/.test(lines[i].trim()) && lines[i].trim().length >= marker.length)) {
          code.push(lines[i]);
          i++;
        }
        i++; // closing fence (or end)
        out.push(codeBlock(code.join('\n'), fence[2]));
        continue;
      }

      var heading = line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (heading) {
        var level = heading[1].length;
        out.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>');
        i++;
        continue;
      }

      if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) { out.push('<hr>'); i++; continue; }

      if (/^ {0,3}>/.test(line)) {
        var quote = [];
        while (i < lines.length && /^ {0,3}>/.test(lines[i])) { quote.push(lines[i].replace(/^ {0,3}> ?/, '')); i++; }
        out.push('<blockquote>' + render(quote.join('\n')) + '</blockquote>');
        continue;
      }

      if (line.indexOf('|') !== -1 && lines[i + 1] !== undefined && TABLE_RULE.test(lines[i + 1])) {
        var head = splitRow(line);
        var rows = [];
        i += 2;
        while (i < lines.length && lines[i].indexOf('|') !== -1 && lines[i].trim()) { rows.push(splitRow(lines[i])); i++; }
        out.push('<div class="table"><table><thead><tr>' + head.map(function (c) { return '<th>' + inline(c) + '</th>'; }).join('') +
          '</tr></thead><tbody>' + rows.map(function (r) {
          return '<tr>' + r.map(function (c) { return '<td>' + inline(c) + '</td>'; }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>');
        continue;
      }

      if (LIST.test(line)) {
        var list = parseList(lines, i);
        out.push(list.html);
        i = list.next;
        continue;
      }

      var para = [line.trim()];
      i++;
      while (i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1])) { para.push(lines[i].trim()); i++; }
      out.push('<p>' + inline(para.join('\n')) + '</p>');
    }
    return out.join('');
  }

  var api = { render: render, inline: inline, escape: esc, isShell: function (lang) { return SHELL.test(lang || ''); } };
  root.LLM2ShellMarkdown = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
