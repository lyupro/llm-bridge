/** Parses static module requests and literal dynamic imports without linking or evaluating repository code. */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function staticRequests(parsed, file) {
  if (!Array.isArray(parsed.moduleRequests)) {
    throw new Error(`vm.SourceTextModule.moduleRequests is unavailable while parsing ${file}`);
  }
  return parsed.moduleRequests.map((request) => {
    if (typeof request.specifier !== 'string') throw new Error(`Invalid module request in ${file}`);
    return request.specifier;
  });
}

const trivia = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\r\n\u2028\u2029]*)*`;
const escape = String.raw`\\(?:\r\n|[\s\S])`;
const literal = String.raw`'(?:[^'\\\r\n]|${escape})*'|"(?:[^"\\\r\n]|${escape})*"`;
const calls = new RegExp(String.raw`(?<![$\p{ID_Continue}])import${trivia}\(${trivia}(${literal})(?=${trivia}[,)])`, 'gu');

function requests(source, file) {
  const parse = (code) => new vm.SourceTextModule(code, { identifier: file });
  const statics = staticRequests(parse(source), file);
  const dynamics = [];

  function parses(code) {
    try {
      parse(code);
      return true;
    } catch (error) {
      if (error.name !== 'SyntaxError') throw error;
      return false;
    }
  }

  for (const match of source.matchAll(calls)) {
    const before = source.slice(0, match.index);
    const after = source.slice(match.index + 'import'.length);
    // A split keyword breaks a call but leaves import lookalikes in comments and literals parseable.
    if (parses(`${before}im port${after}`)) continue;
    // An expression can replace a dynamic import callee, but cannot replace a property name.
    if (parses(`${before}(import.meta)${after}`)) {
      dynamics.push(...staticRequests(parse(`import ${match[1]};`), file));
    }
  }
  return [statics, dynamics];
}

const { root, files, sources } = JSON.parse(fs.readFileSync(0, 'utf8'));
const graph = {};
const dynamicGraph = {};
const queue = [...files];
for (let index = 0; index < queue.length; index += 1) {
  const file = queue[index];
  if (Object.hasOwn(graph, file)) continue;
  const absolute = path.resolve(root, file);
  const relative = path.relative(root, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Module escapes the repository: ${file}`);
  }
  if (!fs.statSync(absolute).isFile()) throw new Error(`Module target is not a file: ${file}`);
  const [statics, dynamics] = file.endsWith('.mjs') ? requests(fs.readFileSync(absolute, 'utf8'), file) : [[], []];
  graph[file] = statics;
  dynamicGraph[file] = dynamics;
  for (const specifier of graph[file]) {
    if (!specifier.startsWith('.')) continue;
    queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
  }
}
const parsedSources = Object.entries(sources).map(([file, source]) => [file, requests(source, file)]);
const probes = Object.fromEntries(parsedSources.map(([file, [statics]]) => [file, statics]));
const dynamicProbes = Object.fromEntries(parsedSources.map(([file, [, dynamics]]) => [file, dynamics]));
process.stdout.write(JSON.stringify({ graph, probes, dynamicGraph, dynamicProbes }));
