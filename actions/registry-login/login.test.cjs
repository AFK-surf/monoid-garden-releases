'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('OIDC exchange, fail-closed re-login, and action cleanup', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-login-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const cert = path.join(temp, 'cert.pem');
  const key = path.join(temp, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });

  const jwt = 'fake.oidc.jwt';
  const requestToken = 'example-request-token';
  const password = 'gdn_oci_example-temporary-password';
  const encoded = Buffer.from(`garden-actions:${password}`).toString('base64');
  const workflowRef = 'example-org/example-repo/.github/workflows/publish images.yml@refs/heads/main';
  const requests = [];
  let mode = 'allow';
  const server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) },
    async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const url = new URL(req.url, origin);
      requests.push([req.method, url.pathname, [...url.searchParams], req.headers.authorization,
        Buffer.concat(chunks).toString()]);
      const send = (status, json) => res.writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(json));
      const redirect = () => res.writeHead(307, { location: '/unexpected' }).end();
      if (url.pathname === '/oidc') {
        if (mode === 'oidc-redirect') redirect();
        else send(200, { value: jwt });
      } else if (url.pathname === '/api/v1/auth/registry/github-actions') {
        if (mode === 'garden-redirect') redirect();
        else if (mode === 'deny') send(403, { error: password });
        else send(200, { username: 'garden-actions', password, expires_in: 600 });
      } else {
        send(404, { error: 'unexpected request' });
      }
    });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `https://127.0.0.1:${server.address().port}`;
  const githubEnv = path.join(temp, 'github-env');
  const githubState = path.join(temp, 'github-state');
  const ambient = path.join(temp, 'ambient-docker');
  fs.mkdirSync(ambient);
  fs.writeFileSync(path.join(ambient, 'config.json'), 'untouched');
  const fixtureEnv = {
    RUNNER_TEMP: temp, GITHUB_ENV: githubEnv, GITHUB_STATE: githubState,
    DOCKER_CONFIG: ambient, DOCKER_AUTH_CONFIG: 'ambient docker credentials',
    ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/oidc?api-version=1.0&audience=old`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken, NODE_EXTRA_CA_CERTS: cert,
    INPUT_WORKSPACE: 'test-workspace', INPUT_RULE: 'publish-images', INPUT_ORIGIN: `${origin}/`,
    GITHUB_REPOSITORY_OWNER_ID: '12345', GITHUB_REPOSITORY_ID: '67890',
    GITHUB_WORKFLOW_REF: workflowRef,
  };
  const invoke = async (script, variables) => {
    const child = spawn(process.execPath, [path.join(__dirname, script)], {
      env: variables,
    });
    let logs = '';
    for (const output of [child.stdout, child.stderr]) {
      output.setEncoding('utf8');
      output.on('data', (chunk) => { logs += chunk; });
    }
    const [status, signal] = await once(child, 'close');
    assert.equal(signal, null);
    const masks = [];
    const lines = logs.trimEnd().split('\n').filter((line) => {
      if (!line.startsWith('::add-mask::')) return true;
      const value = line.slice('::add-mask::'.length);
      assert.ok([jwt, password, encoded].includes(value), 'unsafe mask command');
      masks.push(value);
      return false;
    });
    const diagnostics = lines.join('\n');
    for (const secret of [jwt, requestToken, password, encoded]) {
      assert.ok(!diagnostics.includes(secret));
    }
    return { status, lines, masks };
  };
  const envFile = (file) => Object.fromEntries(fs.readFileSync(file, 'utf8')
    .trimEnd().split('\n').map((line) => line.split('=')));

  const login = await invoke('login.cjs', fixtureEnv);
  assert.equal(login.status, 0);
  assert.deepEqual(login.masks, [jwt, password, encoded]);
  const runnerEnv = envFile(githubEnv);
  const directory = runnerEnv.DOCKER_CONFIG;
  const stateKey = 'GARDEN_REGISTRY_DOCKER_CONFIG';
  assert.equal(runnerEnv[stateKey], directory);
  assert.equal(runnerEnv.DOCKER_AUTH_CONFIG, '');
  assert.equal(envFile(githubState)[stateKey], directory);
  assert.equal(path.dirname(directory), fs.realpathSync(temp));
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(path.join(ambient, 'config.json'), 'utf8'), 'untouched');
  const config = path.join(directory, 'config.json');
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(config)).auths, { [new URL(origin).host]: { auth: encoded } });
  assert.deepEqual(requests, [
    ['GET', '/oidc', [['api-version', '1.0'], ['audience', `${origin}/registry/test-workspace`]],
      `Bearer ${requestToken}`, ''],
    ['POST', '/api/v1/auth/registry/github-actions', [], `Bearer ${jwt}`,
      JSON.stringify({ workspace: 'test-workspace', rule: 'publish-images' })],
  ]);

  const reused = { ...fixtureEnv, ...runnerEnv, GITHUB_STATE: path.join(temp, 'next-state') };
  const buildx = path.join(directory, 'buildx');
  fs.mkdirSync(buildx);
  fs.writeFileSync(path.join(buildx, 'current'), 'test-builder');
  for (const failure of ['bad-input', 'oidc-redirect', 'garden-redirect', 'deny']) {
    mode = 'allow';
    assert.equal((await invoke('login.cjs', reused)).status, 0);
    requests.length = 0;
    mode = failure;
    const callEnv = failure === 'bad-input' ? { ...reused, INPUT_ORIGIN: origin + '/bad' } : reused;
    const result = await invoke('login.cjs', callEnv);
    assert.equal(result.status, 1);
    assert.deepEqual(result.masks, ['garden-redirect', 'deny'].includes(failure) ? [jwt] : []);
    if (failure === 'deny') assert.ok(result.lines.includes(`12345 67890 ${workflowRef}`));
    assert.equal(requests.length, { 'bad-input': 0, 'oidc-redirect': 1, 'garden-redirect': 2, deny: 2 }[failure]);
    assert.deepEqual(JSON.parse(fs.readFileSync(config)).auths, { 'garden-registry.invalid': {} });
    assert.equal(fs.readFileSync(path.join(buildx, 'current'), 'utf8'), 'test-builder');
    assert.ok(!fs.existsSync(reused.GITHUB_STATE));
  }

  const invalidRef = await invoke('login.cjs', {
    ...reused, GITHUB_WORKFLOW_REF: `${workflowRef}\n::notice::unexpected`,
  });
  assert.equal(invalidRef.status, 1);
  assert.deepEqual(invalidRef.lines, ['Monoid Garden rejected the request (HTTP 403).']);

  assert.equal((await invoke('post.cjs', reused)).status, 0);
  assert.ok(fs.existsSync(directory), 'a later post hook must leave the directory for Buildx');
  assert.equal((await invoke('post.cjs', { ...reused, [`STATE_${stateKey}`]: directory })).status, 0);
  assert.ok(!fs.existsSync(directory));
});
