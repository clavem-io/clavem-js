// The checks of the release workflow: the tag is the version of package.json, installing the package runs nothing and
// brings nothing else, and it holds only what belongs in it. A published version can never be replaced, so all of it is
// checked before npm sees anything.
//
//   node scripts/check-release.mjs <tag> [output of npm pack --json]
import { readFileSync } from 'node:fs';

const ALLOWED = [/^(package\.json|README\.md|LICENSE|CHANGELOG\.md)$/, /^dist\/(esm|cjs)\/[\w-]+(\.d\.ts|\.js)$/, /^dist\/cjs\/package\.json$/];
const REQUIRED = ['package.json', 'README.md', 'LICENSE', 'dist/esm/index.js', 'dist/esm/index.d.ts'];
const NO_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'publishConfig'];
const NO_SCRIPTS = ['preinstall', 'install', 'postinstall'];

function fail(message) {
  console.error(`check-release: ${message}`);
  process.exit(1);
}

const [tag, packList] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const { version } = manifest;
if (tag !== `v${version}`) fail(`the tag "${tag}" does not match version ${version} of package.json`);
const unwanted = [...NO_FIELDS.filter((name) => manifest[name]), ...NO_SCRIPTS.filter((name) => manifest.scripts?.[name])];
if (unwanted.length) fail(`package.json must not have: ${unwanted.join(', ')}`);

if (packList) {
  // npm 11 prints a list, newer versions an object keyed by the package name.
  const files = Object.values(JSON.parse(readFileSync(packList, 'utf8')))[0].files.map((file) => file.path);
  console.log(files.join('\n'));
  const extra = files.filter((path) => !ALLOWED.some((rule) => rule.test(path)));
  if (extra.length) fail(`files that must not be published: ${extra.join(', ')}`);
  const missing = REQUIRED.filter((path) => !files.includes(path));
  if (missing.length) fail(`files missing in the package: ${missing.join(', ')}`);
}
console.log(`check-release: ok for ${tag}`);
