import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import { consumeHeartbeatLines, HeartbeatPayload } from '../run/runner';

/** Loads a recorded gg NDJSON stream from `src/test/fixtures` (copied next to the compiled tests). */
export function loadStream(name: string): HeartbeatPayload[] {
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', `${name}.ndjson`), 'utf-8');
  const { payloads, remainder } = consumeHeartbeatLines(text.endsWith('\n') ? text : `${text}\n`);
  assert.strictEqual(remainder, '');
  return payloads;
}
