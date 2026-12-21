'use strict';

const fs = require('node:fs');
const path = require('node:path');

const env = process.env;
const dockerDirKey = 'GARDEN_AUTH_DOCKER_CONFIG';
const dockerDirPrefix = 'garden-docker-';
const gitDirKey = 'GARDEN_AUTH_GIT_CONFIG';
const gitOriginKey = 'GARDEN_AUTH_GIT_ORIGIN';
const gitDirPrefix = 'garden-git-';
// A nonempty auth map disables Docker's automatic discovery of host credential helpers.
const noDockerAuth = { 'garden-auth.invalid': {} };
const validTargets = new Set(['garden', 'docker', 'git', 's3']);

class AuthError extends Error {}

function runnerFile(name) {
  const value = env[name];
  if (!value || !path.isAbsolute(value) || /[\r\n]/.test(value)) {
    throw new AuthError(`Run this script in a GitHub Actions job with ${name} available.`);
  }
  return value;
}

function managedDirectory(directory, prefix, label) {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (path.dirname(directory) !== fs.realpathSync(runnerFile('RUNNER_TEMP')) ||
      !new RegExp(`^${escaped}[A-Za-z0-9]{6}$`).test(path.basename(directory))) {
    throw new AuthError(`Invalid Monoid Garden job ${label} directory.`);
  }
  return directory;
}

function writeAtomic(filePath, content) {
  const staging = `${filePath}.tmp`;
  try {
    fs.writeFileSync(staging, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(staging, filePath);
  } finally {
    fs.rmSync(staging, { force: true });
  }
}

function writeDockerConfig(directory, auths) {
  writeAtomic(path.join(directory, 'config.json'), JSON.stringify({ auths }) + '\n');
}

function writeGitCredentials(directory, content) {
  writeAtomic(path.join(directory, 'credentials'), content);
}

function appendEnv(entries) {
  let payload = '';
  for (const [key, value] of entries) {
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      throw new AuthError(`Invalid environment entry for ${key}.`);
    }
    payload += `${key}=${value}\n`;
  }
  fs.appendFileSync(runnerFile('GITHUB_ENV'), payload);
}

