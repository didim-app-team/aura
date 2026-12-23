'use strict';

const assert = require('assert');
const { natsTlsOptions } = require('./nats-tls');

const all = { NATS_TLS_CA_FILE: '/c/ca.pem', NATS_TLS_CERT_FILE: '/c/cert.pem', NATS_TLS_KEY_FILE: '/c/key.pem' };

assert.deepStrictEqual(natsTlsOptions({}), { tls: null });
assert.deepStrictEqual(natsTlsOptions({ NATS_TLS_CA_FILE: '' }), { tls: null });
assert.deepStrictEqual(natsTlsOptions(all), {
  tls: { caFile: '/c/ca.pem', certFile: '/c/cert.pem', keyFile: '/c/key.pem' },
});
for (const name of Object.keys(all)) {
  assert.throws(() => natsTlsOptions({ ...all, [name]: '' }), new RegExp(`nats_tls_incomplete:${name}$`));
}
console.log('nats-tls.selftest: PASS');
