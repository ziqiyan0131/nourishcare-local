import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

const socketPath = process.env.DOCKER_SOCKET_PATH || join(homedir(), '.docker', 'run', 'docker.sock');
const apiPrefix = '/v1.49';
const originalName = 'n8n';
const timestamp = new Date().toISOString().replace(/[-:.]/g, '').replace('Z', 'Z');
const backupName = `n8n-pre-loopback-${timestamp}`;

function dockerRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const request = http.request({
      socketPath,
      method,
      path: `${apiPrefix}${path}`,
      headers: payload ? {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
      } : {},
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch {}
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve(parsed);
        } else {
          reject(new Error(`Docker API ${method} ${path} returned ${response.statusCode}: ${typeof parsed === 'string' ? parsed : parsed?.message || 'unknown error'}`));
        }
      });
    });
    request.on('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function portalHealth() {
  return new Promise((resolve) => {
    const request = http.get({
      host: '127.0.0.1',
      port: 5678,
      path: '/healthz',
      timeout: 1500,
    }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on('timeout', () => {
      request.destroy();
      resolve(false);
    });
    request.on('error', () => resolve(false));
  });
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await portalHealth()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

async function restoreOriginal(failedContainerExists) {
  if (failedContainerExists) {
    try { await dockerRequest('POST', `/containers/${originalName}/stop?t=10`); } catch {}
    await dockerRequest(
      'POST',
      `/containers/${originalName}/rename?name=${encodeURIComponent(`n8n-loopback-failed-${timestamp}`)}`,
    );
  }
  await dockerRequest(
    'POST',
    `/containers/${backupName}/rename?name=${encodeURIComponent(originalName)}`,
  );
  await dockerRequest('POST', `/containers/${originalName}/start`);
}

const original = await dockerRequest('GET', `/containers/${originalName}/json`);
const n8nMount = original.Mounts.find((mount) => mount.Destination === '/home/node/.n8n');
if (!n8nMount || n8nMount.Type !== 'volume') {
  throw new Error('Expected the persistent /home/node/.n8n named volume before rebinding.');
}

let replacementCreated = false;
try {
  await dockerRequest('POST', `/containers/${originalName}/stop?t=15`);
  await dockerRequest(
    'POST',
    `/containers/${originalName}/rename?name=${encodeURIComponent(backupName)}`,
  );

  const createBody = {
    User: original.Config.User,
    Env: original.Config.Env,
    Cmd: original.Config.Cmd,
    Image: original.Config.Image,
    WorkingDir: original.Config.WorkingDir,
    Entrypoint: original.Config.Entrypoint,
    Labels: original.Config.Labels,
    ExposedPorts: original.Config.ExposedPorts || { '5678/tcp': {} },
    StopSignal: original.Config.StopSignal,
    HostConfig: {
      Mounts: [{
        Type: 'volume',
        Source: n8nMount.Name,
        Target: '/home/node/.n8n',
      }],
      PortBindings: {
        '5678/tcp': [{ HostIp: '127.0.0.1', HostPort: '5678' }],
      },
      RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      NetworkMode: original.HostConfig.NetworkMode || 'bridge',
    },
  };
  await dockerRequest('POST', `/containers/create?name=${encodeURIComponent(originalName)}`, createBody);
  replacementCreated = true;
  await dockerRequest('POST', `/containers/${originalName}/start`);
  if (!await waitForHealth()) throw new Error('Replacement n8n did not become healthy within 30 seconds.');
  const replacement = await dockerRequest('GET', `/containers/${originalName}/json`);
  const binding = replacement.HostConfig?.PortBindings?.['5678/tcp']?.[0];
  if (binding?.HostIp !== '127.0.0.1') throw new Error('Replacement n8n does not have the required loopback binding.');
  process.stdout.write(JSON.stringify({
    status: 'ok',
    active_container: originalName,
    preserved_container: backupName,
    binding: '127.0.0.1:5678',
    volume: n8nMount.Name,
    restart_policy: replacement.HostConfig.RestartPolicy?.Name,
  }));
} catch (error) {
  await restoreOriginal(replacementCreated);
  throw error;
}
