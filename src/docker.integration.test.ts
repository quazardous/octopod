/**
 * Against real Docker: two projects behind one edge. Uses its own instance prefix and
 * port, so it never touches a real octopod edge. Skipped when Docker is not available.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, join } from 'node:path';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { listen } from './api.js';
import { Octopod, prepareSocketDir } from './octopod.js';

const INSTANCE = 'octopodtest';
const PORT = 18480;
const NEIGHBOUR = 'octopodtest-neighbour';

function dockerAvailable(): boolean {
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' });
}

/** The console's session, once the tests enrolled: sent with every request to the console. */
let consoleCookie = '';

async function get(
  host: string,
  path = '/',
  method = 'GET',
  headers: Record<string, string> = {},
  timeoutMs = 3000,
  payload?: string,
): Promise<{ status: number; body: string; cookie?: string }> {
  // Node's fetch refuses to set Host; a plain request to the edge with the header does it.
  const { request } = await import('node:http');
  const all: Record<string, string> = { Host: host, ...(host === 'octopod.localhost' && consoleCookie ? { Cookie: consoleCookie } : {}), ...headers };
  if (payload !== undefined) all['Content-Type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, path, method, headers: all, timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => (body += String(c)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }));
    });
    // The option only says the time is up: the request must be ended here, or a route to a
    // service that just went down can keep it open for ever.
    req.on('timeout', () => req.destroy(new Error(`no answer from ${host} within ${timeoutMs / 1000} s`)));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Traefik picks routes up asynchronously: ask until the answer is what we expect, or give up. */
