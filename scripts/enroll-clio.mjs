import { execFileSync } from 'node:child_process';

const alias = process.argv[2];
if (!['clio', 'kikir-vm'].includes(alias)) throw new Error('Expected clio or kikir-vm');

function guest(command, input = '') {
  return execFileSync('ssh', [
    '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=8',
    alias, `test (hostname -s) = clio; and ${command}`,
  ], { input, encoding: 'utf8', timeout: 60000, stdio: ['pipe', 'pipe', 'ignore'] });
}

async function post(path, body, headers = {}) {
  const response = await fetch(`https://api.tailscale.com/api/v2/${path}`, {
    method: 'POST', body, headers, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

let stage = 'checking guest SSH, hostname and Tailscale status';
try {
  const status = 'sudo -n tailscale status --json';
  let state = JSON.parse(guest(status));
  if (state.BackendState === 'NeedsLogin') {
    stage = 'decrypting Kikir OAuth credentials';
    const credentials = JSON.parse(execFileSync('sops', [
      'decrypt', '--output-type', 'json', 'sops/tailscale-oauth.yaml',
    ], {
      env: { ...process.env, SOPS_AGE_KEY_CMD: `ssh-to-age -private-key -i "${process.env.HOME}/.ssh/id_ed25519"` },
      encoding: 'utf8',
    })).tailscale;
    stage = 'authorizing the auth_keys scope';
    const token = await post('oauth/token', new URLSearchParams({
      grant_type: 'client_credentials', scope: 'auth_keys',
      client_id: credentials['client-id'], client_secret: credentials['client-secret'],
    }));
    if (!token.access_token) throw new Error('Missing access token');
    stage = 'issuing a single-use tag:nixos key';
    const { key } = await post('tailnet/-/keys', JSON.stringify({
      expirySeconds: 600, description: 'clio',
      capabilities: { devices: { create: {
        reusable: false, ephemeral: false, preauthorized: false, tags: ['tag:nixos'],
      } } },
    }), { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' });
    if (!key?.startsWith('tskey-auth-')) throw new Error('Invalid response');
    stage = 'enrolling Clio';
    // Keep both credentials out of argv, files and logs, including on failure.
    try {
      guest('sudo -n tailscale up --timeout=15s --auth-key=file:/dev/stdin', key);
    } catch {
      // The CLI can time out after successful registration while awaiting admin approval.
    }
    state = JSON.parse(guest(status));
  }
  if (state.BackendState === 'NeedsMachineAuth') {
    console.error('Approve Clio in Tailscale → Machines, then rerun. No new key is needed.');
    process.exit(2);
  }
  if (state.BackendState !== 'Running' || state.Self?.HostName !== 'clio' ||
      !state.Self.Tags?.includes('tag:nixos')) {
    stage = `checking Clio identity (state: ${state.BackendState}, expected Running with tag:nixos)`;
    throw new Error('Unexpected identity');
  }
  console.log('Clio is connected as tag:nixos.');
} catch (error) {
  // Subprocess exceptions can carry stdout and stderr; never dump the object.
  const code = error.message.match(/HTTP [0-9]{3}$/)?.[0];
  console.error(`Failed while ${stage}${code ? ` (${code})` : ''}.`);
  process.exitCode = 1;
}
