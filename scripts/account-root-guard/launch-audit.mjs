/** Audits test launches before any can write to the operator's account profile (OW-098 D47). */
import fs from 'node:fs';
import path from 'node:path';
import { lexSource } from '../home-write-lexer.mjs';

const ENTRY = /(?:^|[^\w.-])(?:run-codex\.mjs|runner(?:[/\\]+|['"`]\s*,\s*['"`])(?:launcher|worker)\.mjs|bin(?:[/\\]+|['"`]\s*,\s*['"`])llm-bridge\.mjs)(?![\w.-])/;
const IDENTIFIER = '[A-Za-z_$][\\w$]*';
const METHODS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']);
const CHILD_PROCESS = /^(?:node:)?child_process$/;
const STRING = /^(?:'([^'\\]|\\[\s\S])*'|"([^"\\]|\\[\s\S])*"|`(?:[^`\\$]|\\[\s\S]|\$(?!\{))*`)$/;

function testModules(root) {
  const modules = new Map();
  function visit(directory) {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const location = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(location);
      else if (entry.isFile() && entry.name.endsWith('.mjs')) {
        const file = path.relative(root, location).split(path.sep).join('/');
        const { code, withoutComments: source } = lexSource(fs.readFileSync(location, 'utf8'));
        const imports = staticBindings(code, source, 'import', 'as');
        modules.set(file, { code, source, imports, namesEntry: ENTRY.test(source), exports: new Set() });
      }
    }
  }
  visit(path.join(root, 'tests'));
  return modules;
}

function specifiers(clause, separator) {
  return clause.split(',').map((specifier) => specifier.trim().split(separator))
    .filter(([name]) => name).map(([name, alias]) => [name, alias ?? name]);
}