async function eventually(host: string, status: number, path = '/', method = 'GET'): Promise<{ status: number; body: string }> {
  let last = { status: 0, body: '' };
  for (let i = 0; i < 40; i++) {
    last = await get(host, path, method).catch(() => ({ status: 0, body: '' }));
    if (last.status === status) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  return last;
}

/** A database's actions, round trip: load a table, dump it, reset, load the dump back. */
async function roundTrip(octopod: Octopod, project: string, service: string, dir: string): Promise<void> {
  const sql = join(dir, `${service}-seed.sql`);
  const dump = join(dir, `${service}-dump.sql`);
  const again = join(dir, `${service}-again.sql`);
  await writeFile(sql, 'CREATE TABLE marker (x int);\nINSERT INTO marker VALUES (4242);\n');
  await expect(octopod.runAction(project, service, 'load', { input: sql })).rejects.toThrow(/confirm it/);
  expect(await octopod.runAction(project, service, 'load', { input: sql, confirm: true })).toEqual(expect.objectContaining({ ok: true }));
  expect(await octopod.runAction(project, service, 'dump', { output: dump })).toEqual(expect.objectContaining({ ok: true }));
  expect(await readFile(dump, 'utf8')).toContain('4242');
  expect((await stat(dump)).mode & 0o777).toBe(0o600);
  expect(await octopod.runAction(project, service, 'reset', { confirm: true })).toEqual(expect.objectContaining({ ok: true }));
  await octopod.runAction(project, service, 'dump', { output: again });
  expect(await readFile(again, 'utf8')).not.toContain('4242');
  expect(await octopod.runAction(project, service, 'load', { input: dump, confirm: true })).toEqual(expect.objectContaining({ ok: true }));
  await octopod.runAction(project, service, 'dump', { output: again });
  expect(await readFile(again, 'utf8')).toContain('4242');
  await expect(octopod.runAction(project, service, 'shell')).rejects.toThrow(/interactive/);
}

async function project(base: string, name: string, port?: number): Promise<string> {
  const root = join(base, name);
  await mkdir(root);
  await writeFile(join(root, 'docker-compose.yml'), 'services:\n  web:\n    image: traefik/whoami:v1.10\n');
  await writeFile(join(root, 'octopod.yaml'), `project: ${name}\nexpose:\n  - service: web\n${port ? `    port: ${port}\n` : ''}`);
  return root;
}

describe.skipIf(!dockerAvailable())('two projects behind one edge (real docker)', { timeout: 300_000 }, () => {
  let base: string;
  let octopod: Octopod;
  let api: Server | undefined;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-it-'));
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT], socket: join(base, 'run', 'octopod.sock') });
    const alpha = await project(base, 'alpha', 80);
    // The project's own override, which compose loads by itself and octopod must too.
    // The project's own override: an environment, and a router of its own (a host outside
    // its name, pointing at the service octopod generated) — the escape hatch of the layering.
    await writeFile(
      join(alpha, 'docker-compose.override.yml'),
      'services:\n  web:\n    environment:\n      WHOAMI_NAME: from-override\n    labels:\n      traefik.http.routers.alpha-extra.rule: "Host(`extra.octopod.localhost`)"\n      traefik.http.routers.alpha-extra.entrypoints: web\n      traefik.http.routers.alpha-extra.service: alpha-alpha\n',
    );
    await octopod.register(alpha);
    // No port: whoami's image says EXPOSE 80, and octopod has to find it. Its name comes
    // from a declared env file — and a variable of octopod's own shell must not reach it.
    const beta = await project(base, 'beta');
    await writeFile(join(beta, 'docker-compose.yml'), 'services:\n  web:\n    image: traefik/whoami:v1.10\n    environment:\n      WHOAMI_NAME: "${BETA_NAME:-unset}-${OCTOPOD_LEAK:-clean}"\n    volumes:\n      - ./code:/code:ro\n');
    await writeFile(join(beta, 'compose.env'), 'BETA_NAME=from-env-file\n');
    await writeFile(join(beta, 'octopod.yaml'), 'project: beta\nenv_file: compose.env\nlabels:\n  org.example.role: shop\nbranch: main\nexpose:\n  - service: web\n');
    // The code it mounts: a git work tree on another branch than the declared one.
    const code = join(beta, 'code');
    await mkdir(code);
    await writeFile(join(code, 'index.php'), '<?php\n');
    const git = (...args: string[]): void => void execFileSync('git', ['-C', code, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
    git('init', '-b', 'work');
    git('add', '.');
    git('commit', '-m', 'first');
    process.env.OCTOPOD_LEAK = 'leaked';
    await octopod.register(beta);
    await octopod.up('alpha');
    await octopod.up('beta');
    // A container labelled for some other Traefik, on a network the edge does reach — the
    // case the label constraint exists for. (On a network the edge cannot reach, Traefik
    // would drop it anyway, and the test would prove nothing.)
    docker('run', '-d', '--rm', '--name', NEIGHBOUR, '--network', 'octopodtest-alpha-edge', '--label', 'traefik.enable=true', '--label', 'traefik.http.routers.nb.rule=Host(`neighbour.octopod.localhost`)', 'traefik/whoami:v1.10');
  }, 300_000);

  afterAll(async () => {
    if (api) await new Promise((r) => api?.close(r));
    try {
      docker('rm', '-f', NEIGHBOUR);
    } catch {
      // already gone
    }
    await octopod.unregister('alpha').catch(() => undefined);
    await octopod.unregister('beta').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 300_000);

  it('serves each project on its own host', async () => {
    const alpha = await eventually('alpha.octopod.localhost', 200);
    const beta = await eventually('beta.octopod.localhost', 200);
    expect(alpha.status).toBe(200);
    expect(beta.status).toBe(200);
    // whoami answers with its container's hostname: two different containers.
    const host = (body: string): string | undefined => /Hostname: (\S+)/.exec(body)?.[1];
    expect(host(alpha.body)).toBeDefined();
    expect(host(alpha.body)).not.toBe(host(beta.body));
  });

  it('puts the declared labels on the containers, and says which code they serve', async () => {
    const id = docker('ps', '-q', '--filter', 'label=com.docker.compose.project=beta').trim();
    expect(docker('inspect', '--format', '{{index .Config.Labels "org.example.role"}}', id).trim()).toBe('shop');
    const status = await octopod.status('beta');
    expect(status.labels).toEqual({ 'org.example.role': 'shop' });
    const code = status.services.find((s) => s.service === 'web')?.code;
    expect(code).toEqual([expect.objectContaining({ branch: 'work', dirty: false })]);
    expect(status.warnings?.some((w) => w.includes('on work, not main'))).toBe(true);
  });

  it('applies the project\'s own compose override', async () => {
    expect((await eventually('alpha.octopod.localhost', 200)).body).toContain('Name: from-override');
    expect((await eventually('beta.octopod.localhost', 200)).body).not.toContain('from-override');
  });

  it('reads a declared env file, and nothing of octopod\'s own environment', async () => {
    expect((await eventually('beta.octopod.localhost', 200)).body).toContain('Name: from-env-file-clean');
  });

  it('runs a second instance of a project beside the first, and stops it alone', async () => {
    const second = await octopod.up('alpha', 2);
    expect(second.routes.map((r) => r.url)).toEqual([`http://alpha-2.octopod.localhost:${PORT}`]);
    expect((await octopod.status('alpha')).instances).toEqual([2]);
    const host = (body: string): string | undefined => /Hostname: (\S+)/.exec(body)?.[1];
    const one = await eventually('alpha.octopod.localhost', 200);
    const two = await eventually('alpha-2.octopod.localhost', 200);
    expect(two.status).toBe(200);
    expect(host(two.body)).not.toBe(host(one.body));
    await octopod.down('alpha', { instance: 2 });
    expect((await eventually('alpha-2.octopod.localhost', 404)).status).toBe(404);
    expect((await eventually('alpha.octopod.localhost', 200)).status).toBe(200);
    expect((await octopod.status('alpha')).instances).toBeUndefined();
  });

  it('serves the console at octopod.localhost, says how to start the API when it is not running, and reads through it once it is', async () => {
    const down = await eventually('octopod.localhost', 503);
    expect(down.body).toContain('octopod serve');
    api = await listen(octopod, octopod.socket);
    const page = await eventually('octopod.localhost', 200);
    expect(page.body).toContain('<script src="/console.js" defer></script>');
    // Nothing but the page until the browser enrolls, with a code from the command line.
    expect((await get('octopod.localhost', '/v1/projects')).status).toBe(401);
    const enroll = (code: string, header: Record<string, string> = { 'X-Octopod-Console': '1' }) =>
      get('octopod.localhost', '/v1/console/enroll', 'POST', header, 3000, JSON.stringify({ code }));
    const { code } = await octopod.access.code();
    expect((await enroll(code, {})).status).toBe(403);
    const enrolled = await enroll(code);
    expect(enrolled.status).toBe(200);
    consoleCookie = enrolled.cookie ?? '';
    expect(consoleCookie).toMatch(/^octopod_console=/);
    // A header a request brings cannot pass for the relay's: the API still sees the console.
    expect((await get('octopod.localhost', '/v1/projects', 'GET', { Cookie: '', 'X-Octopod-Via': '' })).status).toBe(401);
    const projects = JSON.parse((await eventually('octopod.localhost', 200, '/v1/projects')).body) as { name: string }[];
    expect(projects.map((p) => p.name).sort()).toEqual(['alpha', 'beta']);
    expect(JSON.parse((await get('octopod.localhost', '/v1/edge')).body)).toEqual(expect.objectContaining({ running: true, console: `http://octopod.localhost:${PORT}` }));
  });

  it('refuses through the console anything but reading, and a project\'s up and down from its own page', async () => {
    // Up to the API's socket, this would take the project down: without the console's
    // header (what a page of another site sends) the relay stops it first.
    expect((await get('octopod.localhost', '/v1/projects/alpha/down', 'POST')).status).toBe(403);
    const console = { 'X-Octopod-Console': '1' };
    expect((await get('octopod.localhost', '/v1/projects/alpha/restart', 'POST', console)).status).toBe(403);
    expect((await get('octopod.localhost', '/v1/projects/alpha/exec', 'POST', console)).status).toBe(403);
    expect((await get('octopod.localhost', '/v1/edge/down', 'POST', console)).status).toBe(403);
    // Nor the secrets octopod generated: they are for local clients, on the socket.
    expect((await get('octopod.localhost', '/v1/projects/alpha/secrets')).status).toBe(403);
    expect((await get('octopod.localhost', '/v1/projects/alpha/%73ecrets')).status).toBe(403);
    expect((await octopod.status('alpha')).services).toEqual([expect.objectContaining({ state: 'running' })]);
  });

  it('brings a project down and up from the console', async () => {
    const console = { 'X-Octopod-Console': '1' };
    expect((await get('octopod.localhost', '/v1/projects/alpha/down', 'POST', console, 60_000)).status).toBe(200);
    expect((await octopod.status('alpha')).services).toEqual([]);
    expect((await get('octopod.localhost', '/v1/projects/alpha/up', 'POST', console, 120_000)).status).toBe(200);
    expect((await eventually('alpha.octopod.localhost', 200)).status).toBe(200);
  }, 200_000);

  it('keeps the console and the dashboard from the projects\' containers', async () => {
    await eventually('octopod.localhost', 200);
    // From a project's edge network, where its containers reach the edge (on its published
    // port, which it listens on inside too). A raw request
    // (busybox wget sends its own Host header before any given one), its input kept open
    // until the answer is in: a closed one reads to Traefik as a client gone (499).
    const from = (host: string): string =>
      execFileSync('docker', ['run', '--rm', '--network', 'octopodtest-alpha-edge', 'alpine:3.20', 'sh', '-c', `(printf 'GET / HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n'; sleep 3) | nc -w 5 ${INSTANCE}-edge ${PORT} | head -1`], { encoding: 'utf8' });
    expect(from('octopod.localhost')).toMatch(/403/);
    expect(from('traefik.octopod.localhost')).toMatch(/403/);
    expect(from('alpha.octopod.localhost')).toMatch(/200/);
    // From the host, both answer.
    expect((await eventually('traefik.octopod.localhost', 302)).status).toBe(302);
  });

  it("keeps a project's routes from another project's containers, whatever Host they send", async () => {
    await eventually('alpha.octopod.localhost', 200);
    await eventually('beta.octopod.localhost', 200);
    const from = (network: string, host: string): string =>
      execFileSync('docker', ['run', '--rm', '--network', network, 'alpine:3.20', 'sh', '-c', `(printf 'GET / HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n'; sleep 3) | nc -w 5 ${INSTANCE}-edge ${PORT} | head -1`], { encoding: 'utf8' });
    expect(from('octopodtest-alpha-edge', 'alpha.octopod.localhost')).toMatch(/200/);
    expect(from('octopodtest-alpha-edge', 'beta.octopod.localhost')).toMatch(/403/);
    expect(from('octopodtest-beta-edge', 'alpha.octopod.localhost')).toMatch(/403/);
    // The host reaches both.
    expect((await get('beta.octopod.localhost', '/')).status).toBe(200);
  });

  it('serves a router the project added in its own compose file, next to octopod\'s', async () => {
    expect((await eventually('extra.octopod.localhost', 200)).body).toContain('Name: from-override');
    expect((await eventually('alpha.octopod.localhost', 200)).status).toBe(200);
  });

  it("answers 404 for a host no project declared, with octopod's page: where an old name of a project went", async () => {
    expect((await eventually('nobody.octopod.localhost', 404)).status).toBe(404);
    expect((await get('nobody.octopod.localhost')).body).toContain('No route for nobody.octopod.localhost');
    expect((await get('alpha.localhost')).body).toContain(`it is now http://alpha.octopod.localhost:${PORT}`);
  });

  it('does not adopt a neighbour labelled for another Traefik', async () => {
    await eventually('alpha.octopod.localhost', 200);
    // Give Traefik time to have seen the neighbour, then check it did not route to it.
    await new Promise((r) => setTimeout(r, 2000));
    expect((await get('neighbour.octopod.localhost')).status).toBe(404);
  });

  it('keeps projects off each other’s networks, with the edge on both', () => {
    const networksOf = (container: string): string[] =>
      Object.keys(JSON.parse(docker('inspect', '--format', '{{json .NetworkSettings.Networks}}', container)) as object);
    expect(networksOf('alpha-web-1').sort()).toEqual(['alpha_default', 'octopodtest-alpha-edge']);
    expect(networksOf('beta-web-1').sort()).toEqual(['beta_default', 'octopodtest-beta-edge']);
    expect(networksOf('octopodtest-edge')).toEqual(expect.arrayContaining(['octopodtest-alpha-edge', 'octopodtest-beta-edge']));
  });

  it('reports what runs and where', async () => {
    const status = await octopod.status('alpha');
    expect(status.routes).toEqual([{ service: 'web', url: `http://alpha.octopod.localhost:${PORT}`, port: 80, portSource: 'declared' }]);
    expect((await octopod.status('beta')).routes).toEqual([{ service: 'web', url: `http://beta.octopod.localhost:${PORT}`, port: 80, portSource: 'image' }]);
    expect(status.compose.map((f) => basename(f))).toEqual(['docker-compose.yml', 'docker-compose.override.yml']);
    expect(status.services).toEqual([expect.objectContaining({ service: 'web', state: 'running' })]);
  });

  it('runs a command in a service, argv as given, and restarts a service', async () => {
    const ok = await octopod.exec('alpha', 'web', ['/whoami', '--help']);
    expect(ok.ok).toBe(true);
    expect(ok.output).toMatch(/Usage|port/i);
    expect(ok.mode).toBe('exec');
    const bad = await octopod.exec('alpha', 'web', ['/does-not-exist']);
    expect(bad.ok).toBe(false);
    // However it failed, it says how it ended.
    expect(bad.output).toMatch(/\(exit code \d+\)/);
    const restarted = await octopod.restart('alpha', 'web');
    expect(restarted.services).toEqual([expect.objectContaining({ service: 'web', state: 'running' })]);
    expect((await eventually('alpha.octopod.localhost', 200)).status).toBe(200);
  });

  it("lets a project's routed containers reach its own hosts, at the browser's URL", async () => {
    const root = join(base, 'hostsp');
    await mkdir(root);
    await writeFile(join(root, 'docker-compose.yml'), 'services:\n  web:\n    image: traefik/whoami:v1.10\n  client:\n    image: busybox:1.37\n    command: [sleep, infinity]\n');
    await writeFile(join(root, 'octopod.yaml'), 'project: hostsp\nexpose:\n  - service: web\n  - service: web\n    host: api\n  - service: client\n    host: client\n    port: 80\n');
    await octopod.register(root);
    try {
      await octopod.up('hostsp');
      expect((await eventually('api.hostsp.octopod.localhost', 200)).body).toContain('Host: api.hostsp.octopod.localhost');
      // The edge's port is not 80 here: the same URL from inside, through the edge.
      const inside = await octopod.exec('hostsp', 'client', ['wget', '-qO-', `http://api.hostsp.octopod.localhost:${PORT}/`]);
      expect(inside.ok).toBe(true);
      expect(inside.output).toContain('Host: api.hostsp.octopod.localhost');
    } finally {
      await octopod.unregister('hostsp').catch(() => undefined);
    }
  });

  it('runs a command in a service that restarts in a loop, in a one-off container the edge does not route to', async () => {
    // An app that dies at start — as one does before its dependencies are installed.
    const gamma = join(base, 'gamma');
    await mkdir(gamma);
    await writeFile(join(gamma, 'docker-compose.yml'), 'services:\n  web:\n    image: traefik/whoami:v1.10\n    command: ["--port", "not-a-port"]\n    restart: always\n');
    await writeFile(join(gamma, 'octopod.yaml'), 'project: gamma\nexpose:\n  - service: web\n    port: 80\n');
    await octopod.register(gamma);
    try {
      await octopod.up('gamma').catch(() => undefined);
      const result = await octopod.exec('gamma', 'web', ['/whoami', '--help']);
      expect(result).toEqual(expect.objectContaining({ ok: true, mode: 'run' }));
      expect(result.output).toMatch(/Usage|port/i);
      // Gone once done: nothing left beside the service's own container.
      const left = docker('ps', '-a', '--filter', 'label=com.docker.compose.project=octopodtest-gamma', '--format', '{{.Names}}').trim().split('\n').filter(Boolean);
      expect(left.every((n) => !n.includes('run'))).toBe(true);
    } finally {
      await octopod.unregister('gamma').catch(() => undefined);
    }
  });

  it('runs a command in a service through octopod shell, its exit code kept, and refuses a service that is down', async () => {
    const argv = await octopod.shellCommand('alpha', { command: ['/whoami', '--help'], tty: false });
    const ran = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' });
    expect(`${ran.stdout}${ran.stderr}`).toMatch(/Usage|port/i);
    const fails = await octopod.shellCommand('alpha', { command: ['/does-not-exist'], tty: false });
    expect(spawnSync(fails[0], fails.slice(1)).status).not.toBe(0);
    await expect(octopod.shellCommand('alpha', { instance: 3 })).rejects.toThrow(/not created/);
  });

  it('puts the edge network in internal mode: routing works, and it is no way out', () => {
    const internal = docker('network', 'inspect', '--format', '{{.Internal}}', 'octopodtest-alpha-edge').trim();
    expect(internal).toBe('true');
  });

  it('brings a project down cleanly, network included, while the other keeps running', async () => {
    await octopod.down('beta');
    expect(docker('network', 'ls', '--format', '{{.Name}}').split('\n')).not.toContain('octopodtest-beta-edge');
    expect((await eventually('alpha.octopod.localhost', 200)).status).toBe(200);
    expect((await eventually('beta.octopod.localhost', 404)).status).toBe(404);
  });
});

