const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePhoneNumber } = require('../src/web/sessionManager');

test('normalizes Indonesian mobile numbers to international format', () => {
    assert.equal(normalizePhoneNumber('081234567890'), '6281234567890');
    assert.equal(normalizePhoneNumber('+62 812-3456-7890'), '6281234567890');
});

test('accepts international numbers without rewriting them', () => {
    assert.equal(normalizePhoneNumber('447911123456'), '447911123456');
});

test('rejects short and malformed numbers', () => {
    assert.throws(() => normalizePhoneNumber('12345'));
    assert.throws(() => normalizePhoneNumber('not a phone'));
});
