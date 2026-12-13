// Compose checks in multi-account mode: only malformed mail and credential
// paths are refused; a well-formed message always goes out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMulti } from '../testkit/harness.js';
import { b64urlDecode } from '../testkit/fake-gmail.js';
import { validateComposeArgs, normalizeComposeArgs } from '../lib/compose-checks.js';

const BASE = { to: 'friend@example.net', subject: 'Lunch', text: 'See you at noon.' };
const ALL_ON = { personal: { purpose: 'Main inbox.' }, work: { purpose: 'Work inbox.' } };

test('malformed mail is refused before anything is sent', async (t) => {
  const h = await startMulti({ accounts: ALL_ON });
  t.after(h.close);
  const bad = [
    { inReplyTo: '<a@b>\r\nBcc: x@example.net' },
    { references: ['<a@b>', 'x\nBcc: y@example.net'] },
    { to: 'friend@example.net\r\nBcc: x@example.net' },
    { to: [{ name: 'F\r\nBcc: x@example.net', email: 'friend@example.net' }] },
    { subject: 'Lunch\nBcc: x@example.net' },
    { subject: ['Lunch'] },
    { threadId: 't\r\nx' },
    { replyTo: { name: 'R', email: 'r@example.net\nBcc: x@example.net' } },
    { bcc: [['hidden@example.net']] },
    { to: [{ email: ['friend@example.net', 'hidden@example.net'] }] },
    { replyTo: ['a@example.net'] },
    { headers: { Bcc: 'hidden@example.net' } },
    { headers: { cc: 'hidden@example.net' } },
    { headers: { Subject: 'second subject' } },
    { headers: { 'Content-Type': 'text/html' } },
    { headers: { 'X-Ok': 'line\r\nBcc: x@example.net' } },
    { headers: { 'Bad Name': 'v' } },
    { attachments: [{ filename: 'a"; name="b.exe', contentBase64: 'AA==' }] },
    { attachments: [{ filename: 'a.txt', mimeType: 'text/plain\r\nBcc: x@example.net', contentBase64: 'AA==' }] },
    { attachments: [{ filename: 'a.bin', contentBase64: 'AAAA--guess\r\nContent-Type: text/html' }] },
  ];
  for (const extra of bad) {
    const r = await h.call('send_message', { account: 'personal', ...BASE, ...extra });
    assert.equal(r.isError, true, JSON.stringify(extra));
    assert.match(r.body.error, /^Refused:/, JSON.stringify(extra));
  }
  assert.equal(h.fake.calls.filter((c) => c.method === 'messages.send').length, 0);
});

test('well-formed mail goes out, including things that are unusual but valid', async (t) => {
  const h = await startMulti({ accounts: ALL_ON });
  t.after(h.close);
  const good = [
    { headers: { 'X-Campaign': 'spring', 'List-Unsubscribe': '<mailto:u@example.net>', 'Disposition-Notification-To': 'me@example.com' } },
    { cc: { email: 'c@example.net' }, bcc: ['b@example.net', { name: 'B2', email: 'b2@example.net' }], replyTo: 'r@example.net' },
    { html: '<p>See you at noon.</p>< not a tag >', inlineImages: [{ contentBase64: 'PGgxPmhpPC9oMT4=', mimeType: 'text/html', cid: 'x' }] },
    { attachments: [{ filename: 'a.bin', mimeType: 'multipart/mixed', contentBase64: 'AAAA' }] },
  ];
  for (const extra of good) {
    const r = await h.call('send_message', { account: 'personal', ...BASE, ...extra });
    assert.equal(r.isError, false, `${JSON.stringify(extra)} -> ${JSON.stringify(r.body)}`);
  }
});

test('wrapped base64 is cleaned up and sent, not refused', async (t) => {
  const h = await startMulti({ accounts: ALL_ON });
  t.after(h.close);
  const r = await h.call('send_message', { account: 'personal', ...BASE, attachments: [{ filename: 'n.txt', mimeType: 'text/plain', contentBase64: 'aGVs\nbG8g\r\nd29y bGQ=' }] });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  const raw = b64urlDecode(h.fake.calls.find((c) => c.method === 'messages.send').params.requestBody.raw);
  assert.match(raw, /aGVsbG8gd29ybGQ=/);
  assert.deepEqual(normalizeComposeArgs({ attachments: [{ contentBase64: 'a b\nc' }] }).attachments[0].contentBase64, 'abc');
});

test('validateComposeArgs is quiet for a plain message', () => {
  assert.doesNotThrow(() => validateComposeArgs(BASE, null));
});

// Regression: create_draft called with `body` instead of `text` used to return
// success and leave an empty draft.
test('a body under the wrong argument name is refused, naming the right one; nothing is created', async (t) => {
  const h = await startMulti({ accounts: ALL_ON });
  t.after(h.close);
  const { text, ...noText } = BASE;
  const r = await h.call('create_draft', { account: 'personal', ...noText, body: text });
  assert.equal(r.isError, true);
  assert.match(r.body.error, /^Refused: create_draft has no "body" argument; the message body goes in "text"/);
  const u = await h.call('update_draft', { account: 'personal', id: 'd1', ...noText, message: text });
  assert.match(u.body.error, /goes in "text"/);
  const reply = await h.call('create_reply_draft', { account: 'personal', toMessageId: 'm1', text: 'Sounds good.' });
  assert.match(reply.body.error, /^Refused: create_reply_draft has no "text" argument; the message body goes in "body"/);
  assert.equal(h.fake.calls.filter((c) => /^drafts\.|messages\.send/.test(c.method)).length, 0);
});

test('a compose call with no body field at all is refused', async (t) => {
  const h = await startMulti({ accounts: ALL_ON });
  t.after(h.close);
  const { text, ...noText } = BASE;
  for (const name of ['create_draft', 'send_message']) {
    const r = await h.call(name, { account: 'personal', ...noText });
    assert.match(r.body.error, /^Refused: \w+ was given no body\. Put the message in "text"/, name);
  }
  const reply = await h.call('create_reply_draft', { account: 'personal', toMessageId: 'm1' });
  assert.match(reply.body.error, /no body\. Put the message in "body"/);
  assert.equal(h.fake.calls.filter((c) => /^drafts\.|messages\.send/.test(c.method)).length, 0);
});

test('an empty body on purpose, html only, or attachments only still goes through', async (t) => {
  const h = await startMulti({ accounts: ALL_ON });
  t.after(h.close);
  const { text, ...noText } = BASE;
  for (const extra of [{ text: '' }, { html: '<p>Hi</p>' }, { attachments: [{ filename: 'a.txt', mimeType: 'text/plain', contentBase64: 'AA==' }] }]) {
    const r = await h.call('create_draft', { account: 'personal', ...noText, ...extra });
    assert.equal(r.isError, false, `${JSON.stringify(extra)} -> ${JSON.stringify(r.body)}`);
  }
});

test('any other unknown argument is refused with the list of real ones', async (t) => {
  const h = await startMulti({ accounts: ALL_ON });
  t.after(h.close);
  const r = await h.call('send_message', { account: 'personal', ...BASE, ccList: ['x@example.net'] });
  assert.match(r.body.error, /^Refused: send_message does not take "ccList"; it would be ignored\. Arguments it takes: .*\bcc\b/);
  const sd = await h.call('send_draft', { account: 'personal', id: 'd1', draftId: 'd1' });
  assert.match(sd.body.error, /^Refused: send_draft does not take "draftId"/);
  assert.equal(h.fake.calls.filter((c) => c.method === 'messages.send' || c.method === 'drafts.send').length, 0);
});
