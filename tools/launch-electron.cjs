const fs = require('node:fs');
const path = require('node:path');

if (process.platform === 'win32' && process.env.LOCALAPPDATA && !process.env.ELECTRON_OVERRIDE_DIST_PATH) {
  const { version } = require('electron/package.json');
  const runtime = path.join(process.env.LOCALAPPDATA, 'Programs', 'ShengongShenyou', 'dev-runtime', version);
  if (fs.existsSync(path.join(runtime, 'electron.exe'))) {
    process.env.ELECTRON_OVERRIDE_DIST_PATH = runtime;
  }
}

require('electron/cli.js');
