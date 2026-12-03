/**
 * What octopod writes: the shared Traefik's static configuration and compose file, and a
 * project's compose override. Pure functions of their inputs — tested without Docker.
 */
import { isAbsolute, relative } from 'node:path';
import { EDGE_DOMAIN, edgeNetwork } from './names.js';
import type { Declaration } from './declaration.js';

export const TRAEFIK_IMAGE = 'traefik:v3.6.1';
/**
 * The only label the shared Traefik considers, with its own instance name as the value:
 * everything else on the machine is invisible to it — another octopod edge's containers
 * (a test, a second instance) included, whose routers would otherwise collide with its own.
 */
export const EDGE_LABEL = 'octopod.edge';

/** Serves the console: a relay from the edge to the API's unix socket. */
export const CONSOLE_IMAGE = 'nginx:1.28-alpine';
/** Where the console is: a name under no project's (a project named `octopod` is refused). */
export const CONSOLE_HOST = EDGE_DOMAIN;
export const DASHBOARD_HOST = 'traefik.octopod.localhost';
/**
 * The middleware, in Traefik's file provider, that keeps the edge's own pages to the
 * host: the projects' containers reach the edge over their edge networks, and must not
 * read the console (every project's logs) or the dashboard through it.
 */
export const LOCAL_ONLY = 'octopod-local@file';

export interface EdgeSettings {
  instance: string;
  port: number;
  /** Where the Traefik static configuration file lives on the host. */
  configFile: string;
  /** The folder of Traefik's dynamic configuration (the file provider), on the host. */
  dynamicDir: string;
  /** The console relay's nginx configuration, on the host. */
  consoleConfig: string;
  /**
   * The folder of the API's unix socket, on the host. Absent when the API is on TCP
   * (Windows): the relay reaches it at host.docker.internal instead.
   */
  socketDir?: string;
  /** The operator's `uid:gid`: the relay runs as them, the only user the socket lets in. */
  owner?: string;
  /** A digest of the configuration files: a change recreates the containers that read them. */
  digest?: string;
}

export function edgeContainer(instance: string): string {
  return `${instance}-edge`;
}

export function consoleContainer(instance: string): string {
  return `${instance}-console`;
}

/**
 * The edge listens inside on the port it is published on: a project's container that
 * reaches it under a project's host (an alias on its edge network) uses the very URL a
 * browser on the host uses, `http://api.demo.octopod.localhost:8480` included.
 */
export function traefikConfig(instance: string, port = 80): Record<string, unknown> {
  return {
    entryPoints: { web: { address: `:${port}` } },
    api: { dashboard: true },
    providers: {
      docker: {
        exposedByDefault: false,
        // An exact value: the Docker socket shows every container on the machine, and
        // many carry traefik.enable=true for their own Traefik.
        constraints: `Label(\`${EDGE_LABEL}\`, \`${instance}\`)`,
        watch: true,
      },
      // octopod's own middlewares, written once the edge's network (and its subnet) exists.
      file: { directory: '/etc/traefik/dynamic', watch: true },
    },
    log: { level: 'INFO' },
    accessLog: {},
  };
}

/**
 * Traefik's dynamic configuration: `octopod-local`, which lets through only what comes
 * from the host. A browser on the host reaches the edge through its published port, so
 * Traefik sees an address of the edge's own network (its gateway), where only the edge
 * and the console live; a project's container comes from its edge network instead. Until
 * this file is written, the routers that use it answer nothing: closed by default.
 */
/**
 * `octopod-from-<project>`: what a project's routes answer — the host (as `octopod-local`)
 * and the project's own containers, from its edge network; not another project's, which
 * reaches the edge over its own network with whatever Host header it likes. A group's
 * shared services add the networks of the projects that use them.
 */
export function projectAllowConfig(project: string, subnets: string[]): Record<string, unknown> {
  return { http: { middlewares: { [`octopod-from-${project}`]: { ipAllowList: { sourceRange: ['127.0.0.1/32', ...subnets] } } } } };
}

