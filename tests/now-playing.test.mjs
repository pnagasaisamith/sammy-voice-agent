import test from 'node:test';
import assert from 'node:assert/strict';
import { sameTrack, pickSession, nowPlayingCard, mediaCard, isMediaReply } from '../agent/v3/cards.js';
import { asksNowPlaying } from '../agent/v3/quick.js';
import { hudListening, hudResult, hudUpdate, hudDone, hudState, holdFor } from '../agent/v3/hud.js';

const row = (o) => ({ app: 'Brave', status: 'Playing', title: 'Some Song', artist: '', position: 10, duration: 200, age: 2, ...o });

test('a video just started is followed only once Windows reports that video, never the previous song', () => {
  const old = row({ title: 'An Older Track', status: 'Paused' });
  assert.equal(pickSession([old], 'Kesariya'), null);
  const mine = row({ title: 'Kesariya - Brahmastra | Full Video | 4K' });
  assert.equal(pickSession([old, mine], 'Kesariya'), mine);
  assert.equal(sameTrack('Kesariya', 'Tum Hi Ho'), false);
});

test('without a title: what is playing, else the one touched last', () => {
  const a = row({ title: 'A', status: 'Paused', age: 500 }), b = row({ title: 'B', status: 'Paused', age: 3 });
  assert.equal(pickSession([a, b]), b);
  assert.equal(pickSession([a, row({ title: 'C' }), b]).title, 'C');
  assert.equal(pickSession([]), null);
});

test('the live card carries position and state, and keeps the picture for the same track', () => {
  const started = mediaCard('Kesariya - Brahmastra | 4K', 'https://www.youtube.com/watch?v=BddP6PYo2gs');
  const live = nowPlayingCard(row({ title: 'Kesariya - Brahmastra | 4K', position: 70, age: 3 }), started);
  assert.deepEqual([live.state, live.position, live.duration, live.source, live.thumb], ['playing', 73, 200, 'YouTube', started.thumb]);
  const held = nowPlayingCard(row({ app: 'SpotifyAB.SpotifyMusic!Spotify', status: 'Paused', title: 'Other', artist: 'Someone' }), started, { held: true });
  assert.deepEqual([held.state, held.position, held.source, held.sub, held.thumb], ['held', 10, 'Spotify', 'Someone', undefined]);
  assert.equal(nowPlayingCard(row({ duration: 0 }), null).duration, null, 'a live stream has no bar');
});

test('which replies are about media', () => {
  assert.ok(isMediaReply({ type: 'action', icon: 'media', text: 'Paused.' }));
  assert.ok(isMediaReply({ type: 'answer', text: 'Playing now: X by Y (Spotify).' }));
  assert.ok(!isMediaReply({ type: 'answer', text: 'Canberra is the capital of Australia.' }));
  assert.equal(holdFor({ type: 'media' }), 12000);
});

test('"what is playing" is recognised without a model; playing something is not', () => {
  for (const t of ['What is playing?', "what's playing now", 'what song is this', 'which song is playing', 'ee paata enti', 'ye kaunsa gaana hai']) assert.ok(asksNowPlaying(t), t);
  for (const t of ['play a song', 'play what is love', 'what is playing at the cinema tonight', 'pause the song']) assert.ok(!asksNowPlaying(t), t);
});

test('refreshing the card does not cancel the card closing, and a new turn is not touched', async () => {
  hudListening();
  hudResult({ reply: 'Playing.', card: { type: 'media', title: 'X' } });
  const turn = hudState().turn;
  hudDone(60);
  hudUpdate({ type: 'media', title: 'X', position: 5, duration: 9 });
  assert.deepEqual([hudState().turn, hudState().card.position], [turn, 5]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(hudState().phase, 'idle');
  hudUpdate({ type: 'media', title: 'late' });
  assert.equal(hudState().phase, 'idle', 'a late refresh does not bring the card back');
});
