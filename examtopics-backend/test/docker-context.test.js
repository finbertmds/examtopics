const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

// The Render image copies only what .dockerignore re-includes. This test
// follows the relative requires from the container entry point and fails if
// any of them would be left out of the build context.
function dockerIncludes() {
  return fs.readFileSync(path.join(root, '.dockerignore'), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('!'))
    .map((line) => line.slice(1));
}

function included(relative, patterns) {
  return patterns.some((pattern) => {
    if (!pattern.includes('*')) return pattern === relative;
    const [dir, glob] = pattern.split('/');
    return glob === '*.js' && path.dirname(relative) === dir && relative.endsWith('.js');
  });
}

function localModules(entry, seen = new Set()) {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const source = fs.readFileSync(path.join(root, entry), 'utf8');
  for (const match of source.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
    let target = path.normalize(path.join(path.dirname(entry), match[1]));
    if (!target.endsWith('.js') && !target.endsWith('.json')) {
      target = fs.existsSync(path.join(root, `${target}.js`)) ? `${target}.js` : path.join(target, 'index.js');
    }
    localModules(target.split(path.sep).join('/'), seen);
  }
  return seen;
}

test('every module the Docker entry point loads is in the build context', () => {
  const patterns = dockerIncludes();
  const modules = [...localModules('index.js')];
  assert.ok(modules.includes('app.js'));
  const missing = modules.filter((relative) => !included(relative, patterns));
  assert.deepEqual(missing, []);
});
