'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

function parseEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const result = {};
  for (const line of fs.readFileSync(file, 'utf8').trimEnd().split('\n')) {
    if (!line) continue;
    const idx = line.indexOf('=');
    assert.ok(idx > 0, `malformed env line: ${line}`);
    result[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return result;
}

function gitCredentialFill(envVars, url) {
  const u = new URL(url);
  const input = `protocol=${u.protocol.slice(0, -1)}\nhost=${u.host}\n\n`;
  try {
    return execFileSync('git', ['credential', 'fill'], {
      env: { ...envVars, GIT_TERMINAL_PROMPT: '0', PATH: process.env.PATH },
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    return error.stdout ?? '';
  }
}

test('OIDC exchange across garden, docker, git, and s3 targets without interference or leakage', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'garden-auth-test-'));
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
  const gardenToken = 'gdn_oidc_example-garden-token';
  const dockerToken = 'gdn_oidc_example-docker-token';
  const dockerEncoded = Buffer.from(`garden:${dockerToken}`).toString('base64');
  const gitToken = 'gdn_oidc_example-git-token+slash/eq=';
  const s3KeyId = 'GDNS3TMPEXAMPLEKEYID';
  const s3Secret = 'example-temporary-s3-secret-key';
  const s3Session = 'example-temporary-s3-session-token';
  const workflowRef = 'example-org/example-repo/.github/workflows/release.yml@refs/tags/v1.0.0';
  const allSecrets = [
    jwt, requestToken, gardenToken, dockerToken, dockerEncoded,
    gitToken, s3KeyId, s3Secret, s3Session,
  ];

  const requests = [];
  let mode = 'allow';
  let nextGardenToken = gardenToken;

  const server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) },
    async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const url = new URL(req.url, origin);
      const rawBody = Buffer.concat(chunks).toString();
      requests.push([req.method, url.pathname, [...url.searchParams], req.headers.authorization, rawBody]);
      const send = (status, json) => res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      }).end(JSON.stringify(json));
      const redirect = () => res.writeHead(307, { location: '/unexpected' }).end();

      if (url.pathname === '/oidc') {
        if (mode === 'oidc-redirect') redirect();
        else send(200, { value: jwt });
      } else if (url.pathname === '/api/v1/auth/oidc/exchange') {
        if (mode === 'garden-redirect') {
          redirect();
        } else if (mode === 'deny') {
          send(403, { error: 'forbidden', detail: gardenToken });
        } else if (mode === 'grant-mismatch') {
          const body = JSON.parse(rawBody);
          send(200, {
            access_token: nextGardenToken,
            token_type: 'Bearer',
            expires_in: 900,
            grants: [...body.grants, 'unexpected'],
          });
        } else {
          const body = JSON.parse(rawBody);
          if (body.format === 's3') {
            send(200, {
              access_key_id: s3KeyId,
              secret_access_key: s3Secret,
              session_token: s3Session,
              expires_in: 900,
              grants: body.grants,
            });
          } else {
            send(200, {
              access_token: nextGardenToken,
              token_type: 'Bearer',
              expires_in: 900,
              grants: body.grants,
            });
          }
        }
      } else {
        send(404, { error: 'unexpected request' });
      }
    });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `https://127.0.0.1:${server.address().port}`;
  const audience = `${origin}/oidc/01900000-0000-7000-8000-000000000001`;

  const ambientDocker = path.join(temp, 'ambient-docker');
  fs.mkdirSync(ambientDocker);
  fs.writeFileSync(path.join(ambientDocker, 'config.json'), 'untouched');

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
      assert.ok(allSecrets.includes(value), `unexpected mask value: ${value}`);
      masks.push(value);
      return false;
    });
    const diagnostics = lines.join('\n');
    for (const secret of allSecrets) {
      assert.ok(!diagnostics.includes(secret), 'secret leaked in diagnostics');
    }
    return { status, lines, masks };
  };

  let jobEnv = {
    RUNNER_TEMP: temp,
    DOCKER_CONFIG: ambientDocker,
    DOCKER_AUTH_CONFIG: 'ambient docker credentials',
    ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/oidc?api-version=1.0&audience=old`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken,
    NODE_EXTRA_CA_CERTS: cert,
    GITHUB_REPOSITORY_OWNER_ID: '12345',
    GITHUB_REPOSITORY_ID: '67890',
    GITHUB_WORKFLOW_REF: workflowRef,
  };

  const runStep = async (inputs, script = 'auth.cjs') => {
    const githubEnv = path.join(temp, `github-env-${Math.random().toString(36).slice(2)}`);
    const githubState = path.join(temp, `github-state-${Math.random().toString(36).slice(2)}`);
    const result = await invoke(script, {
      ...jobEnv,
      GITHUB_ENV: githubEnv,
      GITHUB_STATE: githubState,
      ...inputs,
    });
    const exported = parseEnvFile(githubEnv);
    const state = parseEnvFile(githubState);
    jobEnv = { ...jobEnv, ...exported };
    return { ...result, exported, state };
  };

  const baseInputs = {
    INPUT_WORKSPACE: 'example-workspace',
    INPUT_RULE: 'release',
    INPUT_AUDIENCE: audience,
    INPUT_ORIGIN: `${origin}/`,
  };

  // 1. Default target: garden
  nextGardenToken = gardenToken;
  const gardenStep = await runStep({
    ...baseInputs,
    INPUT_GRANTS: 'source\n  archive  source',
  });
  assert.equal(gardenStep.status, 0);
  assert.deepEqual(gardenStep.masks, [jwt, gardenToken]);
  assert.equal(jobEnv.GARDEN_TOKEN, gardenToken);
  assert.equal(jobEnv.GARDEN_ORIGIN, origin);
  assert.equal(jobEnv.DOCKER_CONFIG, ambientDocker);
  assert.deepEqual(requests, [
    ['GET', '/oidc', [['api-version', '1.0'], ['audience', audience]], `Bearer ${requestToken}`, ''],
    ['POST', '/api/v1/auth/oidc/exchange', [], `Bearer ${jwt}`,
      JSON.stringify({ workspace: 'example-workspace', rule: 'release', grants: ['source', 'archive'], format: 'garden' })],
  ]);

  // 2. Target: docker (must not disturb GARDEN_TOKEN)
  requests.length = 0;
  nextGardenToken = dockerToken;
  const dockerStep = await runStep({
    ...baseInputs,
    INPUT_GRANTS: 'publish',
    INPUT_TARGET: 'docker',
  });
  assert.equal(dockerStep.status, 0);
  assert.deepEqual(dockerStep.masks, [jwt, dockerToken, dockerEncoded]);
  assert.equal(jobEnv.GARDEN_TOKEN, gardenToken, 'docker target must not touch GARDEN_TOKEN');
  const dockerDir = jobEnv.DOCKER_CONFIG;
  assert.equal(jobEnv.GARDEN_AUTH_DOCKER_CONFIG, dockerDir);
  assert.equal(jobEnv.DOCKER_AUTH_CONFIG, '');
  assert.equal(dockerStep.state.GARDEN_AUTH_DOCKER_CONFIG, dockerDir);
  assert.equal(path.dirname(dockerDir), fs.realpathSync(temp));
  assert.equal(fs.statSync(dockerDir).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(path.join(ambientDocker, 'config.json'), 'utf8'), 'untouched');
  const dockerConfig = path.join(dockerDir, 'config.json');
  assert.equal(fs.statSync(dockerConfig).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(dockerConfig, 'utf8')).auths, {
    [new URL(origin).host]: { auth: dockerEncoded },
  });

  // 3. Target: git (must not disturb GARDEN_TOKEN or DOCKER_CONFIG, and must not leak to external hosts)
  requests.length = 0;
  nextGardenToken = gitToken;
  const gitStep = await runStep({
    ...baseInputs,
    INPUT_GRANTS: 'source',
    INPUT_TARGET: 'git',
  });
  assert.equal(gitStep.status, 0);
  assert.deepEqual(gitStep.masks, [jwt, gitToken]);
  assert.equal(jobEnv.GARDEN_TOKEN, gardenToken, 'git target must not touch GARDEN_TOKEN');
  assert.equal(jobEnv.DOCKER_CONFIG, dockerDir, 'git target must not touch DOCKER_CONFIG');
  const gitDir = jobEnv.GARDEN_AUTH_GIT_CONFIG;
  assert.equal(gitStep.state.GARDEN_AUTH_GIT_CONFIG, gitDir);
  assert.equal(fs.statSync(gitDir).mode & 0o777, 0o700);
  const gitCreds = path.join(gitDir, 'credentials');
  assert.equal(fs.statSync(gitCreds).mode & 0o777, 0o600);
  assert.equal(gitCredentialFill(jobEnv, origin),
    `protocol=https\nhost=${new URL(origin).host}\nusername=garden\npassword=${gitToken}\n`);
  const foreignFill = gitCredentialFill(jobEnv, 'https://github.com');
  assert.ok(!foreignFill.includes(gitToken), 'git credentials must never leak to external hosts');
  const otherPortFill = gitCredentialFill(jobEnv, `https://127.0.0.1:${server.address().port + 1}`);
  assert.ok(!otherPortFill.includes(gitToken), 'git credentials must never leak to another port');

  // 4. Target: s3 (must not disturb garden, docker, or git)
  requests.length = 0;
  const s3Step = await runStep({
    ...baseInputs,
    INPUT_GRANTS: 'archive',
    INPUT_TARGET: 's3',
  });
  assert.equal(s3Step.status, 0);
  assert.deepEqual(s3Step.masks, [jwt, s3KeyId, s3Secret, s3Session]);
  assert.equal(jobEnv.AWS_ACCESS_KEY_ID, s3KeyId);
  assert.equal(jobEnv.AWS_SECRET_ACCESS_KEY, s3Secret);
  assert.equal(jobEnv.AWS_SESSION_TOKEN, s3Session);
  assert.equal(jobEnv.AWS_ENDPOINT_URL_S3, `${origin}/s3`);
  assert.equal(jobEnv.GARDEN_TOKEN, gardenToken, 's3 target must not touch GARDEN_TOKEN');
  assert.equal(jobEnv.DOCKER_CONFIG, dockerDir, 's3 target must not touch DOCKER_CONFIG');
  assert.equal(requests[1][4], JSON.stringify({
    workspace: 'example-workspace',
    rule: 'release',
    grants: ['archive'],
    format: 's3',
  }));

  // 5. Fail-closed re-login per target without disturbing other targets
  const buildx = path.join(dockerDir, 'buildx');
  fs.mkdirSync(buildx);
  fs.writeFileSync(path.join(buildx, 'current'), 'test-builder');
  for (const failure of ['bad-input', 'oidc-redirect', 'garden-redirect', 'deny']) {
    mode = 'allow';
    nextGardenToken = dockerToken;
    assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: 'publish', INPUT_TARGET: 'docker' })).status, 0);
    requests.length = 0;
    mode = failure;
    const callInputs = failure === 'bad-input'
      ? { ...baseInputs, INPUT_GRANTS: 'publish', INPUT_TARGET: 'docker', INPUT_ORIGIN: `${origin}/bad` }
      : { ...baseInputs, INPUT_GRANTS: 'publish', INPUT_TARGET: 'docker' };
    const result = await runStep(callInputs);
    assert.equal(result.status, 1);
    assert.deepEqual(result.masks, ['garden-redirect', 'deny'].includes(failure) ? [jwt] : []);
    if (failure === 'deny') assert.ok(result.lines.includes(`12345 67890 ${workflowRef}`));
    assert.equal(requests.length, { 'bad-input': 0, 'oidc-redirect': 1, 'garden-redirect': 2, deny: 2 }[failure]);
    assert.deepEqual(JSON.parse(fs.readFileSync(dockerConfig, 'utf8')).auths, { 'garden-auth.invalid': {} });
    assert.equal(fs.readFileSync(path.join(buildx, 'current'), 'utf8'), 'test-builder');
    assert.deepEqual(result.state, {});
    // Other targets stay intact when docker re-login fails.
    assert.equal(jobEnv.GARDEN_TOKEN, gardenToken);
    assert.equal(jobEnv.AWS_SESSION_TOKEN, s3Session);
  }

  // Fail-closed for git, garden, and s3 individually
  mode = 'deny';
  assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: 'source', INPUT_TARGET: 'git' })).status, 1);
  assert.equal(fs.readFileSync(gitCreds, 'utf8'), '');
  assert.equal(gitCredentialFill(jobEnv, origin), '');

  assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: 'source', INPUT_TARGET: 'garden' })).status, 1);
  assert.equal(jobEnv.GARDEN_TOKEN, '');

  assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: 'archive', INPUT_TARGET: 's3' })).status, 1);
  assert.equal(jobEnv.AWS_ACCESS_KEY_ID, '');
  assert.equal(jobEnv.AWS_SECRET_ACCESS_KEY, '');
  assert.equal(jobEnv.AWS_SESSION_TOKEN, '');
  assert.equal(jobEnv.AWS_ENDPOINT_URL_S3, '');

  // Reject response grants mismatch
  mode = 'grant-mismatch';
  const mismatchStep = await runStep({ ...baseInputs, INPUT_GRANTS: 'source', INPUT_TARGET: 'garden' });
  assert.equal(mismatchStep.status, 1);
  assert.equal(jobEnv.GARDEN_TOKEN, '');

  // Reject empty grants, uppercase/underscore grants, missing audience, and invalid target; allow long valid grant names
  mode = 'allow';
  const longGrant = 'a'.repeat(80);
  nextGardenToken = gardenToken;
  const longGrantStep = await runStep({ ...baseInputs, INPUT_GRANTS: longGrant, INPUT_TARGET: 'garden' });
  assert.equal(longGrantStep.status, 0);
  assert.equal(jobEnv.GARDEN_TOKEN, gardenToken);
  assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: '   ', INPUT_TARGET: 'garden' })).status, 1);
  assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: 'Source', INPUT_TARGET: 'garden' })).status, 1);
  assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: 'bad_grant', INPUT_TARGET: 'garden' })).status, 1);
  assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: 'source', INPUT_AUDIENCE: '', INPUT_TARGET: 'garden' })).status, 1);
  assert.equal((await runStep({ ...baseInputs, INPUT_GRANTS: 'source', INPUT_TARGET: 'unknown' })).status, 1);

  // Sanitize workflow ref on 403
  mode = 'deny';
  const invalidRef = await runStep({
    ...baseInputs,
    INPUT_GRANTS: 'source',
    GITHUB_WORKFLOW_REF: `${workflowRef}\n::notice::unexpected`,
  });
  assert.equal(invalidRef.status, 1);
  assert.deepEqual(invalidRef.lines, ['Monoid Garden rejected the request (HTTP 403).']);

  // 6. Post cleanup: later post without state leaves dirs intact; owning posts remove their own dirs
  assert.equal((await invoke('post.cjs', { ...jobEnv })).status, 0);
  assert.ok(fs.existsSync(dockerDir), 'non-owning post must leave docker directory for Buildx');
  assert.ok(fs.existsSync(gitDir), 'non-owning post must leave git directory');

  assert.equal((await invoke('post.cjs', { ...jobEnv, STATE_GARDEN_AUTH_DOCKER_CONFIG: dockerDir })).status, 0);
  assert.ok(!fs.existsSync(dockerDir));
  assert.ok(fs.existsSync(gitDir), 'docker post must not remove git directory');

  assert.equal((await invoke('post.cjs', { ...jobEnv, STATE_GARDEN_AUTH_GIT_CONFIG: gitDir })).status, 0);
  assert.ok(!fs.existsSync(gitDir));
});
