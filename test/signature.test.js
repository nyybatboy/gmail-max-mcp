// Signatures and body encoding, against a fake Gmail client in single-account mode.
// The signature below mirrors the shape of a real Gmail-web signature: <font> tags,
// <br> tags that carry a style attribute, an emoji, a no-break space inside a span,
// and a link. All values are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setGmailClientFactory, createDraft, createReplyDraft } from '../lib/gmail.js';
import { buildRawMessage } from '../lib/mime.js';

const SIGNATURE =
  '<div dir="ltr"><font face="monospace"><font color="#000000">Jane Doe</font>' +
  '<br style="color:rgb(136,136,136)">\u{1F334}<span style="color:rgb(136,136,136)"> </span>' +
  '<a href="https://example.com/" target="_blank">Example Studio</a>' +
  '<br style="color:rgb(136,136,136)"><font color="#000000">555 0100</font></font></div>';

function fakeClient({ signature = SIGNATURE, messages = {} } = {}) {
  const created = [];
  const client = {
    users: {
      getProfile: async () => ({ data: { emailAddress: 'jane@example.com' } }),
      messages: {
        get: async ({ id }) => {
          if (!messages[id]) throw Object.assign(new Error('not found'), { code: 404 });
          return { data: messages[id] };
        },
      },
      drafts: {
        create: async (p) => {
          created.push(p.requestBody.message.raw);
          return { data: { id: `d${created.length}`, message: { id: `m${created.length}` } } };
        },
      },
      settings: {
        sendAs: {
          list: async () => ({
            data: { sendAs: [{ sendAsEmail: 'jane@example.com', isPrimary: true, isDefault: true, signature }] },
          }),
        },
      },
    },
  };
  return { client, created };
}

function b64url(s) {
  return Buffer.from(s, 'utf8').toString('base64url');
}

// Decode a quoted-printable body to a UTF-8 string (RFC 2045 6.7).
function decodeQP(body) {
  const joined = body.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === '=' && /^[0-9A-F]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString('utf8').replace(/\r\n/g, '\n');
}

// Return the decoded body of each text/* part, keyed by content type.
function parts(rawB64url) {
  const raw = Buffer.from(rawB64url, 'base64url').toString('latin1');
  const out = {};
  const re = /Content-Type: (text\/(?:plain|html)); charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n([\s\S]*?)(?=\r\n--(?:alt|mixed|rel)_|$)/g;
  for (const m of raw.matchAll(re)) out[m[1]] = decodeQP(m[2]);
  return { raw, ...out };
}

function useFake(t, opts) {
  const fake = fakeClient(opts);
  setGmailClientFactory(() => fake.client);
  t.after(() => setGmailClientFactory(null));
  return fake;
}

test('quoted-printable output is 7-bit, lines stay within 76 characters, and UTF-8 round-trips', () => {
  const text = 'Café menu \u{1F334} = fine\n\n' + 'xé'.repeat(60);
  const { raw, 'text/plain': plain } = parts(buildRawMessage({ to: 'a@b.com', subject: 'Hi', text, plaintextOnly: false }));
  assert.ok(!/[^\x00-\x7F]/.test(raw), 'no 8-bit bytes in the message');
  for (const line of raw.split('\r\n')) assert.ok(line.length <= 76, `line too long (${line.length}): ${line}`);
  assert.equal(plain, text);
});

test('quoted-printable never splits an =XX escape across a soft line break', () => {
  const text = 'é'.repeat(100);
  const raw = Buffer.from(buildRawMessage({ to: 'a@b.com', subject: 'Hi', text, plaintextOnly: true }), 'base64url').toString('latin1');
  for (const line of raw.split('\r\n')) assert.doesNotMatch(line, /=[0-9A-F]?=$|=[0-9A-F]$/, `escape split: ${line}`);
});

test('createDraft: plain-text signature keeps its line breaks and the no-break space', async (t) => {
  const fake = useFake(t);
  await createDraft({ to: 'bob@example.org', subject: 'Hi', text: 'Hello Bob.' });
  const { 'text/plain': plain } = parts(fake.created[0]);
  assert.equal(plain, 'Hello Bob.\n\n-- \nJane Doe\n\u{1F334} Example Studio\n555 0100');
});

test('createDraft: html part carries the real HTML signature, link included', async (t) => {
  const fake = useFake(t);
  await createDraft({ to: 'bob@example.org', subject: 'Hi', text: 'Hello Bob.\n\nSee you <soon>.' });
  const { 'text/html': html } = parts(fake.created[0]);
  assert.match(html, /<div>Hello Bob\.<\/div>/);
  assert.match(html, /See you &lt;soon&gt;\./, 'body text is escaped');
  assert.match(html, /<div class="gmail_signature" data-smartmail="gmail_signature">/);
  assert.ok(html.includes(SIGNATURE), 'signature HTML included unchanged');
});

test('createDraft: plaintextOnly gets the text signature and no html part', async (t) => {
  const fake = useFake(t);
  await createDraft({ to: 'bob@example.org', subject: 'Hi', text: 'Hello Bob.', plaintextOnly: true });
  const p = parts(fake.created[0]);
  assert.equal(p['text/html'], undefined);
  assert.match(p['text/plain'], /-- \nJane Doe\n/);
});

test('createReplyDraft: html reply has the real signature before the quote; text reply keeps line breaks', async (t) => {
  const parent = {
    id: 'p1',
    threadId: 't1',
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'From', value: 'Bob <bob@example.org>' },
        { name: 'To', value: 'jane@example.com' },
        { name: 'Subject', value: 'Plans' },
        { name: 'Message-ID', value: '<p1@example.org>' },
        { name: 'Date', value: 'Tue, 1 Dec 2026 13:15:36 +0000' },
      ],
      body: { data: b64url('Are we on for Friday?') },
    },
  };
  const fake = useFake(t, { messages: { p1: parent } });
  await createReplyDraft({ toMessageId: 'p1', body: 'Yes, Friday works <3' });
  const { 'text/plain': plain, 'text/html': html } = parts(fake.created[0]);
  assert.match(plain, /^Yes, Friday works <3\n\n-- \nJane Doe\n\u{1F334} Example Studio\n555 0100\n\n/u);
  assert.match(plain, /> Are we on for Friday\?/);
  assert.match(html, /Friday works &lt;3/, 'reply text is escaped');
  const sigAt = html.indexOf(SIGNATURE);
  const quoteAt = html.indexOf('class="gmail_quote"');
  assert.ok(sigAt > -1, 'signature HTML included unchanged');
  assert.ok(quoteAt > sigAt, 'signature comes before the quoted parent');
});
