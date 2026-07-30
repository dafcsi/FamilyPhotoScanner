'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const sourceRoots = ['src', 'scripts'];
const failures = [];

function walk(relativeDir) {
  const absoluteDir = path.join(root, relativeDir);
  if (!fs.existsSync(absoluteDir)) return [];

  return fs.readdirSync(absoluteDir, { withFileTypes: true }).flatMap(entry => {
    const relativePath = path.join(relativeDir, entry.name);
    return entry.isDirectory() ? walk(relativePath) : [relativePath];
  });
}

const javascriptFiles = sourceRoots.flatMap(walk).filter(file => file.endsWith('.js'));
for (const file of javascriptFiles) {
  const result = spawnSync(process.execPath, ['--check', path.join(root, file)], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    failures.push(`${file}:\n${result.stderr || result.stdout}`);
  }
}

const jsonFiles = {};
for (const file of ['package.json', 'package-lock.json']) {
  try {
    jsonFiles[file] = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  } catch (error) {
    failures.push(`${file}: ${error.message}`);
  }
}

if (jsonFiles['package.json']?.license !== 'Apache-2.0') {
  failures.push('package.json must declare the Apache-2.0 license.');
}
if (jsonFiles['package-lock.json']?.packages?.['']?.license !== 'Apache-2.0') {
  failures.push('package-lock.json must declare the Apache-2.0 license.');
}

for (const file of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
  if (!fs.existsSync(path.join(root, file))) {
    failures.push(`Required legal file is missing: ${file}`);
  }
}

const licensePath = path.join(root, 'LICENSE');
if (fs.existsSync(licensePath)) {
  const license = fs.readFileSync(licensePath, 'utf8');
  if (!license.includes('Apache License') || !license.includes('Version 2.0, January 2004')) {
    failures.push('LICENSE does not appear to contain the Apache License 2.0 text.');
  }
}

const htmlPath = path.join(root, 'src', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const inlineScripts = Array.from(
  html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi),
  match => match[1]
);
for (const [index, source] of inlineScripts.entries()) {
  try {
    new vm.Script(source, { filename: `src/index.html#script-${index + 1}` });
  } catch (error) {
    failures.push(error.stack || error.message);
  }
}

const ids = Array.from(html.matchAll(/\bid="([^"]+)"/g), match => match[1]);
const duplicateIds = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
if (duplicateIds.length > 0) {
  failures.push(`src/index.html contains duplicate IDs: ${duplicateIds.join(', ')}`);
}

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}

console.log(
  `Checked ${javascriptFiles.length} JavaScript files, ${inlineScripts.length} inline script, 2 JSON files, HTML IDs, and legal metadata.`
);
