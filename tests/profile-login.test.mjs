// A profile can be made from an email; a login fills itself only when there is exactly one safe choice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { autofillChoice, profileFields, safeToAutofill } from '../electron/profile-login.mjs';

test('an email typed as the name becomes the profile email', () => {
  assert.deepEqual(profileFields('someone@example.com'), { name: 'someone', email: 'someone@example.com' });
  assert.deepEqual(profileFields('Work'), { name: 'Work', email: '' });
});

test('logins fill only on secure pages and only when there is one choice', () => {
  const a = { origin: 'https://a.test', username: 'u1' };
  assert.deepEqual(autofillChoice({ origin: 'https://a.test', saved: [a], email: 'e@x.in' }), { kind: 'saved', entry: a });
  assert.equal(autofillChoice({ origin: 'https://a.test', saved: [a, { ...a, username: 'u2' }], email: 'e@x.in' }), null);
  assert.deepEqual(autofillChoice({ origin: 'https://b.test', saved: [a], email: 'e@x.in' }), { kind: 'email', email: 'e@x.in' });
  assert.equal(autofillChoice({ origin: 'http://a.test', saved: [{ ...a, origin: 'http://a.test' }] }), null);
  assert.equal(safeToAutofill('http://localhost:3000'), true);
  assert.equal(safeToAutofill('http://localhost.evil.com'), false);
});
