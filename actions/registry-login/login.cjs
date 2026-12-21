'use strict';

const fs = require('node:fs');
const path = require('node:path');

const env = process.env;
const directoryKey = 'GARDEN_REGISTRY_DOCKER_CONFIG';
const directoryPrefix = 'garden-registry-';
// A nonempty auth map disables Docker's automatic discovery of host credential helpers.
const noAuth = { 'garden-registry.invalid': {} };

class LoginError extends Error {}

function runnerFile(name) {
  const value = env[name];
  if (!value || !path.isAbsolute(value) || /[\r\n]/.test(value)) {
    throw new LoginError(`Run this script in a GitHub Actions job with ${name} available.`);
  }
  return value;
}

function managedDirectory(directory) {
  if (path.dirname(directory) !== fs.realpathSync(runnerFile('RUNNER_TEMP')) ||
      !/^garden-registry-[A-Za-z0-9]{6}$/.test(path.basename(directory))) {
    throw new LoginError('Invalid Monoid Garden job Docker configuration directory.');
  }
  return directory;
}

function writeConfig(directory, auths) {
  const staging = path.join(directory, 'config.json.tmp');
  try {
    fs.writeFileSync(staging, JSON.stringify({ auths }) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(staging, path.join(directory, 'config.json'));
  } finally {
    fs.rmSync(staging, { force: true });
  }
}

function prepareDocker() {
  const previous = env[directoryKey];
  const directory = previous
    ? managedDirectory(previous)
    : fs.mkdtempSync(path.join(fs.realpathSync(runnerFile('RUNNER_TEMP')), directoryPrefix));
  if (!fs.lstatSync(directory).isDirectory()) {
    throw new LoginError('Monoid Garden job Docker configuration is unavailable.');
  }
  try {
    // Remove prior credentials before checking inputs or talking to either server.
    // Keep the directory so Buildx state and installed plugins survive re-login.
    fs.rmSync(path.join(directory, 'config.json'), { force: true });
    writeConfig(directory, noAuth);
    if (!previous) {
      // Only the first invocation owns cleanup. Later action post hooks must
      // leave the directory available to Buildx's post hook.
      fs.appendFileSync(runnerFile('GITHUB_STATE'), `${directoryKey}=${directory}\n`);
    }
    fs.appendFileSync(runnerFile('GITHUB_ENV'),
      `${directoryKey}=${directory}\nDOCKER_CONFIG=${directory}\nDOCKER_AUTH_CONFIG=\n`);
    return directory;
  } catch (error) {
    if (!previous) fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function originFrom(input) {
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/.test(input)) {
    throw new LoginError('Monoid Garden origin must be an HTTPS origin without a path, query or credentials.');
  }
  try {
    return new URL(input);
  } catch {
    throw new LoginError('Invalid Monoid Garden HTTPS origin.');
  }
}

function githubEndpoint(audience) {
  let url;
  try {
    url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  } catch {
    throw new LoginError('GitHub OIDC is unavailable. Set job permissions: id-token: write.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new LoginError('Invalid GitHub OIDC request environment.');
  }
  url.searchParams.set('audience', audience);
  return url;
}

function explainRuleMismatch() {
  const [ownerId, repositoryId, workflowRef] = [
    env.GITHUB_REPOSITORY_OWNER_ID, env.GITHUB_REPOSITORY_ID, env.GITHUB_WORKFLOW_REF,
  ];
  if (/^[0-9]+$/.test(ownerId ?? '') && /^[0-9]+$/.test(repositoryId ?? '') &&
      workflowRef && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(workflowRef)) {
    console.error(`${ownerId} ${repositoryId} ${workflowRef}`);
  }
}

async function requestJson(url, options, service) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      redirect: 'manual',
      // Bound each credential request in case a peer accepts but stalls.
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new LoginError(`${service} request failed.`);
  }
  if (response.status !== 200) {
    if (service === 'Monoid Garden' && response.status === 403) explainRuleMismatch();
    throw new LoginError(`${service} rejected the request (HTTP ${response.status}).`);
  }
  try {
    return await response.json();
  } catch {
    throw new LoginError(`${service} returned invalid JSON.`);
  }
}

function mask(value) {
  console.log(`::add-mask::${value.replaceAll('%', '%25')}`);
}

async function login() {
  const directory = prepareDocker();
  const workspace = env.INPUT_WORKSPACE;
  const rule = env.INPUT_RULE;
  const origin = originFrom(env.INPUT_ORIGIN || 'https://monoid.garden');
  if (!/^[a-z0-9-]{3,63}$/.test(workspace ?? '') ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(rule ?? '')) {
    throw new LoginError('Set a valid Monoid Garden workspace slug and rule name.');
  }

  const audience = `${origin.origin}/registry/${workspace}`;
  const identity = await requestJson(githubEndpoint(audience), {
    headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  }, 'GitHub OIDC');
  if (typeof identity?.value !== 'string' ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(identity.value)) {
    throw new LoginError('GitHub OIDC returned an invalid token.');
  }

  mask(identity.value);
  const credential = await requestJson(new URL('/api/v1/auth/registry/github-actions', origin), {
    method: 'POST',
    headers: { authorization: `Bearer ${identity.value}`, 'content-type': 'application/json' },
    body: JSON.stringify({ workspace, rule }),
  }, 'Monoid Garden');
  if (credential?.username !== 'garden-actions' ||
      typeof credential.password !== 'string' || !/^gdn_oci_[!-~]+$/.test(credential.password) ||
      !Number.isSafeInteger(credential.expires_in) || credential.expires_in <= 0) {
    throw new LoginError('Monoid Garden returned invalid credentials.');
  }

  const auth = Buffer.from(`${credential.username}:${credential.password}`).toString('base64');
  mask(credential.password);
  mask(auth);
  writeConfig(directory, { [origin.host]: { auth } });
  console.log('Monoid Garden registry credentials are available to Docker for this job.');
}

function fail(error) {
  console.error(error instanceof LoginError
    ? error.message
    : 'Could not update the Monoid Garden job Docker configuration.');
  process.exitCode = 1;
}

function cleanup() {
  try {
    const directory = env[`STATE_${directoryKey}`];
    if (directory) fs.rmSync(managedDirectory(directory), { recursive: true, force: true });
  } catch (error) {
    fail(error);
  }
}

module.exports = { cleanup };
if (require.main === module) login().catch(fail);
