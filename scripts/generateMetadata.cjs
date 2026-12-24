const { writeFileSync, mkdirSync } = require('fs');
const { execFileSync } = require('child_process');
const path = require('path');

const git = (...args) =>
  execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim();

const gitOr = (fallback, ...args) => {
  try {
    return git(...args) || fallback;
  } catch {
    return fallback;
  }
};

const channelArg =
  process.argv
    .find((arg) => arg.startsWith('--channel='))
    ?.replace('--channel=', '') || 'stable';
const refArg =
  process.argv.find((arg) => arg.startsWith('--ref='))?.replace('--ref=', '') ||
  null;
const commitArg =
  process.argv
    .find((arg) => arg.startsWith('--commit='))
    ?.replace('--commit=', '') || null;

const isNightly = channelArg === 'nightly';
const isDev = channelArg === 'dev';

// Get the version from package.json
let { version, description } = require('../package.json');

const buildTime = new Date().toISOString();

let tag;
if (isDev && refArg) {
  tag = refArg;
} else if (isNightly) {
  tag = gitOr(
    `v${version}-nightly`,
    'describe',
    '--tags',
    '--abbrev=0',
    '--match',
    '[0-9]*-nightly'
  );
} else {
  tag =
    gitOr('', 'tag', '--list', 'v[0-9]*', '--sort=-version:refname').split(
      '\n'
    )[0] || `v${version}`;
}

// Get the current Git commit hash
let commitHash;
if (commitArg) {
  // Use at most 8 chars to match short hash length from git
  commitHash = commitArg.substring(0, 8);
} else {
  commitHash = gitOr('unknown', 'rev-parse', '--short', 'HEAD');
}
let commitTime = buildTime;
try {
  commitTime = new Date(
    git('log', '-1', '--format=%cd', '--date=iso')
  ).toISOString();
} catch {
  // Git metadata is unavailable in some Docker build contexts.
}

// Create the version info object
const versionInfo = {
  version,
  description,
  tag,
  channel: channelArg,
  commitHash,
  buildTime,
  commitTime,
};

// Write the version info to a file
const outputPath = path.resolve(__dirname, '../resources/metadata.json');
const outputDir = path.dirname(outputPath);
// Ensure the output directory exists
mkdirSync(outputDir, { recursive: true });
// Write the version info to a JSON file
const jsonContent = JSON.stringify(versionInfo, null, 2);
writeFileSync(outputPath, jsonContent, 'utf8');
// Write the version info to a TypeScript file
console.log('Version info generated:', versionInfo);
