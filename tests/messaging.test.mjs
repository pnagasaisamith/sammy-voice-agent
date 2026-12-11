// A spoken WhatsApp message must be read as one: never split into "open WhatsApp" plus a web search. Parsing only; nothing
// is opened, typed or sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { messagingRequest } from '../agent/v3/messaging.js';
import { detectActions } from '../agent/actionEngine.js';
import { quickCommand } from '../agent/v3/quick.js';

test('the words Whisper heard, and the usual ways of saying it, give a person and a message', () => {
  for (const [said, to, text] of [
    ['Open WhatsApp for me and search for mom on type hi.', 'mom', 'hi'],
    ['open whatsapp and hi to mom', 'mom', 'hi'],
    ['open whatsapp and say hi to my mom', 'mom', 'hi'],
    ['open whatsapp, search for Ravi and send I will come to the office', 'Ravi', 'I will come to the office'],
    ['open whatsapp and message mom good night', 'mom', 'good night'],
    ['send hello to dad on whatsapp', 'dad', 'hello'],
    ['whatsapp lo amma ki hi pampu', 'amma', 'hi'],
  ]) assert.deepEqual(messagingRequest(said), { to, text }, said);
});

test('the rewritten request is understood as a WhatsApp draft with the same person and words', () => {
  const [step] = detectActions('send a message to mom on whatsapp saying I will come to the office');
  assert.equal(step.action.id, 'whatsapp_send');
  assert.deepEqual(step.params, { to: 'mom', text: 'I will come to the office' });
});

test('other requests are left alone', () => {
  for (const said of ['open whatsapp', 'open youtube and search for lofi', 'search for whatsapp web', 'open notepad and type hi', 'play hello on youtube']) {
    assert.equal(messagingRequest(said), null, said);
  }
});

test('the draft is not sent until yes (WhatsApp itself is stubbed: nothing is opened, typed or sent)', async () => {
  const { getActionById } = await import('../agent/actionEngine.js');
  const { brainCommand } = await import('../agent/v3/brain.js');
  const draft = getActionById('whatsapp_send'), send = getActionById('whatsapp_confirm_send');
  const real = [draft.run, send.run];
  const calls = [];
  draft.run = async (p) => { calls.push(['draft', p.to, p.text]); return { ok: true, message: `Found ${p.to} in WhatsApp and typed: "${p.text}" — want me to hit send, or will you?`, needsSendConfirm: { actionId: 'whatsapp_confirm_send', params: { to: p.to, text: p.text }, summary: `Send to ${p.to}: "${p.text}"` } }; };
  send.run = async (p) => { calls.push(['send', p.to, p.text]); return { ok: true, message: `Sent to ${p.to}.` }; };
  try {
    const asked = await brainCommand('Open WhatsApp for me and search for mom on type hi.', { storageKey: 'messaging-test' });
    assert.equal(asked.ask, true, JSON.stringify(asked.message));
    assert.match(asked.message, /typed: "hi"\. Say yes to go ahead\.$/);
    assert.deepEqual(calls, [['draft', 'mom', 'hi']], 'typed, not sent');
    const stray = await brainCommand('Okay.', { storageKey: 'messaging-test' });   // a noise can come out of Whisper as this
    assert.equal(stray.ask, true, JSON.stringify(stray.message));
    assert.equal(calls.length, 1, 'okay alone does not send a message');
    const sent = await brainCommand('yes', { storageKey: 'messaging-test' });
    assert.equal(sent.ok, true, JSON.stringify(sent.message));
    assert.deepEqual(calls, [['draft', 'mom', 'hi'], ['send', 'mom', 'hi']]);
  } finally { [draft.run, send.run] = real; }
});

test('the instant lane does not split a message request (it returns before doing anything)', async () => {
  for (const said of ['Open WhatsApp for me and search for mom on type hi.', 'open whatsapp and search for mom']) {
    assert.deepEqual(await quickCommand(said, { storageKey: 'messaging-test', guess: false }), { handled: false }, said);
  }
});
