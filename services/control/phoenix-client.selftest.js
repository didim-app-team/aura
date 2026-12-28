'use strict';

const assert = require('assert');
const http = require('http');
const { createPhoenixClient } = require('./phoenix-client');

async function main() {
  let logins = 0;
  let valid = '';
  let loginStatus = 204;
  const server = http.createServer((req, res) => {
    if (req.url === '/auth/login') {
      logins += 1;
      if (loginStatus === 204) {
        valid = `phoenix-access-token=t${logins}`;
        res.setHeader('set-cookie', [`${valid}; Path=/; HttpOnly`]);
      }
      res.statusCode = loginStatus;
      return res.end();
    }
    if (!valid || !(req.headers.cookie || '').includes(valid)) {
      res.statusCode = 401;
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ data: [{ id: 'd1' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.PHOENIX_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
  process.env.PHOENIX_ADMIN_PASSWORD = 'pw';
  delete process.env.PHOENIX_API_KEY;
  try {
    // Phoenix limits logins (429): many requests, also at the same time, share one.
    const client = createPhoenixClient();
    await Promise.all([client.listDatasets(), client.listExperiments('d1'), client.listDatasets()]);
    assert.deepStrictEqual(await client.listDatasets(), [{ id: 'd1' }]);
    assert.strictEqual(logins, 1);

    // The session ended: one new login, and the request still succeeds.
    valid = 'gone';
    assert.deepStrictEqual(await client.listDatasets(), [{ id: 'd1' }]);
    assert.strictEqual(logins, 2);

    // A refused login is not remembered, and its status is in the error.
    const other = createPhoenixClient();
    loginStatus = 429;
    await assert.rejects(other.listDatasets(), /^Error: phoenix_login_failed_429$/);
    loginStatus = 204;
    assert.deepStrictEqual(await other.listDatasets(), [{ id: 'd1' }]);
  } finally {
    server.close();
  }
  console.log('phoenix-client.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