export function localOnlyConfig(subnets: string[]): Record<string, unknown> {
  return { http: { middlewares: { 'octopod-local': { ipAllowList: { sourceRange: ['127.0.0.1/32', ...subnets] } } } } };
}

/**
 * The header the console sends with a POST, and the relay requires: a page of another site
 * cannot send it without asking first (a CORS preflight), which the relay never answers.
 */
export const CONSOLE_HEADER = 'X-Octopod-Console';
/**
 * The header the relay sets on everything it passes, whatever a request brought: to the API,
 * it says the request comes through the console, which must be enrolled.
 */
export const VIA_HEADER = 'X-Octopod-Via';
/** The name a request asked for that the edge routes nowhere, set by the relay for the API's page. */
export const LOST_HEADER = 'X-Octopod-Lost';

/**
 * The console relay: GET and HEAD to the API; and a project's up, down, prune, destroy and unregister,
 * the only acts the console has, and the console's enrollment, carrying {@link CONSOLE_HEADER}. Anything
 * else refused. Everything passed carries {@link VIA_HEADER}: the API answers it only for an
 * enrolled browser. When the API is not running, a page that says how to start it.
 *
 * The API is the socket named `api` in the mounted folder, or, on TCP (Windows), the host's
 * loopback port with the token the API asks for: the relay adds it, and replaces any a
 * request brought.
 */
export function consoleNginxConfig(api: string | { port: number; token: string }): string {
  const upstream =
    (typeof api === 'string'
      ? `proxy_pass http://unix:/run/octopod/${api};`
      : `proxy_pass http://host.docker.internal:${api.port};
      proxy_set_header X-Octopod-Token "${api.token}";`) +
    `
      proxy_set_header ${VIA_HEADER} console;`;
  const start =
    typeof api === 'string'
      ? 'run <code>octopod serve</code>, or start its service (<code>systemctl --user start octopod</code>)'
      : 'start the octopod tray, or run <code>octopod serve</code>';
  return `# Generated by octopod: the console relay, from the edge to the API.
worker_processes 1;
pid /tmp/nginx.pid;
error_log stderr warn;
events { worker_connections 64; }
http {
  access_log off;
  server_tokens off;
  client_body_temp_path /tmp/client_body;
  proxy_temp_path /tmp/proxy;
  fastcgi_temp_path /tmp/fastcgi;
  uwsgi_temp_path /tmp/uwsgi;
  scgi_temp_path /tmp/scgi;
  server {
    listen 8080;
    server_name ${CONSOLE_HOST};
    # The generated secrets are for local clients, on the socket; the console never needs them.
    location ~ ^/v1/projects/[^/]+/secrets {
      return 403;
    }
    # A project's up, down, prune, destroy and unregister, and the console's enrollment, from the console's
    # own page: the header proves it (a cross-site form or fetch cannot add it). An up may
    # build images: it may take minutes.
    location ~ ^/v1/(projects/[^/]+/(up|down|prune|destroy|unregister)|console/(enroll|signout))$ {
      limit_except POST { deny all; }
      if ($http_${CONSOLE_HEADER.toLowerCase().replace(/-/g, '_')} != "1") { return 403; }
      ${upstream}
      proxy_read_timeout 900s;
      error_page 502 504 = @down;
    }
    location / {
      limit_except GET { deny all; }
      ${upstream}
      proxy_read_timeout 120s;
      error_page 502 504 = @down;
    }
    location @down {
      default_type text/html;
      return 503 '<!doctype html><meta charset="utf-8"><title>octopod</title><body style="font:16px system-ui;margin:3rem"><h1>octopod is not serving</h1><p>The console needs the API: ${start}.</p>';
    }
  }
  # Any other name: one the edge routes nowhere (its last-resort router). The API's page says
  # so, and where a name of the old addressing went, rather than Traefik's bare 404.
  server {
    listen 8080 default_server;
    location / {
      limit_except GET { deny all; }
      rewrite ^ /v1/lost? break;
      ${upstream}
      proxy_set_header ${LOST_HEADER} $host;
      error_page 502 504 = @nowhere;
    }
    location @nowhere {
      default_type text/plain;
      return 404 'no route for this name';
    }
  }
}
`;
}

