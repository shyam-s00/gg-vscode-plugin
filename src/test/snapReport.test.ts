import * as assert from 'assert';

import {
  buildSnapReportArgs,
  defaultReportFilename,
  inferReportFormat,
} from '../snap/snapReport';

suite('snapReport helpers', () => {
  test('inferReportFormat detects HTML vs Markdown from extension', () => {
    assert.strictEqual(inferReportFormat('/tmp/report.html'), 'html');
    assert.strictEqual(inferReportFormat('/tmp/report.HTML'), 'html');
    assert.strictEqual(inferReportFormat('/tmp/report.htm'), 'html');
    assert.strictEqual(inferReportFormat('/tmp/report.md'), 'md');
    assert.strictEqual(inferReportFormat('/tmp/report.txt'), 'md');
    assert.strictEqual(inferReportFormat('/tmp/report'), 'md');
  });

  test('buildSnapReportArgs builds stdout and file-output invocations', () => {
    assert.deepStrictEqual(
      buildSnapReportArgs('/snaps/run.snap', 'md'),
      ['snap', 'report', '/snaps/run.snap', '--format', 'md'],
    );
    assert.deepStrictEqual(
      buildSnapReportArgs('/snaps/run.snap', 'html', '/tmp/out.html'),
      ['snap', 'report', '/snaps/run.snap', '--format', 'html', '--out', '/tmp/out.html'],
    );
  });

  test('defaultReportFilename sanitizes snapshot tags cleanly', () => {
    assert.strictEqual(defaultReportFilename('v1.5.0-pre', 'md'), 'gg-report-v1.5.0-pre.md');
    assert.strictEqual(defaultReportFilename('feat/my branch!', 'html'), 'gg-report-feat-my-branch.html');
    assert.strictEqual(defaultReportFilename('   ', 'md'), 'gg-report-snapshot.md');
  });
});
