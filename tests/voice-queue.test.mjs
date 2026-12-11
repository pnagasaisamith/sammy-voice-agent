// A command said while Sammy is still working on the previous one must run afterwards, not vanish. A local stand-in plays the
// mission route; nothing is spoken (SAMMY_QUIET_WAKE) and nothing on the PC is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.SAMMY_QUIET_WAKE = '1';
const { runCommand, musicAfterReply } = await import('../voice/wakeDaemon.js');

test('paused music waits for the follow-up window, unless the request was about the music', () => {
  assert.equal(musicAfterReply({ followOpen: true, goal: 'what is the battery', card: null }), 'after-window');
  assert.equal(musicAfterReply({ followOpen: false, goal: 'what is the battery', card: null }), 'now');
  assert.equal(musicAfterReply({ followOpen: true, goal: 'pause the song', card: null }), 'now');
});

test('commands said back to back all run, in order', async () => {
  const goals = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      goals.push(JSON.parse(body).goal);
      setTimeout(() => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ succeeded: true, report: { summary: 'Done.' } })); }, 300);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const said = ['open notepad', 'type hello', 'what time is it'];
    await Promise.all(said.map((s) => runCommand({ port, wav: null, sapiText: 'hey sammy ' + s })));
    for (let i = 0; i < 100 && goals.length < said.length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(goals, said);
    await new Promise((r) => setTimeout(r, 600));           // let the last turn finish before closing the stand-in
  } finally { server.close(); }
});