describe.skipIf(!dockerAvailable())('data in the project (real docker)', { timeout: 300_000 }, () => {
  let base: string;
  let root: string;
  let octopod: Octopod;
  const me = `${process.getuid?.()}:${process.getgid?.()}`;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-data-'));
    root = join(base, 'gamma');
    await mkdir(root);
    await writeFile(
      join(root, 'docker-compose.yml'),
      [
        'services:',
        '  web:',
        '    image: traefik/whoami:v1.10',
        '  store:',
        '    image: alpine:3.20',
        `    user: "${me}"`,
        '    command: sh -c "echo kept > /data/row && sleep 600"',
        '    volumes: [db:/data]',
        '  rooted:',
        '    image: alpine:3.20',
        '    command: sh -c "echo mine > /logs/root-file && sleep 600"',
        '    volumes: [logs:/logs]',
        'volumes:',
        '  db: {}',
        '  logs: {}',
        '',
      ].join('\n'),
    );
    await writeFile(join(root, 'octopod.yaml'), 'expose:\n  - service: web\n    port: 80\n');
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(root);
  }, 300_000);

  afterAll(async () => {
    await octopod.down('gamma', { volumes: true }).catch(() => undefined);
    await octopod.unregister('gamma').catch(() => undefined);
    await octopod.edgeDown();
    // What a root service wrote, only root can delete: the case the warning is about.
    docker('run', '--rm', '-v', `${base}:/base`, 'alpine:3.20', 'rm', '-rf', '/base/gamma/.octopod');
    await rm(base, { recursive: true, force: true });
    try {
      docker('volume', 'rm', 'gamma_stale');
    } catch {
      // not created
    }
  }, 300_000);

  it('keeps named volumes in the project, out of git, owned by the operator', async () => {
    await octopod.up('gamma');
    const row = join(root, '.octopod', 'data', 'db', 'row');
    for (let i = 0; i < 40 && !(await stat(row).catch(() => undefined)); i++) await new Promise((r) => setTimeout(r, 250));
    expect(await readFile(row, 'utf8')).toBe('kept\n');
    expect((await stat(row)).uid).toBe(process.getuid?.());
    expect(await readFile(join(root, '.octopod', '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('says which data folder holds files the operator does not own', async () => {
    const file = join(root, '.octopod', 'data', 'logs', 'root-file');
    for (let i = 0; i < 40 && !(await stat(file).catch(() => undefined)); i++) await new Promise((r) => setTimeout(r, 250));
    const status = await octopod.status('gamma');
    expect(status.warnings).toContainEqual(expect.stringMatching(/^\.octopod\/data\/logs holds files owned by uid 0/));
  });

  it('says which service runs as root, from its running process', async () => {
    const status = await octopod.status('gamma');
    expect(status.warnings).toContainEqual(expect.stringMatching(/^rooted runs as root/));
    expect((status.warnings ?? []).filter((w) => w.startsWith('store '))).toEqual([]);
  });

  it('keeps the data through down --volumes: it is the project\'s', async () => {
    await octopod.down('gamma', { volumes: true });
    expect(await readFile(join(root, '.octopod', 'data', 'db', 'row'), 'utf8')).toBe('kept\n');
  });

  it('refuses to bind over a volume that already holds data in Docker', async () => {
    await writeFile(join(root, 'docker-compose.yml'), 'services:\n  web:\n    image: traefik/whoami:v1.10\n    volumes: [stale:/x]\nvolumes:\n  stale: {}\n');
    docker('volume', 'create', 'gamma_stale');
    await expect(octopod.up('gamma')).rejects.toThrow(/gamma_stale already holds data in Docker's storage/);
  });
});

describe.skipIf(!dockerAvailable())('a project made of recipes (real docker)', { timeout: 600_000 }, () => {
  let base: string;
  let root: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-recipes-'));
    root = join(base, 'delta');
    await mkdir(root);
    // A Node project and nothing else: no compose file, no Dockerfile — only recipes.
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'delta', scripts: { dev: 'node server.js' } }));
    // It tries its database once, at start — as an app that connects on boot does, and fails
    // on a refused connection when it starts before its database is ready.
    await writeFile(
      join(root, 'server.js'),
      [
        "const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;",
        "let db = url ? 'trying' : 'none';",
        "if (url) require('node:net').connect(Number(url.port), url.hostname).on('connect', function () { db = 'ready-at-start'; this.end(); }).on('error', () => (db = 'refused-at-start'));",
        "require('node:http').createServer((q, r) => r.end(`user=${require('node:os').userInfo().username} db=${db}`)).listen(process.env.PORT, process.env.HOST);",
        '',
      ].join('\n'),
    );
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app, home: true, workdir: /delta }\n  db: { recipe: postgres }\n');
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
  }, 600_000);

  afterAll(async () => {
    await octopod.unregister('delta').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 600_000);

  it('plans it before anything runs, writing nothing', async () => {
    const plan = await octopod.plan(root);
    expect(plan.text).toMatch(/\+ app  node-app@[0-9a-f]{12}/);
    expect(plan.text).toContain('data    db-data (in .octopod/data)');
    await expect(stat(join(root, '.octopod'))).rejects.toThrow();
  });

  it('serves the app as a user named after the project, wired to its database', async () => {
    await octopod.register(root);
    const status = await octopod.up('delta');
    expect(status.routes).toEqual([expect.objectContaining({ service: 'app', url: `http://delta.octopod.localhost:${PORT}`, port: 3000, portSource: 'compose' })]);
    const answer = await eventually('delta.octopod.localhost', 200);
    // Started once its database was healthy: its first connection was answered.
    expect(answer.body).toBe('user=delta db=ready-at-start');
  });

  it('keeps the database in the project, owned by the operator', async () => {
    const data = join(root, '.octopod', 'data', 'db-data');
    for (let i = 0; i < 60 && !(await stat(join(data, 'PG_VERSION')).catch(() => undefined)); i++) await new Promise((r) => setTimeout(r, 500));
    expect((await stat(join(data, 'PG_VERSION'))).uid).toBe(process.getuid?.());
    const status = await octopod.status('delta');
    expect(status.warnings ?? []).toEqual([]);
    expect(status.services).toEqual(expect.arrayContaining([expect.objectContaining({ service: 'db', state: 'running' })]));
  });

  it('reads what runs in the app, its secrets masked', async () => {
    const info = await octopod.info('delta', 'app');
    expect(info.ok, info.text).toBe(true);
    expect(info.text).toMatch(/^## Node$/m);
    expect(info.text).toMatch(/^node\t\d+\./m);
    const password = (await octopod.secrets('delta')).find((s) => s.service === 'db' && s.name === 'password')!.value;
    expect(info.text).not.toContain(password);
    expect(info.text).toMatch(/^DATABASE_URL\tpostgres(ql)?:\/\/app:‹secret›@db/m);
    // Its icon leads there: an app's link is the project's to give.
    const app = (await octopod.status('delta')).services.find((s) => s.service === 'app');
    expect(app).toEqual(expect.objectContaining({ info: true }));
    expect(app?.link).toBeUndefined();
  });

  it('dumps its database, resets it and loads the dump back, through the recipe\'s actions', async () => {
    await roundTrip(octopod, 'delta', 'db', base);
  });

  it('keeps the app user\'s home in the project, mounts the project where it says, and says where you are', async () => {
    const result = await octopod.exec('delta', 'app', ['bash', '-ic', 'echo "home=$HOME pwd=$(pwd) prompt=$PS1"; echo kept >> ~/.probe']);
    expect(result.ok).toBe(true);
    expect(result.output).toContain('home=/home/delta pwd=/delta');
    expect(result.output).toMatch(/prompt=.*delta:app/);
    const probe = join(root, '.octopod', 'home', 'app', '.probe');
    expect(await readFile(probe, 'utf8')).toBe('kept\n');
    expect((await stat(probe)).uid).toBe(process.getuid?.());
  });

  it("keeps a database's secrets while its service is out of the declaration, and never makes new ones over a file it cannot read", async () => {
    const declared = await readFile(join(root, 'octopod.yaml'), 'utf8');
    const password = async () => (await octopod.secrets('delta')).find((s) => s.service === 'db' && s.name === 'password')?.value;
    const before = await password();
    expect(before).toBeTruthy();
    // Out for one up, back for the next: its data was made with the first password.
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app, home: true, workdir: /delta }\n');
    await octopod.up('delta');
    await writeFile(join(root, 'octopod.yaml'), declared);
    await octopod.up('delta');
    expect(await password()).toBe(before);
    // A file cut short: the up stops, it does not start the database again with new passwords.
    const file = join(base, 'state', 'projects', 'delta', 'secrets.json');
    const kept = await readFile(file, 'utf8');
    await writeFile(file, kept.slice(0, 20));
    await expect(octopod.up('delta')).rejects.toThrow(/not valid JSON/);
    await writeFile(file, kept);
    expect(await password()).toBe(before);
  });

  it("comes back from the project's copy of its secrets when octopod's state is lost", async () => {
    const password = async () => (await octopod.secrets('delta')).find((s) => s.service === 'db' && s.name === 'password')?.value;
    const before = await password();
    const copy = join(root, '.octopod', 'secrets.delta.json');
    expect((await stat(copy)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(copy, 'utf8')).db.password).toBe(before);
    // Another machine, a purge: the state has nothing, the data and its copy are there.
    await rm(join(base, 'state', 'projects', 'delta', 'secrets.json'));
    await octopod.up('delta');
    expect(await password()).toBe(before);
    expect((await eventually('delta.octopod.localhost', 200)).body).toContain('user=delta');
    const db = await octopod.exec('delta', 'db', ['sh', '-c', 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U "$POSTGRES_USER" -tAc "SELECT 1" "$POSTGRES_DB"']);
    expect(db.output.trim()).toBe('1');
    // Two values for one secret: the state's is used, and status says so.
    const kept = await readFile(copy, 'utf8');
    await writeFile(copy, kept.replace(before!, 'another'));
    expect((await octopod.status('delta')).warnings?.join('\n')).toMatch(/db\/password: octopod's state and \.octopod\/secrets\.delta\.json hold two values/);
    expect(await password()).toBe(before);
    await writeFile(copy, kept);
  });

  it('removes what it built when the project is unregistered, and keeps the data', async () => {
    await octopod.unregister('delta');
    expect(docker('images', '--format', '{{.Repository}}').split('\n')).not.toEqual(expect.arrayContaining(['delta-app']));
    expect(docker('volume', 'ls', '--format', '{{.Name}}').split('\n')).not.toContain('delta_db-data');
    expect((await stat(join(root, '.octopod', 'data', 'db-data', 'PG_VERSION'))).isFile()).toBe(true);
  });

  it('keeps the secrets the kept data was made with, and drops them with the data', async () => {
    await octopod.register(root);
    const before = await octopod.secrets('delta');
    expect(before.length).toBeGreaterThan(0);
    await octopod.unregister('delta');
    await octopod.register(root);
    expect(await octopod.secrets('delta')).toEqual(before);
    await rm(join(root, '.octopod', 'data'), { recursive: true, force: true });
    await octopod.unregister('delta');
    await expect(stat(join(base, 'state', 'projects', 'delta'))).rejects.toThrow();
  });
});

describe.skipIf(!dockerAvailable())('the examples (real docker)', { timeout: 600_000 }, () => {
  const EXAMPLES = new URL('../examples/', import.meta.url);
  let base: string;
  let octopod: Octopod;

  beforeAll(async () => {
    // Copies: running an example writes its .octopod/ into it, and the repository stays clean.
    base = await mkdtemp(join(tmpdir(), 'octopod-examples-'));
    await cp(EXAMPLES, base, { recursive: true });
    octopod = new Octopod({ stateDir: join(base, '.state'), instance: INSTANCE, ports: [PORT], socket: join(base, '.run', 'octopod.sock') });
  }, 600_000);

  afterAll(async () => {
    for (const name of await octopod.names()) await octopod.unregister(name).catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 600_000);

  it('covers every example: a new one needs its test here', async () => {
    const examples = (await readdir(EXAMPLES, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    expect(examples).toEqual(['node-postgres', 'whoami']);
  });

  it('whoami: its two services, each on its own host', async () => {
    const { name } = await octopod.ensureRegistered(join(base, 'whoami'));
    await octopod.up(name);
    expect((await eventually('whoami.octopod.localhost', 200)).body).toMatch(/Hostname:/);
    expect((await eventually('api.whoami.octopod.localhost', 200)).body).toContain('Name: api');
  });

  it('node-postgres: the app, as its own user, finds its database from the first request', async () => {
    const { name } = await octopod.ensureRegistered(join(base, 'node-postgres'));
    await octopod.up(name);
    const answer = await eventually('node-postgres.octopod.localhost', 200);
    expect(answer.body).toContain('Hello from node-postgres, the user named after the project.');
    expect(answer.body).toContain('Database: db:5432/app');
  });
});

describe.skipIf(!dockerAvailable())('a PHP project made of recipes (real docker)', { timeout: 900_000 }, () => {
  let base: string;
  let root: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-php-'));
    root = join(base, 'phpapp');
    await mkdir(join(root, 'public'), { recursive: true });
    await mkdir(join(root, 'docker', 'supervisor'), { recursive: true });
    // The app says who runs it, on which PHP, whether its database answers, and writes a
    // file into the project — which must end up the operator's.
    await writeFile(
      join(root, 'public', 'index.php'),
      [
        '<?php',
        '$u = parse_url(getenv("DATABASE_URL"));',
        'try {',
        '  new PDO("mysql:host={$u["host"]};port={$u["port"]};dbname=" . ltrim($u["path"], "/"), $u["user"], $u["pass"]);',
        '  $db = "ok";',
        '} catch (Throwable $e) { $db = "error: " . $e->getMessage(); }',
        'file_put_contents(__DIR__ . "/../written.txt", "x");',
        'echo "user=" . posix_getpwuid(posix_geteuid())["name"] . " php=" . PHP_MAJOR_VERSION . "." . PHP_MINOR_VERSION . " db=$db";',
        '',
      ].join('\n'),
    );
    await writeFile(
      join(root, 'octopod.yaml'),
      [
        'services:',
        '  app:',
        '    recipe: php-app',
        '    extensions: [pdo_mysql]',
        '    supervisor_d: docker/supervisor',
        '    programs:',
        '      worker: { command: "php -r \\"while (true) sleep(60);\\"" }',
        '      seed: { command: "php -r \\"file_put_contents(\'/app/seeded.txt\', \'s\');\\"", autostart: false }',
        '  db: { recipe: mariadb }',
        '  cli: { recipe: php-cli }',
        '',
      ].join('\n'),
    );
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT], socket: join(base, 'run', 'octopod.sock') });
  }, 900_000);

  afterAll(async () => {
    await octopod.unregister('phpapp').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 900_000);

  it('serves the app as a user named after the project, with its extensions and its database', async () => {
    const { name } = await octopod.ensureRegistered(root);
    await octopod.up(name);
    const answer = await eventually('phpapp.octopod.localhost', 200);
    expect(answer.body).toBe('user=phpapp php=8.4 db=ok');
    expect((await stat(join(root, 'written.txt'))).uid).toBe(process.getuid?.());
  });

  it('reads what runs in the app: phpinfo, PHP-FPM, its programs', async () => {
    const info = await octopod.info('phpapp', 'app');
    expect(info.ok, info.text).toBe(true);
    expect(info.text).toContain('## phpinfo (php -i)');
    expect(info.text).toMatch(/PHP Version => 8\.4/);
    expect(info.text).toMatch(/php-fpm\s+RUNNING/);
  });

  it('runs the project\'s programs beside php-fpm and nginx, a task only when started', async () => {
    const state = async () => Object.fromEntries((await octopod.programs('phpapp')).map((p) => [p.program, p.state]));
    let states = await state();
    for (let i = 0; i < 20 && states.worker !== 'RUNNING'; i++) {
      await new Promise((r) => setTimeout(r, 500));
      states = await state();
    }
    expect(states).toEqual({ nginx: 'RUNNING', 'php-fpm': 'RUNNING', worker: 'RUNNING', seed: 'STOPPED' });
    const app = (await octopod.status('phpapp')).services.find((x) => x.service === 'app');
    expect(app?.programs?.map((p) => p.program).sort()).toEqual(['nginx', 'php-fpm', 'seed', 'worker']);
    const after = await octopod.program('phpapp', 'app', 'seed', 'start');
    expect(after.find((p) => p.program === 'seed')?.state).toMatch(/EXITED|STARTING|RUNNING/);
    for (let i = 0; i < 20 && !(await stat(join(root, 'seeded.txt')).catch(() => undefined)); i++) await new Promise((r) => setTimeout(r, 250));
    expect((await stat(join(root, 'seeded.txt'))).uid).toBe(process.getuid?.());
    await expect(octopod.program('phpapp', 'app', 'nope', 'start')).rejects.toThrow(/no program "nope"/);
    await expect(octopod.program('phpapp', 'db', 'x', 'start')).rejects.toThrow(/runs no supervisor/);
  });

  it('dumps its MariaDB, resets it and loads the dump back, through the recipe\'s actions', async () => {
    await roundTrip(octopod, 'phpapp', 'db', base);
  });

  it('keeps a tool out of up, and runs it on demand as the project\'s user, its cache kept', async () => {
    const status = await octopod.status('phpapp');
    expect(status.services.find((x) => x.service === 'cli')?.state).toBe('tool');
    const result = await octopod.exec('phpapp', 'cli', ['php', '-r', 'file_put_contents("/cache/probe", "x"); echo posix_getpwuid(posix_geteuid())["name"], " ", getenv("COMPOSER_CACHE_DIR"), " ", getcwd();']);
    expect(result).toEqual(expect.objectContaining({ ok: true, mode: 'run' }));
    expect(result.output.trim().split('\n')[0]).toMatch(/^phpapp \/cache\/composer \/app/);
    const argv = await octopod.shellCommand('phpapp', { service: 'cli', command: ['php', '-v'], tty: false });
    expect(argv).toContain('run');
    // Its cache kept in the project's .octopod/cache (octopod prune empties it), the operator's — not in Docker's storage.
    expect((await stat(join(root, '.octopod', 'cache', 'cli', 'cache', 'probe'))).uid).toBe(process.getuid?.());
    // Nothing left running of it.
    expect((await octopod.status('phpapp')).services.filter((x) => x.service === 'cli')).toMatchObject([{ service: 'cli', state: 'tool', recipe: 'php-cli' }]);
  });

  it('runs a program dropped in the supervisor_d folder once reloaded, the others untouched', async () => {
    await writeFile(
      join(root, 'docker', 'supervisor', 'ticker.conf'),
      '[program:ticker]\ncommand=php -r "while (true) sleep(60);"\ndirectory=/app\nautorestart=true\nstdout_logfile=/dev/stdout\nstdout_logfile_maxbytes=0\nredirect_stderr=true\n',
    );
    const pid = (await octopod.programs('phpapp')).find((p) => p.program === 'php-fpm')?.detail;
    let programs = await octopod.reload('phpapp', 'app');
    for (let i = 0; i < 20 && programs.find((p) => p.program === 'ticker')?.state !== 'RUNNING'; i++) {
      await new Promise((r) => setTimeout(r, 500));
      programs = await octopod.programs('phpapp');
    }
    expect(programs.find((p) => p.program === 'ticker')?.state).toBe('RUNNING');
    expect(programs.find((p) => p.program === 'php-fpm')?.detail.split(',')[0]).toBe(pid?.split(',')[0]);
  });
});

describe.skipIf(!dockerAvailable())('the service recipes, together (real docker)', { timeout: 900_000 }, () => {
  let base: string;
  let root: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-stack-'));
    root = join(base, 'stack');
    await mkdir(root);
    await writeFile(
      join(root, 'octopod.yaml'),
      [
        'services:',
        '  db: { recipe: mariadb, version: "10.11" }',
        '  cache: { recipe: redis, persist: true }',
        '  sessions: { recipe: memcached }',
        '  docs: { recipe: mongodb, version: "7.0" }',
        '  mail: { recipe: mailpit }',
        '  pma: { recipe: phpmyadmin }',
        '  me: { recipe: mongo-express }',
        '  rc: { recipe: redis-commander }',
        '',
      ].join('\n'),
    );
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
  }, 900_000);

  afterAll(async () => {
    await octopod.unregister('stack').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 900_000);

  it('runs each one healthy, none as root, its data the operator\'s, its admin routed', async () => {
    await octopod.register(root);
    await octopod.up('stack');
    const settled = async () => {
      for (let i = 0; i < 120; i++) {
        const s = await octopod.status('stack');
        if (s.services.length === 8 && s.services.every((x) => x.state === 'running' && (!x.health || x.health === 'healthy'))) return s;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return octopod.status('stack');
    };
    const status = await settled();
    expect(status.services.map((x) => `${x.service}:${x.state}:${x.health ?? '-'}`).sort()).toEqual([
      'cache:running:healthy',
      'db:running:healthy',
      'docs:running:healthy',
      'mail:running:healthy',
      'me:running:-',
      'pma:running:-',
      'rc:running:healthy',
      'sessions:running:healthy',
    ]);
    expect(status.warnings ?? []).toEqual([]);
    // What the console draws: each service's recipe, and where its icon leads — a database,
    // to the admin wired to it.
    const known = Object.fromEntries(status.services.map((x) => [x.service, x]));
    expect(known.db).toEqual(expect.objectContaining({ recipe: 'mariadb', link: `http://pma.stack.octopod.localhost:${PORT}` }));
    expect(known.docs).toEqual(expect.objectContaining({ recipe: 'mongodb', link: `http://mongo.stack.octopod.localhost:${PORT}` }));
    expect(known.mail).toEqual(expect.objectContaining({ recipe: 'mailpit', link: `http://mail.stack.octopod.localhost:${PORT}` }));
    expect(known.cache).toEqual(expect.objectContaining({ recipe: 'redis', link: `http://redis.stack.octopod.localhost:${PORT}` }));
    expect(known.rc).toEqual(expect.objectContaining({ admin: 'cache' }));
    for (const volume of ['db-data', 'cache-data', 'docs-data']) {
      expect((await stat(join(root, '.octopod', 'data', volume))).uid, volume).toBe(process.getuid?.());
    }
    const served = async (host: string, pattern: RegExp) => {
      let last = { status: 0, body: '' };
      for (let i = 0; i < 60 && !(last.status === 200 && pattern.test(last.body)); i++) {
        last = await get(host, '/').catch(() => ({ status: 0, body: '' }));
        if (!(last.status === 200 && pattern.test(last.body))) await new Promise((r) => setTimeout(r, 1000));
      }
      return last;
    };
    // What a failing admin said, for the CI log.
    const why = async (service: string) => (await octopod.logs('stack', service, 40)).join('\n');
    const mail = await served('mail.stack.octopod.localhost', /Mailpit/i);
    if (mail.status !== 200) console.error(await why('mail'));
    expect(mail.status).toBe(200);
    // Logged in with the database's user: the page names the server it is connected to.
    const pma = await served('pma.stack.octopod.localhost', /phpMyAdmin/);
    if (pma.status !== 200) console.error(await why('pma'));
    expect(pma.body).toMatch(/db/);
    const me = await served('mongo.stack.octopod.localhost', /Mongo Express/i);
    if (me.status !== 200) console.error(await why('me'));
    expect(me.status).toBe(200);
    // Redis Commander lists a key the project wrote.
    await octopod.exec('stack', 'cache', ['redis-cli', 'set', 'greeting:hello', 'world']);
    const rc = await served('redis.stack.octopod.localhost', /Redis Commander/);
    if (rc.status !== 200) console.error(await why('rc'));
    expect(rc.status).toBe(200);
    const keys = await get('redis.stack.octopod.localhost', `/apiv2/keys/${encodeURIComponent('R:cache:6379:0')}/${encodeURIComponent('greeting:hello')}`);
    expect(keys.body).toContain('greeting:hello');
  });
});

describe.skipIf(!dockerAvailable())('octopod mcp, as a coding agent runs it (real docker)', { timeout: 300_000 }, () => {
  let base: string;
  let root: string;
  let client: Client;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-mcp-'));
    root = await project(base, 'agentic', 80);
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    // The command the agent's client spawns, in the project's folder: stdout is the protocol.
    const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
    client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../bin/octopod.js', import.meta.url)), 'mcp'],
        cwd: root,
        env: { ...env, OCTOPOD_STATE_DIR: join(base, 'state'), OCTOPOD_INSTANCE: INSTANCE, OCTOPOD_PORTS: String(PORT) },
        stderr: 'pipe',
      }),
    );
  }, 300_000);

  afterAll(async () => {
    await client?.close();
    await octopod.unregister('agentic').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 300_000);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join(''), isError: Boolean(r.isError) };
  };

  it('brings the project of its folder up, says its state, and runs an argv in it', async () => {
    const up = await call('octopod_up');
    expect(up.isError, up.text).toBe(false);
    expect(await octopod.names()).toContain('agentic');
    expect((await eventually('agentic.octopod.localhost', 200)).body).toContain('Hostname');
    const status = JSON.parse((await call('octopod_status')).text) as { project: { services: { service: string; state: string }[] } };
    expect(status.project.services).toEqual([expect.objectContaining({ service: 'web', state: 'running' })]);
    // whoami has no shell: an argv reaches it as it is.
    const exec = await call('octopod_exec', { service: 'web', argv: ['/whoami', '--help'], timeoutMs: 30_000 });
    expect(exec.text).toMatch(/Usage|port/i);
    expect((await call('octopod_exec', { service: 'web', argv: 'ls -la' })).isError).toBe(true);
    const down = await call('octopod_down');
    expect(down.isError, down.text).toBe(false);
  });
});

