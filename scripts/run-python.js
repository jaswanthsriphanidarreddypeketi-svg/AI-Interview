// Cross-platform Python runner: tries PYTHON, then common Windows installs, then
// python3 / python / py (Windows) or python3 / python (Unix).
//   node scripts/run-python.js -m unittest discover -s eval/tests -p "test_*.py" -v
const path = require('path');
const { spawnSync } = require('child_process');

require('./load-env').loadEnv();

function candidates() {
  const out = [];
  if (process.env.PYTHON) out.push(process.env.PYTHON);
  if (process.platform === 'win32') {
    for (const version of ['Python313', 'Python312', 'Python311', 'Python310']) {
      out.push(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', version, 'python.exe'));
    }
    out.push('python3', 'python', 'py');
  } else {
    out.push('python3', 'python');
  }
  return [...new Set(out.filter(Boolean))];
}

function works(command) {
  const r = spawnSync(command, ['-c', 'import sys'], { stdio: 'ignore', timeout: 15000, windowsHide: true });
  return r.status === 0;
}

const command = candidates().find(works);
if (!command) {
  console.error('No working Python found. Set PYTHON to a Python 3 executable.');
  process.exit(1);
}

const result = spawnSync(command, process.argv.slice(2), { stdio: 'inherit', windowsHide: true });
if (result.error) {
  console.error(`Failed to run ${command}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status == null ? 1 : result.status);