function staticBindings(code, source, keyword, aliasWord) {
  const text = `(?<![\\w$.])${keyword}(?![\\w$])\\s*(?:(${IDENTIFIER})(?:\\s*,\\s*)?)?`
    + `(?:\\*\\s+as\\s+(${IDENTIFIER})|\\{([^}]*)\\})?(?:\\s+|(?<=\\}))from\\b`;
  const bindings = [];
  for (const match of code.matchAll(new RegExp(text, 'g'))) {
    const target = /^\s*(['"])([^'"\r\n]+)\1/.exec(source.slice(match.index + match[0].length));
    if (!target) continue;
    const [, defaultName, namespace, named] = match;
    const names = named ? specifiers(named, new RegExp(`\\s+${aliasWord}\\s+`)) : [];
    if (defaultName) names.push(['default', defaultName]);
    if (namespace) names.push(['*', namespace]);
    bindings.push({ target: target[2], names });
  }
  return bindings;
}

// Strings and comments are masked by the shared lexer, so their commas cannot split arguments.
function expressionEnd(code, start, stop, source = code) {
  let depth = 0;
  for (let index = start; index < code.length; index += 1) {
    const char = code[index];
    if (depth === 0 && stop.includes(char)) {
      // ASI does not end an initializer before a chained call, index, or operator.
      if (!'\r\n'.includes(char) || !/^[.([`?+*/%&|^<>=-]/.test(source.slice(skipWhitespace(source, index)))) {
        return index;
      }
    }
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
  }
  return code.length;
}

function skipWhitespace(source, index) {
  return index + /^\s*/.exec(source.slice(index))[0].length;
}

function expressions({ code, source }, start, stop, limit = Infinity) {
  const result = [];
  for (let index = start; result.length < limit; ) {
    const first = skipWhitespace(source, index);
    const end = expressionEnd(code, first, stop, source);
    if (first === end) break;
    result.push({ text: source.slice(first, end).trimEnd(), code: code.slice(first, end).trimEnd(), index: first });
    if (code[end] !== ',') break;
    index = end + 1;
  }
  return result;
}

function declarations(module) {
  const { code, source } = module;
  const binding = new RegExp(`(${IDENTIFIER}|\\{[^}]*\\})(?:\\s*(=(?!=|>)))?`, 'y');
  const found = [];
  for (const match of code.matchAll(/\b(const|let|var)\s+/g)) {
    let start = match.index + match[0].length;
    while (start < code.length) {
      binding.lastIndex = skipWhitespace(source, start);
      const local = binding.exec(code);
      if (!local) break;
      const valueStart = local[2] ? skipWhitespace(source, binding.lastIndex) : binding.lastIndex;
      const end = local[2] ? expressionEnd(code, valueStart, ',;\r\n)}]', source) : skipWhitespace(source, valueStart);
      const value = local[2] ? { text: source.slice(valueStart, end).trimEnd(),
        code: code.slice(valueStart, end).trimEnd(), index: valueStart } : null;
      found.push({ kind: match[1], name: local[1], value, index: local.index, declaration: match.index });
      if (code[end] !== ',') break;
      start = end + 1;
    }
  }
  return found;
}

function importedModule(file, target, modules) {
  return target.startsWith('.') ? modules.get(path.posix.join(path.posix.dirname(file), target)) : undefined;
}

function resolveEntryImports(modules) {
  const candidates = [];
  for (const [file, module] of modules) {
    const reexports = staticBindings(module.code, module.source, 'export', 'as');
    if (!module.namesEntry && ![...module.imports, ...reexports]
      .some(({ target }) => importedModule(file, target, modules))) continue;
    module.declarations = declarations(module);
    const exports = Array.from(module.code.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from\b)/g),
      (match) => specifiers(match[1], /\s+as\s+/)).flat();
    for (const { kind, name, declaration } of module.declarations) {
      if (kind === 'const' && /\bexport\s*$/.test(module.code.slice(Math.max(0, declaration - 40), declaration))) {
        exports.push([name, name]);
      }
    }
    const defaultExport = /\bexport\s+default\b/.exec(module.code);
    if (defaultExport) {
      const [value] = expressions(module, defaultExport.index + defaultExport[0].length, ';\r\n', 1);
      if (value) exports.push([value.text, 'default']);
    }
    candidates.push({ file, module, exports, reexports });
  }

  let changed;
  do {
    changed = false;
    for (const { file, module, exports, reexports } of candidates) {
      const entries = new Set();
      for (const { target, names } of module.imports) {
        const imported = importedModule(file, target, modules)?.exports;
        for (const [name, local] of names) {
          if (imported?.has(name)) entries.add(local);
          if (name === '*' && imported) for (const entry of imported) entries.add(`${local}.${entry}`);
        }
      }
      if (entries.size) module.namesEntry = true;
      const constants = module.declarations.filter(({ kind, value }) => kind === 'const' && value);
      for (let pass = 0; pass < constants.length; pass += 1) {
        const before = entries.size;
        for (const { name, value } of constants) {
          if (ENTRY.test(value.text) || entries.has(value.text)) entries.add(name);
        }
        if (entries.size === before) break;
      }
      const before = module.exports.size;
      for (const [local, name] of exports) {
        if (entries.has(local) || ENTRY.test(local)) module.exports.add(name);
      }
      for (const { target, names } of reexports) {
        const imported = importedModule(file, target, modules)?.exports;
        for (const [local, name] of names) if (imported?.has(local)) module.exports.add(name);
      }
      changed ||= before !== module.exports.size;
    }
  } while (changed);
}

function launcherBindings(module) {
  const calls = new Map();
  const namespaces = new Set();
  const imports = module.imports.filter(({ target }) => CHILD_PROCESS.test(target));
  for (const { names } of imports) {
    for (const [name, alias] of names) {
      if (METHODS.has(name)) calls.set(alias, name);
      if (name === 'default' || name === '*') namespaces.add(alias);
    }
  }
  const method = (text) => {
    const [object, member, extra] = text.split(/\s*(?:\?\.|\.)\s*/);
    if (member === undefined) return calls.get(object);
    if (!extra && namespaces.has(object) && METHODS.has(member)) return member;
    return undefined;
  };
  const assignments = new RegExp(`(?<![\\w$.])(${IDENTIFIER})\\s*=(?!=|>)`, 'g');
  const aliases = module.declarations.filter(({ value }) => value);
  for (const match of module.code.matchAll(assignments)) {
    const [value] = expressions(module, match.index + match[0].length, ',;\r\n)}]', 1);
    if (value) aliases.push({ name: match[1], value });
  }
  let before;
  do {
    before = calls.size + namespaces.size;
    for (const { name, value } of aliases) {
      const source = value.text;
      if (namespaces.has(source) || /^(?:(?:await\s+)?import|require)\s*\(\s*(['"])(?:node:)?child_process\1\s*\)$/.test(source)) {
        if (name.startsWith('{')) {
          for (const [member, alias] of specifiers(name.slice(1, -1), /\s*:\s*/)) {
            if (METHODS.has(member)) calls.set(alias, member);
          }
        } else namespaces.add(name);
      }
      const launch = method(source);
      if (launch) calls.set(name, launch);
    }
  } while (before !== calls.size + namespaces.size);
  return method;
}

function isolationCheck(module) {
  const helpers = new Set(['isolatedNodeArgs']);
  for (const { target, names } of module.imports) {
    if (!/(?:^|\/)launch\.mjs$/.test(target)) continue;
    for (const [name, alias] of names) if (name === 'isolatedNodeArgs') helpers.add(alias);
  }
  const direct = (value) => {
    if (!value) return false;
    const match = /^([\w$]+)\s*\(/.exec(value.code);
    return match && helpers.has(match[1])
      && expressionEnd(value.code, match[0].length, ')') === value.code.length - 1;
  };
  const blocks = [];
  const opened = [];
  for (const match of module.code.matchAll(/[{}]/g)) {
    if (match[0] === '{') opened.push(match.index);
    else if (opened.length) blocks.push({ start: opened.pop(), end: match.index });
  }
  const scope = (index) => blocks.find(({ start, end }) => start < index && index < end);
  const parameters = new Map();
  const blockParameters = /\bfunction\s*\*?\s*[\w$]*\s*\(([^()]*)\)\s*\{|(?:\(([^()]*)\)|([\w$]+))\s*=>\s*\{/g;
  for (const match of module.code.matchAll(blockParameters)) {
    const body = match.index + match[0].length - 1;
    const names = (match[1] ?? match[2] ?? match[3]).split(',')
      .map((parameter) => /^\s*(?:\.\.\.)?([\w$]+)(?=\s*(?:=|$))/.exec(parameter)?.[1]);
    parameters.set(body, new Set(names));
  }
  return (value) => {
    if (!value) return false;
    if (direct(value)) return true;
    const declarations = module.declarations.filter(({ name }) => name === value.text)
      .map((declaration) => ({ ...declaration, block: scope(declaration.index) }))
      .filter(({ block }) => !block || (block.start < value.index && value.index < block.end))
      .sort((left, right) => (right.block?.start ?? -1) - (left.block?.start ?? -1));
    const [binding, next] = declarations;
    const sameScope = next && next.block === binding?.block;
    if (binding?.kind !== 'const' || sameScope || !direct(binding.value)) return false;
    const start = binding.block?.start ?? -1;
    return !blocks.some((block) => start <= block.start && block.start < value.index && value.index < block.end
      && parameters.get(block.start)?.has(value.text));
  };
}

function launchSites(file, module, exemption) {
  if (!module.namesEntry || !/\bchild_process\b/.test(module.source)) return [];
  module.declarations ??= declarations(module);
  const method = launcherBindings(module);
  const isolated = isolationCheck(module);
  const sites = [];
  const calls = new RegExp(`(?<![\\w$.])(${IDENTIFIER}(?:\\s*(?:\\?\\.|\\.)\\s*${IDENTIFIER})?)\\s*(?:\\?\\.)?\\s*\\(`, 'g');
  for (const match of module.code.matchAll(calls)) {
    const launch = method(match[1]);
    if (!launch) continue;
    const [command, args, options] = expressions(module, match.index + match[0].length, ',)', 3);
    if (launch !== 'fork' && command && STRING.test(command.text)) continue;
    const node = launch === 'fork' || /^process\s*\.\s*execPath$/.test(command?.code);
    // fork's second argument is passed to the script. Only execArgv can preload the helper.
    const forkOptions = args?.code.startsWith('{') ? args : options;
    if (node && (launch === 'fork' ? isolatedFork(module, forkOptions, isolated) : isolated(args))) continue;
    const line = module.code.slice(0, match.index).split('\n').length;
    const end = exemption ? expressionEnd(module.code, match.index + match[0].length, ')') : -1;
    const exempt = node && exemption?.call === module.source.slice(match.index, end + 1);
    sites.push({ site: { file, line, reason: node ? 'unisolated' : 'unclassified' }, exempt });
  }
  return sites;
}

function isolatedFork(module, options, isolated) {
  if (!options?.code.startsWith('{')) return false;
  for (const property of expressions(module, options.index + 1, ',}').reverse()) {
    const key = /^(?:execArgv|['"]execArgv['"])\s*:\s*/.exec(property.text);
    if (key) {
      const start = key[0].length;
      return isolated({ text: property.text.slice(start), code: property.code.slice(start), index: property.index + start });
    }
    if (/^(?:\.\.\.|\[|(?:get\s+|set\s+)?execArgv\b)/.test(property.text)) return false;
  }
  return false;
}

/** Returns the observed launch sites and any violations of the fixed migration counts. */
export function auditTestLaunches({ repositoryRoot, pending, exemptions = [] }) {
  const modules = testModules(repositoryRoot);
  resolveEntryImports(modules);
  const violations = [];
  const unisolated = [];
  const exemptionsByFile = new Map(exemptions.map((entry) => [entry.file, entry]));
  const files = new Set([...modules.keys(), ...Object.keys(pending), ...exemptionsByFile.keys()]);
  for (const file of [...files].sort()) {
    const module = modules.get(file);
    const exemption = exemptionsByFile.get(file);
    const launches = module ? launchSites(file, module, exemption) : [];
    const sites = launches.map(({ site }) => site);
    unisolated.push(...sites);
    const exemptCount = launches.filter(({ exempt }) => exempt).length;
    const observed = launches.filter(({ exempt }) => !exempt).map(({ site }) => site);
    const hasPending = Object.hasOwn(pending, file);
    const allowed = hasPending ? pending[file] : 0;
    if (exemption && (!module || exemptCount !== exemption.count)) {
      violations.push({ file, line: sites[0]?.line ?? 1,
        reason: `stale exemption entry (${exemptCount} of ${exemption.count} sites match)` });
    }
    if (hasPending && (!module || observed.length < allowed)) {
      violations.push({ file, line: observed[0]?.line ?? 1,
        reason: `stale pending entry (${observed.length} of ${allowed} sites remain)` });
    } else if (observed.length > allowed) {
      violations.push(...observed.slice(allowed));
    }
  }
  return { violations, unisolated };
}