describe.skipIf(!dockerAvailable())('after Docker lost its networks (real docker)', { timeout: 300_000 }, () => {
  let base: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-prune-'));
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(await project(base, 'pruned', 80));
    await octopod.up('pruned');
  }, 300_000);

  afterAll(async () => {
    await octopod.unregister('pruned').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 300_000);

  it('brings the edge and a project back up, their containers made again on the new networks', async () => {
    // What a `docker network prune` does to stopped stacks: their containers stay, their
    // networks go — and starting them again would point at networks that no longer exist.
    docker('compose', '-f', join(base, 'state', 'edge', 'compose.json'), 'stop');
    docker('compose', '-p', 'pruned', 'stop');
    docker('network', 'rm', `${INSTANCE}-edge_default`, `${INSTANCE}-pruned-edge`);
    expect((await octopod.edgeUp()).running).toBe(true);
    await octopod.up('pruned');
    expect((await eventually('pruned.octopod.localhost', 200)).status).toBe(200);
  });
});

describe.skipIf(!dockerAvailable())('a recipe whose Dockerfile changes (real docker)', { timeout: 300_000 }, () => {
  let base: string;
  let root: string;
  let octopod: Octopod;
  const dockerfile = (word: string) => `ARG BASE_IMAGE\nFROM \${BASE_IMAGE}\nRUN echo ${word} > /version\n`;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-rebuild-'));
    root = join(base, 'rebuilt');
    const recipe = join(root, '.octopod', 'recipes', 'probe');
    await mkdir(recipe, { recursive: true });
    await writeFile(join(recipe, 'recipe.yaml'), 'title: Probe\nsummary: s\nimage: alpine:3.20\nunpinned: true\nbuild: true\ncommand: [sleep, "3600"]\n');
    await writeFile(join(recipe, 'Dockerfile'), dockerfile('one'));
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: probe }\n');
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(root);
  }, 300_000);

  afterAll(async () => {
    await octopod.unregister('rebuilt').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 300_000);

  it('is built again by up, and its container runs the new image', async () => {
    await octopod.up('rebuilt');
    expect((await octopod.exec('rebuilt', 'app', ['cat', '/version'])).output.trim()).toBe('one');
    await writeFile(join(root, '.octopod', 'recipes', 'probe', 'Dockerfile'), dockerfile('two'));
    await octopod.up('rebuilt');
    expect((await octopod.exec('rebuilt', 'app', ['cat', '/version'])).output.trim()).toBe('two');
    // The image it replaced is gone, not left nameless.
    expect(docker('image', 'ls', '-q', '--filter', 'dangling=true', '--filter', 'label=octopod.project=rebuilt').trim()).toBe('');
  });
});

