// @vitest-environment jsdom
const md = require('../desktop/renderer/markdown');
const toMarkdown = require('../browser/content/markdown');

describe('desktop Markdown renderer', () => {
  it('escapes HTML everywhere, including inside code', () => {
    const html = md.render('<img src=x onerror=alert(1)> **<b>bold</b>** `<script>`\n\n```html\n<script>alert(1)</script>\n```');
    expect(html).not.toMatch(/<img src=x|<script>|<b>/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<strong>&lt;b&gt;bold&lt;/b&gt;</strong>');
    expect(html).toContain('<code>&lt;script&gt;</code>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('allows only http(s) links and https or data images', () => {
    const html = md.render('[ok](https://example.com/a?b=1&c=2) [bad](javascript:alert(1)) ![pic](https://example.com/p.png) ![no](file:///C:/x.png) see https://example.org/x.');
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2" data-external>ok</a>');
    expect(html).not.toContain('javascript:alert(1)"');
    expect(html).toContain('<img alt="pic" src="https://example.com/p.png" loading="lazy">');
    expect(html).not.toContain('src="file:');
    expect(html).toContain('<a href="https://example.org/x" data-external>https://example.org/x</a>.');
  });

  it('renders code blocks with COPY, and RUN only for shell languages', () => {
    const shell = md.render('```powershell\nGet-ChildItem\n```');
    expect(shell).toContain('data-lang="powershell"');
    expect(shell).toContain('data-action="run"');
    const js = md.render('```js\nconsole.log(1)\n```');
    expect(js).toContain('data-action="copy"');
    expect(js).not.toContain('data-action="run"');
    // A longer fence can hold a shorter one.
    const nested = md.render('````md\n```bash\nls\n```\n````');
    expect(nested).toContain('```bash\nls\n```');
  });

  it('renders headings, nested lists, tables, quotes, and rules', () => {
    const html = md.render([
      '## Title', '', '1. one', '   - inner', '2. two', '', '| a | b |', '| --- | --- |', '| 1 | x \\| y |', '', '> quoted *text*', '', '---', '', 'line one', 'line two'
    ].join('\n'));
    expect(html).toContain('<h2>Title</h2>');
    expect(html).toContain('<ol><li>one<ul><li>inner</li></ul></li><li>two</li></ol>');
    expect(html).toContain('<th>a</th><th>b</th>');
    expect(html).toContain('<td>x | y</td>');
    expect(html).toContain('<blockquote><p>quoted <em>text</em></p></blockquote>');
    expect(html).toContain('<hr>');
    expect(html).toContain('<p>line one<br>line two</p>');
  });

  it('round-trips the content script’s Markdown back into the same structure', () => {
    document.body.innerHTML = '<div id="m"><h3>Plan</h3><p>Use <code>npm</code> and <a href="https://npmjs.com">npm</a>.</p>' +
      '<ol><li>Install</li><li>Test<ul><li>unit</li></ul></li></ol>' +
      '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>' +
      '<pre><code class="language-bash">npm test</code></pre></div>';
    const markdown = toMarkdown(document.getElementById('m'));
    const html = md.render(markdown);
    expect(html).toContain('<h3>Plan</h3>');
    expect(html).toContain('<code>npm</code>');
    expect(html).toContain('<a href="https://npmjs.com" data-external>npm</a>');
    expect(html).toContain('<ol><li>Install</li><li>Test<ul><li>unit</li></ul></li></ol>');
    expect(html).toContain('<th>A</th>');
    expect(html).toContain('data-lang="bash"');
  });
});
