import test from 'node:test';
import assert from 'node:assert/strict';
import { supportMessageId, forgetSupportMessageId } from '../app/utils/supportMessageId.js';

test('uncertain reply retries reuse the id, changed content gets a new one', () => {
  const pending = {}; let next = 0;
  const make = () => `id-${++next}`;
  const first = supportMessageId(pending, 'request', ' hello ', ['photo'], make);
  assert.equal(supportMessageId(pending, 'request', 'hello', ['photo'], make), first);
  const changed = supportMessageId(pending, 'request', 'hello', ['other'], make);
  assert.notEqual(changed, first);
  forgetSupportMessageId(pending, 'request', first);
  assert.equal(supportMessageId(pending, 'request', 'hello', ['other'], make), changed);
  forgetSupportMessageId(pending, 'request', changed);
  assert.notEqual(supportMessageId(pending, 'request', 'hello', ['other'], make), changed);
});