describe.skipIf(!dockerAvailable())("the project's own mounted folders (real docker)", { timeout: 300_000 }, () => {
  let base: string;
  let root: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-binds-'));
    root = join(base, 'binds');
    await mkdir(root);
    await writeFile(
      join(root, 'docker-compose.yml'),
      'services:\n  web:\n    image: traefik/whoami:v1.10\n    volumes:\n      - ./.octopod/dataset/img:/img\n      - ./made/here:/made\n      - ./rooted:/rooted\n',
    );
    await writeFile(join(root, 'octopod.yaml'), 'expose:\n  - service: web\n    port: 80\n');
    // What Docker does to a missing mount source when octopod is not there to make it first.
    docker('run', '--rm', '-v', `${join(root, 'rooted')}:/x`, 'alpine:3.20', 'true');
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(root);
  }, 300_000);

  afterAll(async () => {
    await octopod.unregister('binds').catch(() => undefined);
    await octopod.edgeDown();
    docker('run', '--rm', '-v', `${base}:/base`, 'alpine:3.20', 'rm', '-rf', '/base/binds/rooted');
    await rm(base, { recursive: true, force: true });
  }, 300_000);

  it('creates the missing ones as the operator, and says which one root owns', async () => {
    await octopod.up('binds');
    for (const dir of ['.octopod/dataset/img', 'made/here']) expect((await stat(join(root, dir))).uid, dir).toBe(process.getuid?.());
    const status = await octopod.status('binds');
    expect(status.warnings).toContainEqual(expect.stringMatching(/^rooted is owned by uid 0, not you/));
    expect((status.warnings ?? []).filter((w) => w.startsWith('made') || w.startsWith('.octopod/dataset'))).toEqual([]);
  });
});

describe.skipIf(!dockerAvailable())('after a reboot: the relay before the API (real docker)', { timeout: 300_000 }, () => {
  let base: string;
  let octopod: Octopod;
  let socketDir: string;
  let api: Server | undefined;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-boot-'));
    socketDir = join(base, 'run');
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT], socket: join(socketDir, 'octopod.sock') });
    await octopod.edgeUp();
  }, 300_000);

  afterAll(async () => {
    if (api) await new Promise((r) => api?.close(r));
    await octopod.edgeDown();
    docker('run', '--rm', '-v', `${base}:/base`, 'alpine:3.20', 'rm', '-rf', '/base/run', '/base/root-made');
    await rm(base, { recursive: true, force: true });
  }, 300_000);

  it('does not let Docker make the API folder as root; serve makes it, and starts the relay', async () => {
    // A reboot: the folder is gone (a tmpfs), and Docker starts the relay on its own.
    docker('stop', `${INSTANCE}-console`);
    await rm(socketDir, { recursive: true, force: true });
    expect(() => docker('start', `${INSTANCE}-console`)).toThrow();
    await expect(stat(socketDir)).rejects.toThrow();
    // Then octopod's service starts.
    api = await listen(octopod, join(socketDir, 'octopod.sock'));
    await octopod.ensureConsole();
    expect((await stat(socketDir)).uid).toBe(process.getuid?.());
    expect(docker('inspect', '--format', '{{.State.Running}}', `${INSTANCE}-console`).trim()).toBe('true');
  });

  it('says how to get back a folder Docker made as root, instead of a bare EPERM', async () => {
    const made = join(base, 'root-made');
    docker('run', '--rm', '-v', `${made}:/x`, 'alpine:3.20', 'true');
    await expect(prepareSocketDir(made)).rejects.toThrow(/belongs to uid 0, not you: .*sudo chown/);
  });
});