export function edgeCompose(settings: EdgeSettings): Record<string, unknown> {
  const digest = settings.digest ? { 'octopod.config': settings.digest } : {};
  return {
    name: `${settings.instance}-edge`,
    services: {
      traefik: {
        image: TRAEFIK_IMAGE,
        container_name: edgeContainer(settings.instance),
        restart: 'unless-stopped',
        ports: [`127.0.0.1:${settings.port}:${settings.port}`],
        volumes: [
          '/var/run/docker.sock:/var/run/docker.sock:ro',
          `${settings.configFile}:/etc/traefik/traefik.yml:ro`,
          `${settings.dynamicDir}:/etc/traefik/dynamic:ro`,
        ],
        labels: {
          ...digest,
          [EDGE_LABEL]: settings.instance,
          'traefik.enable': 'true',
          'traefik.http.routers.octopod-dashboard.rule': `Host(\`${DASHBOARD_HOST}\`)`,
          'traefik.http.routers.octopod-dashboard.entrypoints': 'web',
          'traefik.http.routers.octopod-dashboard.middlewares': LOCAL_ONLY,
          'traefik.http.routers.octopod-dashboard.service': 'api@internal',
        },
      },
      console: {
        image: CONSOLE_IMAGE,
        container_name: consoleContainer(settings.instance),
        restart: 'unless-stopped',
        // The image's entrypoint scripts would edit its configuration: nginx alone, on ours.
        entrypoint: ['nginx', '-g', 'daemon off;'],
        // Without an operator's uid (Windows), the image's own nginx user: as root, nginx
        // would chown its temp folders, which no capability allows — and would never start.
        user: settings.owner ?? '101:101',
        read_only: true,
        tmpfs: ['/tmp'],
        cap_drop: ['ALL'],
        security_opt: ['no-new-privileges=true'],
        volumes: [
          `${settings.consoleConfig}:/etc/nginx/nginx.conf:ro`,
          // Never created by Docker: after a reboot Docker starts the relay before octopod's
          // service, and would make the socket's folder as root, where the API can no longer
          // listen. Missing, the relay does not start; `octopod serve` starts it.
          ...(settings.socketDir ? [{ type: 'bind', source: settings.socketDir, target: '/run/octopod', read_only: true, bind: { create_host_path: false } }] : []),
        ],
        // The API on the host's loopback (TCP, Windows): Docker Desktop answers this name, and
        // host-gateway makes a Linux engine answer it too.
        ...(settings.socketDir ? {} : { extra_hosts: ['host.docker.internal:host-gateway'] }),
        labels: {
          ...digest,
          [EDGE_LABEL]: settings.instance,
          'traefik.enable': 'true',
          'traefik.http.routers.octopod-console.rule': `Host(\`${CONSOLE_HOST}\`)`,
          'traefik.http.routers.octopod-console.entrypoints': 'web',
          'traefik.http.routers.octopod-console.middlewares': LOCAL_ONLY,
          'traefik.http.routers.octopod-console.service': 'octopod-console',
          'traefik.http.services.octopod-console.loadbalancer.server.port': '8080',
          // Last resort: a name no other router takes gets octopod's page, not a bare 404.
          'traefik.http.routers.octopod-lost.rule': 'HostRegexp(`.+`)',
          'traefik.http.routers.octopod-lost.priority': '1',
          'traefik.http.routers.octopod-lost.entrypoints': 'web',
          'traefik.http.routers.octopod-lost.middlewares': LOCAL_ONLY,
          'traefik.http.routers.octopod-lost.service': 'octopod-console',
        },
      },
    },
  };
}

/**
 * Where a project's data lives: in the project, never in Docker's own storage. octopod is
 * an infrastructure provider; the data is the project's, and moves, is backed up and is
 * deleted with it.
 */
export const DATA_DIR = '.octopod/data';

/** A top-level volume as `docker compose config` sees it. */
export interface ComposeVolume {
  name?: string;
  external?: unknown;
  driver?: string;
  driver_opts?: Record<string, string>;
}

