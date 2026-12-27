'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * A certificate this PC signs itself (X.509, ECDSA P-256), for the phone API
 * (remoteAccess.js). Nobody vouches for it: a phone knows it by its
 * fingerprint, which it gets when you pair it. Node can sign one but not
 * write one, so its DER is put together here.
 */

const crypto = require('crypto');

const YEARS = 10;

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const n = body.length;
  const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const seq = (...parts) => der(0x30, ...parts);
function oid(a, b, ...rest) {
  const bytes = [a * 40 + b];
  for (const n of rest) {
    const low = [n & 127];
    for (let v = n >> 7; v; v >>= 7) low.unshift((v & 127) | 128);
    bytes.push(...low);
  }
  return der(0x06, Buffer.from(bytes));
}
const time = (at) => der(0x17, Buffer.from(at.toISOString().replace(/^..|[-:T]|\.\d+/g, ''))); // YYMMDDhhmmssZ

/** @returns {{ key: string, cert: string }} both as PEM */
function selfSigned(name = 'WebLLM', at = new Date()) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, and without a leading zero
  at = new Date(at.getTime() - 86400000); // for a phone whose clock is behind
  const end = new Date(at);
  end.setUTCFullYear(end.getUTCFullYear() + YEARS);
  const how = seq(oid(1, 2, 840, 10045, 4, 3, 2)); // ecdsa-with-SHA256
  const who = seq(der(0x31, seq(oid(2, 5, 4, 3), der(0x0c, Buffer.from(name)))));
  const alt = seq(oid(2, 5, 29, 17), der(0x04, seq(der(0x82, Buffer.from('webllm.local')))));
  const body = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), how, who, seq(time(at), time(end)), who,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(alt)));
  const whole = seq(body, how, der(0x03, Buffer.from([0]), crypto.sign('sha256', body, privateKey)));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: '-----BEGIN CERTIFICATE-----\n' + whole.toString('base64').replace(/.{64}/g, '$&\n').trimEnd() + '\n-----END CERTIFICATE-----\n'
  };
}
/** SHA-256 of the certificate, in lower-case hex. */
const fingerprint = (cert) => new crypto.X509Certificate(cert).fingerprint256.replace(/:/g, '').toLowerCase();

module.exports = { selfSigned, fingerprint };