describe.skipIf(!dockerAvailable())('a Python project made of recipes (real docker)', { timeout: 900_000 }, () => {
  let base: string;
  let root: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-py-'));
    root = join(base, 'pyapp');
    await mkdir(root);
    await writeFile(join(root, 'index.html'), 'served by python-app\n');
    await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "pyapp"\nversion = "0.1.0"\nrequires-python = ">=3.11"\ndependencies = []\n');
    await writeFile(
      join(root, 'octopod.yaml'),
      'services:\n  app:\n    recipe: python-app\n    drivers: [mysql]\n    programs:\n      web: { command: python -m http.server 8000 }\n  cache: { recipe: valkey }\n',
    );
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(root);
  }, 900_000);

  afterAll(async () => {
    await octopod.unregister('pyapp').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 900_000);

  it("serves the project's program as its user, with uv, and Valkey as its REDIS_URL", async () => {
    await octopod.up('pyapp');
    expect((await eventually('pyapp.octopod.localhost', 200)).body).toContain('served by python-app');
    const who = await octopod.exec('pyapp', 'app', ['sh', '-c', 'id -un; id -u; command -v uv; echo "$REDIS_URL"']);
    expect(who.output.trim().split('\n')).toEqual(['pyapp', String(process.getuid?.()), '/usr/local/bin/uv', 'redis://cache:6379']);
    expect((await octopod.logs('pyapp', 'app', 50)).join('\n')).toContain('python-app: no .venv yet');
    const ping = await octopod.exec('pyapp', 'app', ['python', '-c', "import socket; s = socket.create_connection(('cache', 6379)); s.sendall(b'PING\\r\\n'); print(s.recv(16).decode().strip())"]);
    expect(ping.output.trim()).toBe('+PONG');
    // The dependencies are the project's: uv sync in the running app, its .venv in the project.
    const sync = await octopod.exec('pyapp', 'app', ['uv', 'sync'], { timeoutMs: 120_000 });
    expect(sync.ok).toBe(true);
    expect((await stat(join(root, '.venv'))).uid).toBe(process.getuid?.());
    // drivers: [mysql] — what mysqlclient's build looks for, there.
    const mysql = await octopod.exec('pyapp', 'app', ['sh', '-c', 'pkg-config --exists libmariadb && command -v gcc']);
    expect(mysql.ok).toBe(true);
  });

  it('reads what runs in the app: its Python, its venv, its packages, its programs', async () => {
    const info = await octopod.info('pyapp', 'app');
    expect(info.ok, info.text).toBe(true);
    expect(info.text).toMatch(/^executable\t\/app\/\.venv\/bin\/python$/m);
    expect(info.text).toMatch(/^venv\tyes$/m);
    expect(info.text).toMatch(/^## Packages \(\d+\)$/m);
    expect(info.text).toMatch(/^REDIS_URL\tredis:\/\/cache:6379$/m);
    expect(info.text).toMatch(/web\s+RUNNING/);
  });

  it('keeps the caches in .octopod/cache as the operator, says what they take, and prunes them, the data left', async () => {
    const wrote = await octopod.exec('pyapp', 'app', ['sh', '-c', 'echo "$UV_CACHE_DIR" && head -c 200000 /dev/zero > "$UV_CACHE_DIR/blob"']);
    expect(wrote.output.trim()).toBe('/cache/uv');
    const blob = join(root, '.octopod', 'cache', 'app', 'uv', 'blob');
    expect((await stat(blob)).uid).toBe(process.getuid?.());
    await mkdir(join(root, '.octopod', 'data'), { recursive: true });
    await writeFile(join(root, '.octopod', 'data', 'kept'), 'data');
    const [use] = (await octopod.disk('pyapp')).projects;
    expect(use!.cache).toBeGreaterThanOrEqual(200_000);
    const pruned = await octopod.prune('pyapp');
    expect(pruned.freed).toBeGreaterThanOrEqual(200_000);
    expect(await stat(blob).then(() => true, () => false)).toBe(false);
    // The folder stays, the service still writes to it; the data is untouched.
    expect((await octopod.exec('pyapp', 'app', ['sh', '-c', 'touch "$UV_CACHE_DIR/again"'])).ok).toBe(true);
    expect(await readFile(join(root, '.octopod', 'data', 'kept'), 'utf8')).toBe('data');
  });

  it('destroys the data only when confirmed, and the project comes up again, empty', async () => {
    const plan = await octopod.destroy('pyapp');
    expect(plan.done).toBe(false);
    expect(plan.removed.map((r) => r.what)).toEqual(expect.arrayContaining(['data', 'caches']));
    expect(await readFile(join(root, '.octopod', 'data', 'kept'), 'utf8')).toBe('data');
    const done = await octopod.destroy('pyapp', { confirm: true });
    expect(done.done).toBe(true);
    expect(await stat(join(root, '.octopod', 'data')).then(() => true, () => false)).toBe(false);
    await octopod.up('pyapp');
    expect((await eventually('pyapp.octopod.localhost', 200)).body).toContain('served by python-app');
  });
});

describe.skipIf(!dockerAvailable())("a service reaching another project's (real docker)", { timeout: 600_000 }, () => {
  let base: string;
  let octopod: Octopod;
  const NETWORK = `${INSTANCE}-reach-reachshop-reachlegacy`;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-reach-'));
    // Two projects, each its own `db`: the shop's reaches the legacy one's.
    for (const [name, yaml] of [
      ['reachlegacy', 'services:\n  db: { recipe: valkey }\n'],
      ['reachshop', 'services:\n  db: { recipe: valkey, reach: { reachlegacy: [db] } }\n'],
    ]) {
      await mkdir(join(base, name));
      await writeFile(join(base, name, 'octopod.yaml'), yaml);
    }
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(join(base, 'reachlegacy'));
    await octopod.register(join(base, 'reachshop'));
  }, 600_000);

  afterAll(async () => {
    await octopod.unregister('reachshop').catch(() => undefined);
    await octopod.unregister('reachlegacy').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 600_000);

  const cli = (project: string, ...args: string[]) => octopod.exec(project, 'db', ['valkey-cli', ...args]).then((r) => r.output.trim());

  it("says it cannot reach a project that does not run, then reaches it under its prefixed name, a bare db still its own", async () => {
    const alone = await octopod.up('reachshop');
    expect(alone.warnings).toEqual(expect.arrayContaining([expect.stringContaining('reach reachlegacy/db: not running')]));
    await octopod.up('reachlegacy');
    await cli('reachlegacy', 'set', 'who', 'legacy');
    await cli('reachshop', 'set', 'who', 'shop');
    expect(await cli('reachshop', '-h', 'db', 'get', 'who')).toBe('shop');
    expect(await cli('reachshop', '-h', 'reachlegacy-db', 'get', 'who')).toBe('legacy');
    const env = await octopod.exec('reachshop', 'db', ['sh', '-c', 'echo "$REACHLEGACY_DB_URL"']);
    expect(env.output.trim()).toBe('redis://reachlegacy-db:6379');
    // The legacy project sees nothing of the shop's: its own network is not joined.
    expect(docker('network', 'inspect', '--format', '{{json .Internal}}', NETWORK).trim()).toBe('true');
    expect((await octopod.status('reachshop')).warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining('reach ')]));
  });

  it('joins the reached service again when its project comes back up, and takes the network away with the reaching one', async () => {
    await octopod.down('reachlegacy');
    await octopod.up('reachlegacy');
    await cli('reachlegacy', 'set', 'who', 'legacy');
    expect(await cli('reachshop', '-h', 'reachlegacy-db', 'get', 'who')).toBe('legacy');
    await octopod.down('reachshop');
    expect(spawnSync('docker', ['network', 'inspect', NETWORK]).status).not.toBe(0);
    expect(await cli('reachlegacy', 'get', 'who')).toBe('legacy');
  });

  it('says in doctor when a container joined by hand sees one name for two services', async () => {
    await octopod.up('reachshop');
    const shop = docker('ps', '-q', '--filter', 'label=com.docker.compose.project=reachshop', '--filter', 'label=com.docker.compose.service=db').trim();
    expect((await octopod.doctor()).checks.find((c) => c.name === 'names')?.ok).toBe(true);
    docker('network', 'connect', 'reachlegacy_default', shop);
    try {
      const names = (await octopod.doctor()).checks.find((c) => c.name === 'names')!;
      expect(names.ok).toBe(false);
      expect(names.detail).toContain('sees "db" on');
    } finally {
      docker('network', 'disconnect', 'reachlegacy_default', shop);
    }
  });
});

describe.skipIf(!dockerAvailable())('a variant chosen at up (real docker)', { timeout: 600_000 }, () => {
  let base: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-variant-'));
    await mkdir(join(base, 'varshop'));
    await writeFile(
      join(base, 'varshop', 'octopod.yaml'),
      [
        'services:',
        '  cache:',
        '    recipe: valkey',
        '    actions:',
        '      mark: { command: [valkey-cli, set, switched, "yes"] }',
        'variants:',
        '  v80:',
        '    summary: Valkey 8.0',
        '    services:',
        '      cache: { version: "8.0" }',
        '    on-switch: [cache/mark]',
        '',
      ].join('\n'),
    );
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(join(base, 'varshop'));
  }, 600_000);

  afterAll(async () => {
    await octopod.unregister('varshop').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 600_000);

  const version = () => octopod.exec('varshop', 'cache', ['valkey-cli', 'info', 'server']).then((r) => /valkey_version:(\d+\.\d+)/.exec(r.output)?.[1]);
  const imageId = (ref: string) => docker('image', 'inspect', '--format', '{{.Id}}', ref).trim();

  it('switches to a variant without touching octopod.yaml, its own image built, its actions run once', async () => {
    const declared = await readFile(join(base, 'varshop', 'octopod.yaml'), 'utf8');
    const plain = await octopod.up('varshop');
    expect(plain.variant).toBeUndefined();
    expect(plain.variants).toEqual([{ name: 'v80', summary: 'Valkey 8.0' }]);
    expect(await version()).toBe('8.1');
    const first = imageId('varshop-cache');
    const switched = await octopod.up('varshop', 1, { variant: 'v80' });
    expect(switched.variant).toBe('v80');
    expect((switched.warnings ?? []).filter((w) => w.startsWith('on-switch'))).toEqual([]);
    expect(await version()).toBe('8.0');
    expect(imageId('varshop-cache:v80')).not.toBe(first);
    expect((await octopod.exec('varshop', 'cache', ['valkey-cli', 'get', 'switched'])).output.trim()).toBe('yes');
    // A plain up keeps it; the file never changed.
    expect((await octopod.up('varshop')).variant).toBe('v80');
    expect(await readFile(join(base, 'varshop', 'octopod.yaml'), 'utf8')).toBe(declared);
    await expect(octopod.up('varshop', 1, { variant: 'v9' })).rejects.toThrow(/no variant "v9"/);
  });

  it('goes back to the declaration on the image it had, nothing built again', async () => {
    const first = imageId('varshop-cache');
    const back = await octopod.up('varshop', 1, { variant: null });
    expect(back.variant).toBeUndefined();
    expect(await version()).toBe('8.1');
    expect(imageId('varshop-cache')).toBe(first);
  });

  it('removes every variant\'s image with the project', async () => {
    await octopod.unregister('varshop');
    expect(spawnSync('docker', ['image', 'inspect', 'varshop-cache:v80']).status).not.toBe(0);
    expect(spawnSync('docker', ['image', 'inspect', 'varshop-cache']).status).not.toBe(0);
  });
});

describe.skipIf(!dockerAvailable())('a variant beside the project, at its own address (real docker)', { timeout: 600_000 }, () => {
  let base: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-beside-'));
    await mkdir(join(base, 'bside'));
    await writeFile(
      join(base, 'bside', 'octopod.yaml'),
      [
        'services:',
        '  web: { recipe: whoami }',
        '  cache: { recipe: valkey }',
        '  store: { recipe: valkey }',
        'variants:',
        '  next:',
        '    url: next',
        '    services:',
        '      cache: { version: "8.0" }',
        '      web: { link: /next }',
        '',
      ].join('\n'),
    );
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(join(base, 'bside'));
  }, 600_000);

  afterAll(async () => {
    await octopod.unregister('bside').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 600_000);

  const version = (options: { variant?: string } = {}) => octopod.exec('bside', 'cache', ['valkey-cli', 'info', 'server'], options).then((r) => /valkey_version:(\d+\.\d+)/.exec(r.output)?.[1]);
  const hostname = (body: string): string | undefined => /Hostname: (\S+)/.exec(body)?.[1];

  it('runs the services a variant changes beside the project, at its address, on the services it does not change', async () => {
    await octopod.up('bside');
    const status = await octopod.up('bside', 1, { variant: 'next' });
    // The project itself is as it was.
    expect(status.variant).toBeUndefined();
    expect(status.variants).toEqual([{ name: 'next', url: 'next' }]);
    expect(status.beside).toEqual([
      {
        variant: 'next',
        project: 'bside-next',
        routes: [expect.objectContaining({ service: 'web', url: `http://next.bside.octopod.localhost:${PORT}` })],
        services: [expect.objectContaining({ service: 'web', state: 'running' }), expect.objectContaining({ service: 'cache', state: 'running' })],
      },
    ]);
    const mine = await eventually('bside.octopod.localhost', 200);
    const next = await eventually('next.bside.octopod.localhost', 200);
    expect(next.status).toBe(200);
    expect(hostname(next.body)).not.toBe(hostname(mine.body));
    expect(await version()).toBe('8.1');
    expect(await version({ variant: 'next' })).toBe('8.0');
    // The variant reaches the project's store under its name; the project's names are its own.
    expect((await octopod.exec('bside', 'cache', ['valkey-cli', '-h', 'store', 'ping'], { variant: 'next' })).output.trim()).toBe('PONG');
    expect(/valkey_version:(\d+\.\d+)/.exec((await octopod.exec('bside', 'store', ['valkey-cli', '-h', 'cache', 'info', 'server'])).output)?.[1]).toBe('8.1');
    await expect(octopod.exec('bside', 'store', ['true'], { variant: 'next' })).rejects.toThrow(/store is the project's/);
    expect((await octopod.doctor()).checks.find((c) => c.name === 'names')?.ok).toBe(true);
  });

  it('goes down with the project and comes back with its up, until down --variant', async () => {
    await octopod.down('bside');
    expect(docker('ps', '-q', '--filter', 'label=com.docker.compose.project=bside-next').trim()).toBe('');
    expect((await octopod.up('bside')).beside?.[0]?.services.every((s) => s.state === 'running')).toBe(true);
    expect((await eventually('next.bside.octopod.localhost', 200)).status).toBe(200);
    const gone = await octopod.down('bside', { variant: 'next' });
    expect(gone.beside).toBeUndefined();
    expect(gone.services.every((s) => s.state === 'running')).toBe(true);
    expect(docker('network', 'ls', '-q', '--filter', 'name=bside-next').trim()).toBe('');
    expect((await octopod.up('bside')).beside).toBeUndefined();
    await expect(octopod.down('bside', { variant: 'nope' })).rejects.toThrow(/does not run beside/);
  });
});