/**
 * The project's own named volumes, each with the folder it is bound to. A volume the
 * project configured itself — external, another driver, its own options — is left alone.
 */
export function dataVolumes(root: string, volumes: Record<string, ComposeVolume>, instance = 1): Record<string, string> {
  // Instance N keeps its own data beside the first's: .octopod/data/N/<volume>.
  const dir = instance === 1 ? `${root}/${DATA_DIR}` : `${root}/${DATA_DIR}/${instance}`;
  const out: Record<string, string> = {};
  for (const [key, volume] of Object.entries(volumes)) {
    if (volume.external) continue;
    if (volume.driver && volume.driver !== 'local') continue;
    if (volume.driver_opts && Object.keys(volume.driver_opts).length > 0) continue;
    out[key] = `${dir}/${key}`;
  }
  return out;
}

/** A service of the project as `docker compose config` sees it: only what octopod needs. */
export interface ComposeService {
  networks?: Record<string, unknown> | string[];
  /** As `compose config` writes them: the long syntax. */
  volumes?: ({ type?: string; source?: string } | string)[];
  image?: string;
  build?: unknown;
  expose?: (string | number)[];
  ports?: ({ target?: number; protocol?: string } | string | number)[];
}

export type PortSource = 'declared' | 'compose' | 'image' | 'guess';

/**
 * The project's folders its services mount (`./dataset:/data`): the bind sources inside
 * the project. A missing one Docker would create as root — octopod creates it, as the
 * operator. One outside the project is not octopod's to create.
 */
