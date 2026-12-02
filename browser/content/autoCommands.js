(function (root) {
  'use strict';

  var commands = new Map([
    ['pwd', ['/bin/pwd', []]],
    ['date', ['/bin/date', []]],
    ['uname', ['/usr/bin/uname', []]]
  ]);

  function getLiteralPrint(line) {
    var program = /^(echo|printf)(?=[ \t]|$)/.exec(line);
    if (!program || line.includes('\0')) return undefined;

    // Read a small grammar of literal shell words. Bare metacharacters and
    // expansions are refused, and the result is always passed as argv.
    var word = /[ \t]+(?:'([^'\r\n]*)'|"((?:[^"\\$\x60\r\n]|\\[nt"\\$\x60])*)"|([A-Za-z0-9_.,+@/:=%-]+))/y;
    var args = [];
    word.lastIndex = program[0].length;
    while (word.lastIndex < line.length) {
      var match = word.exec(line);
      if (!match) return undefined;
      var value = match[1] ?? match[2]?.replace(/\\(["\\$\x60])/g, '$1') ?? match[3];
      args.push(value);
    }

    if (program[1] === 'echo') {
      var format = args[0] === '-n' ? '%s' : '%s\\n';
      if (format === '%s') args.shift();
      if (/^-[nEe]+$/.test(args[0])) return undefined;
      return ['/usr/bin/printf', [format, args.join(' ')]];
    }

    var printfFormat = args.shift();
    if (printfFormat === '%s' || printfFormat === '%s\\n') {
      return ['/usr/bin/printf', [printfFormat, ...args]];
    }
    if (printfFormat == null || args.length || !/^(?:[^%\\]|\\[nt\\])*$/.test(printfFormat)) {
      return undefined;
    }
    var escapes = { n: '\n', t: '\t', '\\': '\\' };
    var text = printfFormat.replace(/\\([nt\\])/g, (_, character) => escapes[character]);
    return ['/usr/bin/printf', ['%s', text]];
  }

  function getAutoCommand(command) {
    if (typeof command !== 'string') return undefined;
    var line = command.trim();
    if (/^ls(?:[ \t]+-[aAhl]+)*$/.test(line)) {
      return ['/bin/ls', line.split(/[ \t]+/).slice(1)];
    }
    return commands.get(line) || getLiteralPrint(line);
  }

  if (typeof module === 'object' && module.exports) module.exports = getAutoCommand;
  else root.LLM2ShellAutoCommand = getAutoCommand;
})(typeof window === 'undefined' ? null : window);