describe.skipIf(!dockerAvailable())('the OIDC provider, seen from the browser and from the app (real docker)', { timeout: 600_000 }, () => {
  let base: string;
  let root: string;
  let octopod: Octopod;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-oidc-'));
    root = join(base, 'idp');
    await mkdir(root);
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'idp', scripts: { dev: 'node app.mjs' } }));
    // An app that signs in with OIDC as any app does: a state cookie, the code exchanged on
    // the server's side, a session cookie; /me says who.
    await writeFile(
      join(root, 'app.mjs'),
      [
        "import { createServer } from 'node:http';",
        "const issuer = `${process.env.OIDC_ISSUER_BASE}/admi`;",
        // The edge's port, as the issuer's address carries it.
        "const port = new URL(process.env.OIDC_ISSUER_BASE).port;",
        "const back = `http://idp.octopod.localhost${port ? ':' + port : ''}/cb`;",
        "const cookie = (q, k) => (q.headers.cookie ?? '').split('; ').find((c) => c.startsWith(k + '='))?.slice(k.length + 1);",
        "createServer(async (q, r) => {",
        "  const url = new URL(q.url, 'http://x');",
        "  const meta = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();",
        "  if (url.pathname === '/login') {",
        "    const state = Math.random().toString(36).slice(2);",
        "    const to = new URL(meta.authorization_endpoint);",
        "    for (const [k, v] of Object.entries({ response_type: 'code', client_id: 'app', redirect_uri: back, scope: 'openid', state })) to.searchParams.set(k, v);",
        "    return r.writeHead(302, { location: to.toString(), 'set-cookie': `st=${state}; Path=/` }).end();",
        "  }",
        "  if (url.pathname === '/cb') {",
        "    if (url.searchParams.get('state') !== cookie(q, 'st')) return r.writeHead(400).end('state');",
        "    const tokens = await (await fetch(meta.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code'), client_id: 'app', redirect_uri: back }) })).json();",
        "    const id = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString());",
        "    return r.writeHead(302, { location: '/me', 'set-cookie': `sid=${encodeURIComponent(JSON.stringify({ sub: id.sub, groups: id.groups ?? [] }))}; Path=/; HttpOnly` }).end();",
        "  }",
        "  if (url.pathname === '/me') return cookie(q, 'sid') ? r.end(decodeURIComponent(cookie(q, 'sid'))) : r.writeHead(401).end('nobody');",
        "  r.end('app');",
        "}).listen(3000);",
        '',
      ].join('\n'),
    );
    await mkdir(join(root, 'node_modules'));
    // The code flow, run inside the app: every URL is the issuer's public one.
    await writeFile(
      join(root, 'flow.mjs'),
      [
        "const issuer = `${process.env.OIDC_ISSUER_BASE}/admi`;",
        "const meta = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();",
        "const login = await fetch(meta.authorization_endpoint, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ response_type: 'code', client_id: 'app', redirect_uri: 'http://idp.octopod.localhost/cb', scope: 'openid', username: 'ada', claims: '{\"groups\":[\"admi-dev\"]}' }) });",
        "const code = new URL(login.headers.get('location')).searchParams.get('code');",
        "const tokens = await (await fetch(meta.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: 'app', redirect_uri: 'http://idp.octopod.localhost/cb' }) })).json();",
        "const id = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString());",
        "console.log(JSON.stringify({ issuer: meta.issuer, iss: id.iss, sub: id.sub, groups: id.groups }));",
        '',
      ].join('\n'),
    );
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app }\n  id: { recipe: oidc, password-grant: true }\n');
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await octopod.register(root);
  }, 600_000);

  afterAll(async () => {
    await octopod.unregister('idp').catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 600_000);

  it('names one issuer on both sides, and signs the claims the login gave', async () => {
    await octopod.up('idp');
    await eventually('id.idp.octopod.localhost', 200, '/admi/.well-known/openid-configuration');
    // As a browser asks: its Host carries the edge's port.
    const fromHost = await get(`id.idp.octopod.localhost:${PORT}`, '/admi/.well-known/openid-configuration');
    const issuer = `http://id.idp.octopod.localhost:${PORT}/admi`;
    expect(JSON.parse(fromHost.body).issuer).toBe(issuer);
    const flow = await octopod.exec('idp', 'app', ['node', 'flow.mjs'], { timeoutMs: 60_000 });
    expect(flow.ok, flow.output).toBe(true);
    expect(JSON.parse(flow.output.trim().split('\n').pop()!)).toEqual({ issuer, iss: issuer, sub: 'ada', groups: ['admi-dev'] });
    // Its key is kept in the project, the operator's.
    expect((await stat(join(root, '.octopod', 'data', 'id-keys', 'signing-key.pem'))).uid).toBe(process.getuid?.());
  });

  it('takes a user from the host through its admin, and lets a CI in the app sign in with its password', async () => {
    const token = (await octopod.secrets('idp')).find((s) => s.service === 'id' && s.name === 'admin-token')!.value;
    const put = await get('id.idp.octopod.localhost', '/admin/api/users/ci', 'PUT', { Authorization: `Bearer ${token}` }, 5000, JSON.stringify({ claims: { groups: ['admi-staff'] }, password: 'ci-pass' }));
    expect(put.status, put.body).toBe(201);
    const grant = await octopod.exec('idp', 'app', [
      'node',
      '-e',
      "fetch(`${process.env.OIDC_ISSUER_BASE}/admi/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'password', client_id: 'ci', username: 'ci', password: 'ci-pass' }) }).then((r) => r.json()).then((t) => console.log(JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url')).groups.join()))",
    ]);
    expect(grant.output.trim()).toBe('admi-staff');
    // The admin app (qdadm), built in the image, served at /admin/ with its assets.
    const page = await get('id.idp.octopod.localhost', '/admin/');
    expect(page.status).toBe(200);
    const script = /src="(\/admin\/assets\/[^"]+\.js)"/.exec(page.body)?.[1];
    expect(script, page.body).toBeTruthy();
    expect((await get('id.idp.octopod.localhost', script!)).status).toBe(200);
  });

  it('opens its admin with no token by default, and gives its users to octopod oidc', async () => {
    expect(JSON.parse((await get('id.idp.octopod.localhost', '/admin/api/session')).body)).toEqual(expect.objectContaining({ open: true, token: expect.any(String) }));
    expect((await get('id.idp.octopod.localhost', '/admin/api/users')).status).toBe(200);
    await octopod.oidcUsers('idp', 'PUT', 'agent', { claims: { groups: ['staff'] }, password: 'p4ss' });
    const { users } = (await octopod.oidcUsers('idp', 'GET')) as { users: { sub: string; password: boolean }[] };
    expect(users).toEqual(expect.arrayContaining([expect.objectContaining({ sub: 'agent', password: true })]));
    await octopod.oidcUsers('idp', 'DELETE', 'agent');
    await expect(octopod.oidcUsers('idp', 'GET', 'agent')).rejects.toThrow(/no user agent/);
  });

  it('signs an app in as a user with no password: a session, a link for a browser, tokens', async () => {
    await octopod.oidcUsers('idp', 'PUT', 'zoe', { groups: ['ops'], password: 'never-typed' });
    const start = `http://idp.octopod.localhost:${PORT}/login`;
    const session = await octopod.oidcSession('idp', { sub: 'zoe' }, start);
    expect(session.landed).toMatch(/\/me$/);
    const me = await get('idp.octopod.localhost', '/me', 'GET', { cookie: session.header });
    expect(JSON.parse(me.body)).toEqual({ sub: 'zoe', groups: ['ops'] });
    expect(session.jar).toMatch(/^# Netscape HTTP Cookie File/);
    // A passing identity, no user made.
    const guest = await octopod.oidcSession('idp', { sub: 'tmp', claims: { groups: ['beta'] } }, start);
    expect(JSON.parse((await get('idp.octopod.localhost', '/me', 'GET', { cookie: guest.header })).body)).toEqual({ sub: 'tmp', groups: ['beta'] });
    // A link, followed as a browser follows it: the provider's cookie, then the app's flow.
    const { url } = await octopod.oidcLink('idp', { sub: 'zoe' }, start);
    const { CookieJar, follow } = await import('./edgeClient.js');
    const jar = new CookieJar();
    const landed = await follow(new URL(url), jar);
    expect(landed.url.pathname).toBe('/me');
    expect(JSON.parse(landed.answer.body)).toEqual({ sub: 'zoe', groups: ['ops'] });
    // Used once: the same link no longer signs in.
    expect((await follow(new URL(url), new CookieJar())).answer.status).toBe(400);
    const tokens = await octopod.oidcToken('idp', { sub: 'zoe' }, { issuer: 'admi', client: 'api' });
    const id = JSON.parse(Buffer.from(String(tokens.id_token).split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;
    expect(id).toEqual(expect.objectContaining({ sub: 'zoe', aud: 'api', groups: ['ops'] }));
  });

  it('signs a user\'s groups and its groups\' claims, kept through octopod oidc', async () => {
    await octopod.oidcGroups('idp', 'PUT', 'staff', { claims: { roles: ['admin'] } });
    await octopod.oidcUsers('idp', 'PUT', 'grace', { claims: { email: 'grace@example.test' }, groups: ['staff'], password: 'gr4ce' });
    const { groups } = (await octopod.oidcGroups('idp', 'GET')) as { groups: { name: string; members: string[] }[] };
    expect(groups).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'staff', members: ['grace'] })]));
    const grant = await octopod.exec('idp', 'app', [
      'node',
      '-e',
      "fetch(`${process.env.OIDC_ISSUER_BASE}/admi/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'password', client_id: 'ci', username: 'grace', password: 'gr4ce' }) }).then((r) => r.json()).then((t) => { const c = JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url')); console.log([c.groups, c.roles, c.email].join('|')) })",
    ]);
    expect(grant.output.trim()).toBe('staff|admin|grace@example.test');
  });
});

