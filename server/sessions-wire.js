'use strict';
// What the server (server/sessions-holder.js) and a session's holder process (server/holder.js) share: one JSON message per
// line over a named pipe (a Unix socket outside Windows), and the proof each side gives that it knows the session's secret.
//
// The handshake, before any output or input: the client sends its nonce; the holder answers with its own nonce and its proof;
// the client checks that and sends its proof; the holder checks it and says ok. The secret itself is never sent. On Windows
// any local user can list and open pipes, which is why nothing else is answered before this.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');

const HANDSHAKE_MS = 5000;
const HANDSHAKE_BYTES = 4096; // the most read from a peer that has not proved itself
const MESSAGE_BYTES = 64 * 1024 * 1024; // the most one message may be after that (a redraw with a long scrollback is large)

const nonce = () => crypto.randomBytes(32).toString('hex');

function proof(secret, role, clientNonce, holderNonce) {
  return crypto.createHmac('sha256', Buffer.from(String(secret), 'hex')).update(`${role}\n${clientNonce}\n${holderNonce}`).digest('hex');
}

function proves(given, secret, role, clientNonce, holderNonce) {
  const want = Buffer.from(proof(secret, role, clientNonce, holderNonce));
  const have = Buffer.from(String(given));
  return have.length === want.length && crypto.timingSafeEqual(have, want);
}

const send = (socket, message) => {
  if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(message)}\n`);
};

// Calls onMessage for each line of the socket. A line that is not JSON, or one longer than the limit, ends the connection.
// Returns { limit } so that the limit can be raised once the peer is trusted.
function receive(socket, onMessage) {
  const reader = { limit: HANDSHAKE_BYTES };
  let parts = [];
  let size = 0;
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    let from = 0;
    while (!socket.destroyed) {
      const end = chunk.indexOf('\n', from);
      const part = chunk.slice(from, end < 0 ? chunk.length : end);
      size += part.length;
      if (size > reader.limit) return socket.destroy();
      parts.push(part);
      if (end < 0) return;
      const line = parts.join('');
      parts = [];
      size = 0;
      from = end + 1;
      let message;
      try {
        message = JSON.parse(line);
      } catch (e) {
        return socket.destroy();
      }
      if (message && typeof message === 'object') onMessage(message);
    }
  });
  return reader;
}

const failed = (message, code) => Object.assign(new Error(message), { code });

// Connects to the holder a record names and does the handshake. Resolves with { socket, hello, onMessage(fn) }. Rejects with
// code ENOENT or ECONNREFUSED when nothing listens, EAUTH when what listens does not know the secret, ETIMEDOUT or ECLOSED.
function connect(record, timeoutMs = HANDSHAKE_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(record.pipe);
    const mine = nonce();
    let theirs = null;
    let handler = null;
    let settled = false;
    const early = []; // messages that came in the same chunk as the ok
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(failed('the session did not answer', 'ETIMEDOUT')), timeoutMs);
    socket.on('error', (err) => fail(err));
    socket.on('close', () => fail(failed('the session closed the connection', 'ECLOSED')));
    const reader = receive(socket, (message) => {
      if (settled) {
        if (handler) handler(message);
        else early.push(message);
      } else if (theirs === null) {
        if (typeof message.nonce !== 'string' || !proves(message.proof, record.secret, 'holder', mine, message.nonce)) {
          fail(failed('the session did not prove it is ours', 'EAUTH'));
          return;
        }
        theirs = message.nonce;
        send(socket, { proof: proof(record.secret, 'client', mine, theirs) });
      } else if (message.ok === true) {
        settled = true;
        clearTimeout(timer);
        reader.limit = MESSAGE_BYTES;
        resolve({
          socket,
          hello: message,
          onMessage(fn) {
            handler = fn;
            while (early.length) fn(early.shift());
          },
        });
      }
    });
    socket.on('connect', () => send(socket, { nonce: mine }));
  });
}

// The holder's end of the handshake on a new connection. Calls onTrusted(socket, onMessage) once the client has proved itself.
// Until then nothing but the holder's nonce and proof is written.
function accept(socket, secret, hello, onTrusted) {
  const mine = nonce();
  let theirs = null;
  let handler = null;
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => clearTimeout(timer));
  const reader = receive(socket, (message) => {
    if (handler) {
      handler(message);
    } else if (theirs === null) {
      if (typeof message.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(message.nonce)) return socket.destroy();
      theirs = message.nonce;
      send(socket, { nonce: mine, proof: proof(secret, 'holder', theirs, mine) });
    } else {
      if (!proves(message.proof, secret, 'client', theirs, mine)) return socket.destroy();
      clearTimeout(timer);
      reader.limit = MESSAGE_BYTES;
      handler = onTrusted(socket);
      send(socket, { ok: true, ...hello });
    }
  });
}

// The record of one session, or null when there is none or it cannot be read.
function readRecord(file) {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    return r && typeof r.pipe === 'string' && typeof r.secret === 'string' ? r : null;
  } catch (e) {
    return null;
  }
}

module.exports = { connect, accept, send, readRecord, proof };
