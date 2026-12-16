/* The verifier checks real browser observations. These unit cases exercise its
 * rejection paths without creating desktop notifications. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { verify } = require('./userscripts-windows-notifications.cjs');

const records = ['link', 'cancel', 'highlight'].map((stage, index) => ({
  stage, id: 'me-us-12345678-abcd-4321-98ab-00000000000' + index, clicks: 1,
  result: ['link ', 'link cancel-prevented ', 'link cancel-prevented highlight '][index],
  done: ['link ', 'link cancel ', 'link cancel highlight '][index],
  clicked: index ? 'true' : undefined, delta: index ? 0 : 1, expectedActive: true
}));

test('Windows verifier requires all three distinct notification IDs, callbacks and tab transitions', () => {
  const observations = [];
  for (const record of records) {
    assert.throws(() => verify(observations, { stage: 'complete' }, ['link']), /stage/);
    verify(observations, record, ['link']);
    observations.push(record);
  }
  verify(observations, { stage: 'complete' }, ['link']);
  assert.throws(() => verify(observations, { stage: 'complete' }, ['link', 'cancel']), /cancelled request/);
});

test('Windows verifier rejects missing, duplicate and replayed clicks, wrong tabs and unintended navigation', () => {
  const [link, cancel, highlight] = records;
  for (const wrong of [{ clicks: 0 }, { clicks: 2 }, { id: link.id }, { delta: 1 },
    { done: 'link ' }, { result: 'link cancel ' }, { clicked: 'false' }]) {
    assert.throws(() => verify([link], { ...cancel, ...wrong }, ['link']), assert.AssertionError);
  }
  assert.throws(() => verify([], link, []), /link request/);
  assert.throws(() => verify([link], cancel, ['link', 'cancel']), /cancelled request/);
  assert.throws(() => verify([link, cancel], { ...highlight, expectedActive: false }, ['link']), /active tab/);
});
