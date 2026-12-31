// A linked node_modules can point at a checkout with a different Electron.
// Fail before electron-builder fetches or bundles the wrong runtime.
const pkg = require('../package.json');
const lock = require('../package-lock.json');
for (const name of ['electron', 'electron-builder', 'vosk-browser']) {
  const expected = lock.packages['node_modules/' + name]?.version;
  const installed = require('../node_modules/' + name + '/package.json').version;
  if (installed !== expected || (name === 'electron' && pkg.devDependencies.electron !== expected)) {
    throw new Error(`Expected ${name} ${expected} from package-lock.json, found ${installed}. Build in a clean checkout with its own npm ci installation.`);
  }
}
