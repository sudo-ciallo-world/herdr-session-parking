'use strict';

const childProcess = require('node:child_process');
const originalSpawn = childProcess.spawn;

// The normal launcher applies its release-specific patches before calling us.
childProcess.spawn = function (file, args, options) {
  if (/[\\/]codex\.js$/i.test(process.argv[1] || '') &&
      /[\\/]codex\.exe$/i.test(file)) {
    process.stdout.write('HERDR_CODEX_EXECUTABLE=' + JSON.stringify(file) + '\n');
    process.exit(0);
  }
  return originalSpawn.call(this, file, args, options);
};
require('node:module').syncBuiltinESMExports();