describe.skipIf(!dockerAvailable())("a group's shared database (real docker)", { timeout: 900_000 }, () => {
  let base: string;
  let octopod: Octopod;
  const project = async (name: string) => {
    const root = join(base, name);
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name, scripts: { dev: 'node -e "require(\'node:http\').createServer((q, r) => r.end(\'ok\')).listen(3000)"' } }));
    await writeFile(join(root, 'octopod.yaml'), `project: ${name}\ngroup: gtest\nservices:\n  app: { recipe: node-app }\n  db: { recipe: mariadb, shared: true }\n`);
    await octopod.register(root);
  };
  const secret = async (name: string) => (await octopod.secrets(name)).find((s) => s.service === 'db' && s.name === 'password')!.value;
  const asTenant = (user: string, password: string, db: string) =>
    octopod.exec('gtest-shared', 'mariadb-11-4', ['sh', '-c', `MYSQL_PWD='${password}' mariadb -u${user} -e 'SELECT 42' ${db}`], { timeoutMs: 30_000 });

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'octopod-group-'));
    octopod = new Octopod({ stateDir: join(base, 'state'), instance: INSTANCE, ports: [PORT] });
    await project('ga');
    await project('gb');
  }, 900_000);

  afterAll(async () => {
    for (const name of ['ga', 'gb', 'gc', 'gtest-shared']) await octopod.unregister(name).catch(() => undefined);
    await octopod.edgeDown();
    await rm(base, { recursive: true, force: true });
  }, 900_000);

  it('runs one server for the group, a database and a user for each project, walled off', async () => {
    await octopod.up('ga');
    await octopod.up('gb');
    expect(await octopod.names()).toContain('gtest-shared');
    // The console shows the group's servers in the projects that use them, not as a project.
    expect((await octopod.list()).find((p) => p.name === 'gtest-shared')?.sharedOf).toBe('gtest');
    expect((await octopod.status('ga')).shared).toMatchObject([{ server: 'mariadb-11-4', state: 'running', recipe: 'mariadb' }]);
    const [a, b] = [await secret('ga'), await secret('gb')];
    expect(a).not.toBe(b);
    const own = await asTenant('ga', a, 'ga');
    expect(own.ok, own.output).toBe(true);
    expect(own.output).toContain('42');
    const other = await asTenant('ga', a, 'gb');
    expect(other.ok).toBe(false);
    expect(other.output).toMatch(/denied/i);
    // The app reaches the group's server by its name, with its own URL.
    const reach = await octopod.exec('ga', 'app', ['node', '-e', "const u = new URL(process.env.DATABASE_URL); require('node:net').connect(3306, u.hostname).on('connect', function () { console.log(u.username, u.pathname); this.end(); })"]);
    expect(reach.output.trim()).toBe('ga /ga');
    // The group's network is the shared services', not a way from one project to another.
    const across = await octopod.exec('ga', 'app', ['node', '-e', "require('node:net').connect(3000, 'gb-app-1').on('connect', () => console.log('reached')).on('error', (e) => console.log('blocked', e.code))"]);
    expect(across.output.trim()).toMatch(/^blocked/);
    // Its data is the group's, in octopod's state, owned by the operator.
    expect((await stat(join(base, 'state', 'groups', 'gtest', '.octopod', 'data', 'mariadb-11-4-data'))).uid).toBe(process.getuid?.());
  });

  it("runs a project's database actions in the group's server, on its own database alone", async () => {
    const sql = join(base, 'seed.sql');
    await writeFile(sql, 'CREATE TABLE mine (x INT); INSERT INTO mine VALUES (42);\n');
    await expect(octopod.runAction('ga', 'db', 'load', { input: sql })).rejects.toThrow(/confirm/);
    expect((await octopod.runAction('ga', 'db', 'load', { input: sql, confirm: true })).ok).toBe(true);
    const dump = async (name: string) => {
      const file = join(base, `${name}.sql`);
      const r = await octopod.runAction(name, 'db', 'dump', { output: file });
      expect(r.ok, r.stderr).toBe(true);
      return readFile(file, 'utf8');
    };
    // Its own account on its own database: the dump names it, and the other's sees nothing of it.
    expect(await dump('ga')).toMatch(/CREATE TABLE `mine`[\s\S]*INSERT INTO `mine` VALUES\s*\(42\)/);
    expect(await dump('gb')).not.toContain('`mine`');
    expect((await octopod.runAction('ga', 'db', 'reset', { confirm: true })).ok).toBe(true);
    expect(await dump('ga')).not.toContain('`mine`');
  });

  it("lets a project make its test databases on the group's server, named after it, and no other's", async () => {
    const sql = (name: string, text: string) => writeFile(join(base, name), text).then(() => join(base, name));
    // <project>_… and Django's test_<project>: made, used, dropped.
    const own = await sql('own.sql', 'CREATE DATABASE ga_test; CREATE TABLE ga_test.t (x INT); DROP DATABASE ga_test; CREATE DATABASE ga_jobs; DROP DATABASE ga_jobs; CREATE DATABASE test_ga; CREATE DATABASE test_ga_2; DROP DATABASE test_ga; DROP DATABASE test_ga_2;\n');
    const made = await octopod.runAction('ga', 'db', 'load', { input: own, confirm: true });
    expect(made.ok, made.stderr).toBe(true);
    // Another project's prefix, or any other name: refused.
    for (const name of ['gb_test', 'test_gb', 'test_gb_1', 'other']) {
      const theirs = await sql(`${name}.sql`, `CREATE DATABASE ${name};\n`);
      const refused = await octopod.runAction('ga', 'db', 'load', { input: theirs, confirm: true });
      expect(refused.ok, name).toBe(false);
      expect(refused.stderr).toMatch(/1044|denied/i);
    }
  });

  it("takes away a project's own server once the group's replaces it", async () => {
    const root = join(base, 'gc');
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'gc', scripts: { dev: 'node -e "require(\'node:http\').createServer((q, r) => r.end(\'ok\')).listen(3000)"' } }));
    await writeFile(join(root, 'octopod.yaml'), 'project: gc\ngroup: gtest\nservices:\n  app: { recipe: node-app }\n  db: { recipe: mariadb }\n');
    await octopod.register(root);
    await octopod.up('gc');
    expect(docker('ps', '--format', '{{.Names}}')).toContain('gc-db-1');
    await writeFile(join(root, 'octopod.yaml'), 'project: gc\ngroup: gtest\nservices:\n  app: { recipe: node-app }\n  db: { recipe: mariadb, shared: true }\n');
    await octopod.up('gc');
    expect(docker('ps', '-a', '--format', '{{.Names}}')).not.toContain('gc-db-1');
    // Its volume object too, a pointer to its data, which stays in the project.
    expect(docker('volume', 'ls', '--format', '{{.Name}}').split('\n')).not.toContain('gc_db-data');
    expect((await stat(join(root, '.octopod', 'data', 'db-data'))).isDirectory()).toBe(true);
    await octopod.unregister('gc');
  });

  it("shares by the machine's default, one server per version, a project without a group in the machine's pool", async () => {
    await octopod.setShareDefault(true);
    try {
      for (const [name, version] of [['gd', '11.4'], ['ge', '11.4'], ['gf', '10.11']] as const) {
        const root = join(base, name);
        await mkdir(join(root, 'node_modules'), { recursive: true });
        await writeFile(join(root, 'package.json'), JSON.stringify({ name, scripts: { dev: 'node -e "require(\'node:http\').createServer((q, r) => r.end(\'ok\')).listen(3000)"' } }));
        // No group, no shared: the machine's default shares the database.
        await writeFile(join(root, 'octopod.yaml'), `project: ${name}\nservices:\n  app: { recipe: node-app }\n  db: { recipe: mariadb, version: "${version}" }\n`);
        await octopod.register(root);
        await octopod.up(name);
      }
      const servers = (await octopod.status('default-shared')).services.map((s) => s.service).sort();
      expect(servers).toEqual(['mariadb-10-11', 'mariadb-11-4']);
      // gd's app still reaches its database as db, its own.
      const reach = await octopod.exec('gd', 'app', ['node', '-e', "const u = new URL(process.env.DATABASE_URL); require('node:net').connect(3306, u.hostname).on('connect', function () { console.log(u.hostname, u.username); this.end(); })"]);
      expect(reach.output.trim()).toBe('db gd');
    } finally {
      for (const name of ['gd', 'ge', 'gf', 'default-shared']) await octopod.unregister(name).catch(() => undefined);
      await octopod.setShareDefault(null);
    }
  });

  it('keeps the server while a project of the group runs, and stops it with the last one', async () => {
    const running = async () => (await octopod.status('gtest-shared')).services.some((s) => s.state === 'running');
    await octopod.down('ga');
    expect(await running()).toBe(true);
    await octopod.down('gb');
    expect(await running()).toBe(false);
  });

  it("moves the group's data into the project that says group_data, and back when it stops saying it", async () => {
    const state = join(base, 'state', 'groups', 'gtest');
    const kept = join(base, 'ga', '.octopod', 'group');
    const yaml = (extra: string) => `project: ga\ngroup: gtest\n${extra}services:\n  app: { recipe: node-app }\n  db: { recipe: mariadb, shared: true }\n`;
    // The group made where it is by default, with data.
    await octopod.up('gb');
    await stat(join(state, '.octopod', 'data', 'mariadb-11-4-data'));
    await writeFile(join(base, 'ga', 'octopod.yaml'), yaml('group_data: true\n'));
    const plan = await octopod.plan(join(base, 'gb'));
    expect(plan.group).toMatchObject({ name: 'gtest', stack: 'gtest-shared', dir: kept, data: join(kept, '.octopod', 'data'), host: 'ga' });
    const up = await octopod.up('gb');
    expect(up.warnings).toContain(`group gtest's files moved from ${state} to ${kept}`);
    await stat(join(kept, '.octopod', 'data', 'mariadb-11-4-data'));
    await expect(stat(state)).rejects.toThrow();
    // Same data, same passwords: the tenant still gets in.
    const own = await asTenant('gb', await secret('gb'), 'gb');
    expect(own.ok, own.output).toBe(true);
    expect((await octopod.disk('gb')).projects[0]).toMatchObject({ root: join(base, 'gb'), group: { host: 'ga', data: join(kept, '.octopod', 'data') } });
    await writeFile(join(base, 'ga', 'octopod.yaml'), yaml(''));
    expect((await octopod.up('gb')).warnings).toContain(`group gtest's files moved from ${kept} to ${state}`);
    await stat(join(state, '.octopod', 'data', 'mariadb-11-4-data'));
    expect((await asTenant('gb', await secret('gb'), 'gb')).ok).toBe(true);
    await octopod.down('gb');
  });
});