function prepareDocker() {
  const previous = env[dockerDirKey];
  const directory = previous
    ? managedDirectory(previous, dockerDirPrefix, 'Docker configuration')
    : fs.mkdtempSync(path.join(fs.realpathSync(runnerFile('RUNNER_TEMP')), dockerDirPrefix));
  if (!fs.lstatSync(directory).isDirectory()) {
    throw new AuthError('Monoid Garden job Docker configuration is unavailable.');
  }
  try {
    // Remove prior credentials before checking inputs or talking to either server.
    // Keep the directory so Buildx state and installed plugins survive re-login.
    fs.rmSync(path.join(directory, 'config.json'), { force: true });
    writeDockerConfig(directory, noDockerAuth);
    if (!previous) {
      // Only the first invocation owns cleanup. Later action post hooks must
      // leave the directory available to Buildx's post hook.
      fs.appendFileSync(runnerFile('GITHUB_STATE'), `${dockerDirKey}=${directory}\n`);
    }
    appendEnv([
      [dockerDirKey, directory],
      ['DOCKER_CONFIG', directory],
      ['DOCKER_AUTH_CONFIG', ''],
    ]);
    return directory;
  } catch (error) {
    if (!previous) fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function prepareGit() {
  const previous = env[gitDirKey];
  const directory = previous
    ? managedDirectory(previous, gitDirPrefix, 'Git configuration')
    : fs.mkdtempSync(path.join(fs.realpathSync(runnerFile('RUNNER_TEMP')), gitDirPrefix));
  if (!fs.lstatSync(directory).isDirectory()) {
    throw new AuthError('Monoid Garden job Git configuration is unavailable.');
  }
  try {
    // Clear prior credentials before checking inputs or talking to either server.
    fs.rmSync(path.join(directory, 'credentials'), { force: true });
    writeGitCredentials(directory, '');
    if (!previous) {
      fs.appendFileSync(runnerFile('GITHUB_STATE'), `${gitDirKey}=${directory}\n`);
    }
    appendEnv([[gitDirKey, directory]]);
    return directory;
  } catch (error) {
    if (!previous) fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function configureGitEnv(directory, origin) {
  if (env[gitDirKey] === directory && env[gitOriginKey] === origin.origin) {
    return;
  }
  const rawCount = env.GIT_CONFIG_COUNT ?? '';
  let count = 0;
  if (rawCount !== '') {
    if (!/^[0-9]+$/.test(rawCount)) {
      throw new AuthError('Invalid GIT_CONFIG_COUNT in job environment.');
    }
    count = Number(rawCount);
  }
  const credFile = path.join(directory, 'credentials');
  const quoted = `'${credFile.replaceAll("'", "'\\''")}'`;
  const key = `credential.${origin.origin}.helper`;
  appendEnv([
    [gitOriginKey, origin.origin],
    [`GIT_CONFIG_KEY_${count}`, key],
    [`GIT_CONFIG_VALUE_${count}`, ''],
    [`GIT_CONFIG_KEY_${count + 1}`, key],
    [`GIT_CONFIG_VALUE_${count + 1}`, `store --file=${quoted}`],
    ['GIT_CONFIG_COUNT', String(count + 2)],
  ]);
}

function prepareTarget(target) {
  if (target === 'garden') {
    appendEnv([['GARDEN_TOKEN', '']]);
    return null;
  }
  if (target === 'docker') {
    return prepareDocker();
  }
  if (target === 'git') {
    return prepareGit();
  }
  if (target === 's3') {
    appendEnv([
      ['AWS_ACCESS_KEY_ID', ''],
      ['AWS_SECRET_ACCESS_KEY', ''],
      ['AWS_SESSION_TOKEN', ''],
      ['AWS_ENDPOINT_URL_S3', ''],
    ]);
    return null;
  }
  throw new AuthError('Set target to one of: garden, docker, git, s3.');
}

function originFrom(input) {
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/.test(input)) {
    throw new AuthError('Monoid Garden origin must be an HTTPS origin without a path, query or credentials.');
  }
  try {
    return new URL(input);
  } catch {
    throw new AuthError('Invalid Monoid Garden HTTPS origin.');
  }
}

function parseGrants(raw) {
  const parts = (raw ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    throw new AuthError('Set one or more grant names.');
  }
  const unique = [];
  const seen = new Set();
  for (const name of parts) {
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)) {
      throw new AuthError('Grant names must use lowercase letters, digits, and internal hyphens.');
    }
    if (!seen.has(name)) {
      seen.add(name);
      unique.push(name);
    }
  }
  return unique;
}

function parseAudience(raw) {
  const audience = (raw ?? '').trim();
  if (!audience || /\s/.test(audience) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(audience)) {
    throw new AuthError('Set the exact Monoid Garden OIDC audience.');
  }
  return audience;
}

function githubEndpoint(audience) {
  let url;
  try {
    url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  } catch {
    throw new AuthError('GitHub OIDC is unavailable. Set job permissions: id-token: write.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new AuthError('Invalid GitHub OIDC request environment.');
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
    throw new AuthError(`${service} request failed.`);
  }
  if (response.status !== 200) {
    if (service === 'Monoid Garden' && response.status === 403) explainRuleMismatch();
    throw new AuthError(`${service} rejected the request (HTTP ${response.status}).`);
  }
  try {
    return await response.json();
  } catch {
    throw new AuthError(`${service} returned invalid JSON.`);
  }
}

function mask(value) {
  const escaped = value
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
  console.log(`::add-mask::${escaped}`);
}

function validGrantsResponse(returned, requested) {
  if (!Array.isArray(returned) || returned.length !== requested.length) {
    return false;
  }
  const returnedSet = new Set();
  for (const item of returned) {
    if (typeof item !== 'string' || item.length === 0 || returnedSet.has(item)) {
      return false;
    }
    returnedSet.add(item);
  }
  return requested.every((name) => returnedSet.has(name));
}

async function authenticate() {
  const target = (env.INPUT_TARGET || 'garden').trim();
  if (!validTargets.has(target)) {
    throw new AuthError('Set target to one of: garden, docker, git, s3.');
  }
  const directory = prepareTarget(target);

  const workspace = (env.INPUT_WORKSPACE ?? '').trim();
  const rule = (env.INPUT_RULE ?? '').trim();
  const grants = parseGrants(env.INPUT_GRANTS);
  const audience = parseAudience(env.INPUT_AUDIENCE);
  const origin = originFrom((env.INPUT_ORIGIN || 'https://monoid.garden').trim());
  if (!/^[a-z0-9-]{3,63}$/.test(workspace) ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(rule)) {
    throw new AuthError('Set a valid Monoid Garden workspace slug and rule name.');
  }

  const identity = await requestJson(githubEndpoint(audience), {
    headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  }, 'GitHub OIDC');
  if (typeof identity?.value !== 'string' ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(identity.value)) {
    throw new AuthError('GitHub OIDC returned an invalid token.');
  }
  mask(identity.value);

  const format = target === 's3' ? 's3' : 'garden';
  const credential = await requestJson(new URL('/api/v1/auth/oidc/exchange', origin), {
    method: 'POST',
    headers: { authorization: `Bearer ${identity.value}`, 'content-type': 'application/json' },
    body: JSON.stringify({ workspace, rule, grants, format }),
  }, 'Monoid Garden');

  if (!Number.isSafeInteger(credential?.expires_in) || credential.expires_in <= 0 ||
      !validGrantsResponse(credential?.grants, grants)) {
    throw new AuthError('Monoid Garden returned invalid credentials.');
  }

  if (format === 's3') {
    if (typeof credential.access_key_id !== 'string' || !/^[!-~]+$/.test(credential.access_key_id) ||
        typeof credential.secret_access_key !== 'string' || !/^[!-~]+$/.test(credential.secret_access_key) ||
        typeof credential.session_token !== 'string' || !/^[!-~]+$/.test(credential.session_token)) {
      throw new AuthError('Monoid Garden returned invalid S3 credentials.');
    }
    mask(credential.access_key_id);
    mask(credential.secret_access_key);
    mask(credential.session_token);
    appendEnv([
      ['AWS_ACCESS_KEY_ID', credential.access_key_id],
      ['AWS_SECRET_ACCESS_KEY', credential.secret_access_key],
      ['AWS_SESSION_TOKEN', credential.session_token],
      ['AWS_ENDPOINT_URL_S3', `${origin.origin}/s3`],
    ]);
    console.log('Monoid Garden temporary S3 credentials are available for this job.');
    return;
  }

  if (credential.token_type !== 'Bearer' ||
      typeof credential.access_token !== 'string' ||
      !/^[!-~]+$/.test(credential.access_token)) {
    throw new AuthError('Monoid Garden returned invalid credentials.');
  }
  mask(credential.access_token);

  if (target === 'garden') {
    appendEnv([
      ['GARDEN_TOKEN', credential.access_token],
      ['GARDEN_ORIGIN', origin.origin],
    ]);
    console.log('Monoid Garden credentials are available in GARDEN_TOKEN for this job.');
    return;
  }

  if (target === 'docker') {
    const auth = Buffer.from(`garden:${credential.access_token}`).toString('base64');
    mask(auth);
    writeDockerConfig(directory, { [origin.host]: { auth } });
    console.log('Monoid Garden registry credentials are available to Docker for this job.');
    return;
  }

  configureGitEnv(directory, origin);
  writeGitCredentials(directory, `https://garden:${encodeURIComponent(credential.access_token)}@${origin.host}\n`);
  console.log('Monoid Garden Git credentials are available for this job.');
}

function fail(error) {
  console.error(error instanceof AuthError
    ? error.message
    : 'Could not update the Monoid Garden job authentication state.');
  process.exitCode = 1;
}

function cleanup() {
  try {
    const dockerDir = env[`STATE_${dockerDirKey}`];
    if (dockerDir) {
      fs.rmSync(managedDirectory(dockerDir, dockerDirPrefix, 'Docker configuration'), {
        recursive: true,
        force: true,
      });
    }
    const gitDir = env[`STATE_${gitDirKey}`];
    if (gitDir) {
      fs.rmSync(managedDirectory(gitDir, gitDirPrefix, 'Git configuration'), {
        recursive: true,
        force: true,
      });
    }
  } catch (error) {
    fail(error);
  }
}

module.exports = { cleanup };
if (require.main === module) authenticate().catch(fail);
