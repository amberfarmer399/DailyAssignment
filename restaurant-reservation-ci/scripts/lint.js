'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const TARGET_DIRS = ['src', 'test', 'scripts'];

function collectJsFiles(dirPath) {
  const results = [];
  if (!fs.existsSync(dirPath)) {
    return results;
  }
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(fullPath);
    }
  }
  return results;
}

function lintFile(filePath) {
  const relPath = path.relative(ROOT_DIR, filePath);
  const violations = [];
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);

  // Rule 1: Valid JavaScript syntax via Node parser
  try {
    execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
  } catch (err) {
    violations.push(`${relPath}: syntax error -> ${err.stderr.toString().trim()}`);
  }

  // Rule 2: Enforce 'use strict' directive at top of every module
  if (!lines[0] || lines[0].trim() !== "'use strict';") {
    violations.push(`${relPath}:1 missing top-level 'use strict'; directive`);
  }

  lines.forEach((line, index) => {
    const lineNum = index + 1;
    const trimmed = line.trim();
    const isComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');

    // Rule 3: Disallow trailing whitespace
    if (/[ \t]+$/.test(line)) {
      violations.push(`${relPath}:${lineNum} trailing whitespace is not allowed`);
    }

    if (isComment) {
      return;
    }

    // Strip single/double-quoted string literals before checking code operators
    const codeOnly = line.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""');

    // Rule 4: Disallow legacy `var` declarations
    if (/\bvar\s+[A-Za-z_$]/.test(codeOnly)) {
      violations.push(`${relPath}:${lineNum} avoid 'var'; use 'const' or 'let'`);
    }

    // Rule 5: Disallow loose equality instead of strict equality
    const looseEqPattern = new RegExp('[^=!]' + String.fromCharCode(61, 61) + '[^=]|[^!]' + String.fromCharCode(33, 61) + '[^=]');
    if (looseEqPattern.test(codeOnly)) {
      violations.push(`${relPath}:${lineNum} use strict equality ('===' / '!==') instead of loose equality`);
    }

    // Rule 6: Disallow debug `console.log` inside production `src/` modules
    if (relPath.startsWith(`src${path.sep}`) && /\bconsole\.log\s*\(/.test(codeOnly)) {
      violations.push(`${relPath}:${lineNum} avoid 'console.log' in production src/ code`);
    }
  });

  return violations;
}

function runLint() {
  const files = TARGET_DIRS.flatMap((dir) => collectJsFiles(path.join(ROOT_DIR, dir)));
  const allViolations = [];

  for (const file of files) {
    allViolations.push(...lintFile(file));
  }

  if (allViolations.length > 0) {
    process.stderr.write(`Lint failed with ${allViolations.length} issue(s):\n`);
    for (const issue of allViolations) {
      process.stderr.write(`  ✖ ${issue}\n`);
    }
    process.exit(1);
  }

  process.stdout.write(`✔ Lint passed: ${files.length} JavaScript file(s) checked with 0 violations.\n`);
}

runLint();