export function bindSources(root: string, services: Record<string, ComposeService>): string[] {
  const inside = (p: string): boolean => {
    const rel = relative(root, p);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  const out = new Set<string>();
  for (const service of Object.values(services)) {
    for (const v of service.volumes ?? []) {
      if (typeof v === 'object' && v.type === 'bind' && v.source && isAbsolute(v.source) && inside(v.source)) out.add(v.source);
    }
  }
  return [...out].sort();
}

export interface ResolvedPort {
  port: number;
  source: PortSource;
  /** Every port that source offered, when there was a choice. */
  candidates: number[];
}

/** The ports web servers listen on most, best first: the pick when a service offers several. */
const LIKELY = [80, 8080, 3000, 8000, 5173, 4200, 5000, 8888, 9000];
/** Nothing known at all: route to the usual one rather than refuse — a 502 says the rest. */
const GUESS = 80;

function number(value: string | number | undefined): number | undefined {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').split(/[/-]/)[0]);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

/** The TCP ports a compose service says it listens on: `expose`, then the targets of `ports`. */
export function composePorts(service: ComposeService): number[] {
  const out = new Set<number>();
  for (const e of service.expose ?? []) {
    if (!String(e).endsWith('/udp')) {
      const n = number(e);
      if (n) out.add(n);
    }
  }
  for (const p of service.ports ?? []) {
    if (typeof p === 'object') {
      if (p.protocol !== 'udp' && p.target) out.add(p.target);
    } else {
      // "8080:80" or "80": the container side is the last number.
      const n = number(String(p).split(':').pop());
      if (n && !String(p).endsWith('/udp')) out.add(n);
    }
  }
  return [...out];
}

/** The TCP ports of an image's EXPOSE, from `docker image inspect` (`{"80/tcp": {}}`). */
export function imagePorts(exposed: Record<string, unknown> | null | undefined): number[] {
  return Object.keys(exposed ?? {}).filter((k) => !k.endsWith('/udp')).map((k) => number(k)).filter((n): n is number => n !== undefined);
}

/**
 * The port to route to: declared, else the compose file's, else the image's, else a guess.
 * Never a refusal — a development edge that will not start is worse than a wrong port —
 * and when a source offers several, the likeliest web port, then the lowest.
 */
export function choosePort(declared: number | undefined, compose: number[], image: number[]): ResolvedPort {
  if (declared !== undefined) return { port: declared, source: 'declared', candidates: [] };
  const pick = (ports: number[]): number => LIKELY.find((p) => ports.includes(p)) ?? [...ports].sort((a, b) => a - b)[0];
  if (compose.length > 0) return { port: pick(compose), source: 'compose', candidates: compose.length > 1 ? compose : [] };
  if (image.length > 0) return { port: pick(image), source: 'image', candidates: image.length > 1 ? image : [] };
  return { port: GUESS, source: 'guess', candidates: [] };
}

/**
 * The override: for each exposed service, the routing labels and the project's edge
 * network. A service that relied on the implicit default network keeps it — listing any
 * network would otherwise drop it.
 */
export function projectOverride(
  instance: string,
  declaration: Declaration,
  services: Record<string, ComposeService>,
  /** From `dataVolumes`: each named volume becomes a bind to its folder in the project. */
  data: Record<string, string> = {},
  /** The port of each exposure, by host; an exposure's declared port otherwise. */
  ports: Record<string, number> = {},
): Record<string, unknown> {
  const network = edgeNetwork(instance, declaration.project);
  const out: Record<string, unknown> = {};
  for (const exposure of declaration.expose) {
    const current = services[exposure.service];
    if (!current) throw new Error(`service "${exposure.service}" is not in ${declaration.compose.join(', ')}`);
    // One router and one Traefik service per exposure: a compose service may be exposed
    // under several hosts, on several ports.
    // A router per host, named after what is particular to it: the edge's domain left out.
    const local = exposure.host.endsWith(`.${EDGE_DOMAIN}`) ? exposure.host.slice(0, -`.${EDGE_DOMAIN}`.length) : exposure.host.replace(/\.localhost$/, '');
    const id = `${declaration.project}-${local.replace(/\./g, '-')}`;
    const existing = current.networks === undefined ? ['default'] : Array.isArray(current.networks) ? current.networks : Object.keys(current.networks);
    const previous = out[exposure.service] as { labels: Record<string, string> } | undefined;
    out[exposure.service] = {
      labels: {
        ...previous?.labels,
        [EDGE_LABEL]: instance,
        'octopod.project': declaration.project,
        'traefik.enable': 'true',
        'traefik.docker.network': network,
        [`traefik.http.routers.${id}.rule`]: `Host(\`${exposure.host}\`)`,
        [`traefik.http.routers.${id}.entrypoints`]: 'web',
        [`traefik.http.routers.${id}.middlewares`]: `octopod-from-${declaration.project}@file`,
        [`traefik.http.routers.${id}.service`]: id,
        [`traefik.http.services.${id}.loadbalancer.server.port`]: String(ports[exposure.host] ?? exposure.port ?? GUESS),
      },
      networks: Object.fromEntries([...existing.map((n) => [n, {}]), ['octopod_edge', {}]]),
    };
  }
  // The declared labels on every service; octopod's own, above, are never theirs to change.
  if (declaration.labels) {
    for (const name of Object.keys(services)) {
      const current = out[name] as { labels?: Record<string, string> } | undefined;
      out[name] = { ...current, labels: { ...declaration.labels, ...current?.labels } };
    }
  }
  // `internal`: Traefik reaches the project's containers over it, and nothing else does —
  // the edge network must not become a way out to the internet for a project that has no
  // egress of its own.
  const volumes = Object.fromEntries(
    Object.entries(data).map(([key, device]) => [key, { driver: 'local', driver_opts: { type: 'none', o: 'bind', device } }]),
  );
  return {
    services: out,
    networks: { octopod_edge: { name: network, internal: true } },
    ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
  };
}

/**
 * What stops a project from running twice: a fixed container name, or a fixed port
 * published on the host — the second instance would collide with the first.
 */
export function duplicationBlockers(services: Record<string, ComposeService & { container_name?: string }>): string[] {
  const out: string[] = [];
  for (const [name, service] of Object.entries(services)) {
    if (service.container_name) out.push(`${name}: container_name "${service.container_name}" is fixed`);
    for (const p of service.ports ?? []) {
      const published = typeof p === 'object' ? (p as { published?: string | number }).published : String(p).split(':').length > 1 ? String(p) : undefined;
      if (published !== undefined && published !== '') out.push(`${name}: publishes a fixed host port (${typeof p === 'object' ? published : p})`);
    }
  }
  return out;
}
