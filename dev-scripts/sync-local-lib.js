'use strict';

/**
 * sync-local-lib.js
 *
 * Copies the source files from the local JavahOn library workspace into
 * node_modules/java-hon without modifying package.json or package-lock.json.
 * This allows local development without using npm link (which can cause
 * module resolution issues).
 *
 * Usage (via npm scripts):
 *   npm run debug:local    - sync + homey app run
 *   npm run debug:github   - npm install + homey app run (uses the GitHub version)
 *
 * @module dev-scripts/sync-local-lib
 */

const fs = require('fs');
const path = require('path');

// Configuration

/**
 * Absolute path to the local JavahOn workspace.
 * Optional override: if left as 'YOUR_LOCAL_PATH_TO_JAVAHON', the script checks
 * process.env.JAVAHON_LOCAL_PATH and common sibling workspace paths automatically.
 * Example: 'D:\\Workspace\\VSCode\\JavahOn'
 */
const LOCAL_LIB_SRC = 'YOUR_LOCAL_PATH_TO_JAVAHON';

/** Placeholder value indicating LOCAL_LIB_SRC has not been manually overridden */
const LOCAL_LIB_PLACEHOLDER = 'YOUR_LOCAL_PATH_TO_JAVAHON';

/** Absolute path to the java-hon folder inside node_modules */
const LOCAL_LIB_DEST = path.resolve(__dirname, '..', 'node_modules', 'java-hon');

/**
 * Files and directories to copy from the source workspace.
 * node_modules is intentionally excluded - we rely on the already-installed
 * dependencies in the Homey app's own node_modules.
 */
const ITEMS_TO_COPY = [
  'lib',
  'index.js',
  'package.json',
];

// Helpers

/**
 * Resolves the local JavahOn source directory using an environment variable,
 * manual configuration constant, or sibling workspace auto-detection.
 * @private
 * @returns {string} Resolved path to the local JavahOn workspace, or placeholder if not found
 * @example
 * const srcPath = _resolveLocalLibSrc();
 * // Returns e.g. 'D:\\Workspace\\VSCode\\JavahOn'
 */
function _resolveLocalLibSrc() {
  const envPath = process.env.JAVAHON_LOCAL_PATH && process.env.JAVAHON_LOCAL_PATH.trim();
  if (envPath) {
    return path.resolve(envPath);
  }

  if (LOCAL_LIB_SRC && LOCAL_LIB_SRC !== LOCAL_LIB_PLACEHOLDER) {
    return path.resolve(LOCAL_LIB_SRC);
  }

  const candidates = [
    path.resolve(__dirname, '..', '..', 'JavahOn'),
    path.resolve(__dirname, '..', '..', '..', 'VSCode', 'JavahOn'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
  }

  return LOCAL_LIB_SRC;
}

/**
 * Recursively copies a directory from src to dest.
 * @private
 * @param {string} src - Source directory path
 * @param {string} dest - Destination directory path
 * @returns {void}
 * @example
 * _copyDir('/path/to/JavahOn/lib', '/path/to/node_modules/java-hon/lib');
 */
function _copyDir(src, dest) {
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      _copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Copies a single item (file or directory) from srcRoot to LOCAL_LIB_DEST.
 * @private
 * @param {string} srcRoot - Resolved root path of the local JavahOn workspace
 * @param {string} name - The name of the item to copy (relative to srcRoot)
 * @returns {void}
 * @example
 * _copyItem('D:\\Workspace\\VSCode\\JavahOn', 'lib');
 */
function _copyItem(srcRoot, name) {
  const srcPath = path.join(srcRoot, name);
  const destPath = path.join(LOCAL_LIB_DEST, name);

  if (!fs.existsSync(srcPath)) {
    console.warn('  Warning - Source not found, skipping: ' + srcPath);
    return;
  }

  const stat = fs.statSync(srcPath);
  if (stat.isDirectory()) {
    _copyDir(srcPath, destPath);
  } else {
    const destDir = path.dirname(destPath);
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }
    fs.copyFileSync(srcPath, destPath);
  }

  console.log('  OK  ' + name);
}

// Main

const resolvedLibSrc = _resolveLocalLibSrc();

console.log('');
console.log('sync-local-lib - Syncing local JavahOn -> node_modules/java-hon');
console.log('   Source : ' + resolvedLibSrc);
console.log('   Dest   : ' + LOCAL_LIB_DEST);
console.log('');

if (resolvedLibSrc === LOCAL_LIB_PLACEHOLDER || !fs.existsSync(resolvedLibSrc)) {
  console.error('\x1b[31m%s\x1b[0m', '❌ ERROR: Local JavahOn source path not found or not configured.');
  console.error('\x1b[31m%s\x1b[0m', '   To fix this and use local development:');
  console.error('\x1b[31m%s\x1b[0m', '   1. Set the JAVAHON_LOCAL_PATH environment variable, OR');
  console.error('\x1b[31m%s\x1b[0m', '   2. Open dev-scripts/sync-local-lib.js and update LOCAL_LIB_SRC to the absolute path of your local JavahOn folder.');
  console.error('\x1b[31m%s\x1b[0m', '   Otherwise, run "npm run debug:github" to run using the GitHub version.');
  console.log('');
  process.exit(1);
}

if (!fs.existsSync(LOCAL_LIB_DEST)) {
  console.error('ERROR: node_modules/java-hon not found at: ' + LOCAL_LIB_DEST);
  console.error('Run "npm run debug:github" first to install the original package, then retry.');
  process.exit(1);
}

for (const item of ITEMS_TO_COPY) {
  _copyItem(resolvedLibSrc, item);
}

console.log('');
console.log('Sync complete - starting Homey app...');
console.log('');

