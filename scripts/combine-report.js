// Regenerate the combined interview report after a blind-evaluator run.
//   node scripts/combine-report.js reports/interview-<time>
// Reads interview-data.json (written by the first report) and eval.json, then
// renders the same report with the evaluator section and model-family warning.
const fs = require('fs');
const path = require('path');
const { writeQaReport } = require('../src/report/qa-report');

const dir = path.resolve(process.argv[2] || '');
if (!process.argv[2]) {
  console.error('Usage: node scripts/combine-report.js <interview-run-directory>');
  process.exit(2);
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

try {
  const data = readJson(path.join(dir, 'interview-data.json'));
  const evalData = readJson(path.join(dir, 'eval.json'));
  const file = writeQaReport(dir, {
    run: data.run,
    result: data.result,
    expected: data.expected || [],
    meta: { ...(data.meta || {}), eval: evalData },
  });
  console.log(file);
} catch (error) {
  console.error(`Could not combine the report: ${error.message}`);
  process.exit(1);
}
