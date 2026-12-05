/**
 * The edge and the projects on it.
 *
 * State lives under `$XDG_STATE_HOME/octopod/` (or `stateDir`): the edge's port and files,
 * the registry of projects, each project's generated override. Nothing is written into a
 * project.
 */
import { settleSharing, type ShareList } from './sharing.js';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { CookieJar, edgeRequest, edgeUrl, follow, type Cookie } from './edgeClient.js';
import { createConnection, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { CodeReader, codeWarnings, type CodeState } from './code.js';
import { DECLARATION_FILE, loadDeclaration, withInstance, type Declaration } from './declaration.js';
import { lintDockerfile } from './recipes/lint.js';
import { BUILTIN_RECIPES, envRecipeDirs, loadRecipes, type Shadowed } from './recipes/loader.js';
import { besideServices, BUILD_LABEL, formatPlan, PROJECT_LABEL, reachAlias, reachUrl, renderServices, SHARED_NETWORK, TOOL_PROFILE, type RenderedService, type RenderOptions, type Tenancy } from './recipes/render.js';
import { ConsoleAccess } from './consoleAccess.js';
import { cliDocker, composeUp, DockerError, type Docker } from './docker.js';
import { bindSources, choosePort, projectAllowConfig, composePorts, CONSOLE_HOST, consoleContainer, consoleNginxConfig, DASHBOARD_HOST, DATA_DIR, dataVolumes, duplicationBlockers, edgeCompose, edgeContainer, imagePorts, localOnlyConfig, projectOverride, traefikConfig, type ComposeService, type ComposeVolume, type ResolvedPort } from './generate.js';
import { dockerBytes, empty, humanSize, sizeOf } from './disk.js';
import { edgeNetwork, fullHost, instanceName, LABEL_RE, projectDomain, RESERVED_PROJECTS, reservedName } from './names.js';

/** Past this, what a project could lose is worth a word from doctor. */
const PRUNE_HINT = 5e9;

/** The version of the contract in docs/CONTRACT.md: the declaration, the API, the CLI's JSON. */
export const CONTRACT = 1;

/** octopod's own version, from its package.json — the same file from the sources and from dist/. */
/**
 * What this octopod adds to contract 1, by name: a client checks for the feature it needs,
 * since an older octopod speaks contract 1 too without it. Absent before 0.2.0: none.
 */
export const FEATURES = ['secrets', 'mcp', 'disk', 'reach', 'variants', 'beside', 'activity', 'code', 'group-data'];

export async function version(): Promise<{ version: string; contract: number; features: string[] }> {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return { version: pkg.version, contract: CONTRACT, features: FEATURES };
}

/** A secret octopod generated for a project's recipe: where it belongs, and its value. */
/** An action a service offers: `octopod run <service> <action>`. */
export interface ActionInfo {
  service: string;
  action: string;
  summary?: string;
  /** Reads its input (a file, or stdin). */
  input: boolean;
  /** Interactive: CLI only. */
  tty: boolean;
  /** What it destroys: asked before it runs. */
  confirm?: string;
}

/** A program as its supervisor reports it: RUNNING, STOPPED, BACKOFF, FATAL… and since when. */
export interface ProgramState {
  service: string;
  program: string;
  state: string;
  detail: string;
}

export interface Secret {
  project: string;
  service: string;
  name: string;
  value: string;
}

export const PREFERRED_PORT = 80;
export const FALLBACK_PORT = 8480;

/** A variant run beside its project (`up --variant <one with a url>`). */
export interface BesideStatus {
  variant: string;
  /** Its compose project: `<project>-<variant>`. */
  project: string;
  routes: Route[];
  services: { service: string; state: string; health?: string; code?: CodeState[] }[];
  /** Its labels: the project's, with the variant's over them. */
  labels?: Record<string, string>;
  /** The branch its code is expected on: the variant's, or the project's. */
  branch?: string;
}

export interface Route {
  /** The container port the edge routes to, once the project has been up, and where it came from. */
  port?: number;
  portSource?: ResolvedPort['source'];
  service: string;
  url: string;
}

export interface Project {
  name: string;
  root: string;
  /** The compose files used, in order: what the project declared, or found (main, then override). */
  compose: string[];
  routes: Route[];
  /** Why the project cannot be read (a broken octopod.yaml, a recipe that does not load): listed anyway. */
  problem?: string;
  /**
   * Its containers, every instance and variant beside it together: how many there are, how
   * many run, and when one last ran (now, when one runs). Absent when Docker does not answer.
   */
  activity?: Activity;
  /** Its group and tags, from its octopod.yaml. */
  group?: string;
  tags?: string[];
  /** Its free labels (`labels:`), also Docker labels on its containers. */
  labels?: Record<string, string>;
  /** The branch its mounted code is expected on (`branch:`). */
  branch?: string;
  /** The services group N shares (`<N>-shared`): not a project, shown in the projects that use them. */
  sharedOf?: string;
}

/** A project's containers at a glance: for a list, without a status per project. */
export interface Activity {
  containers: number;
  running: number;
  /** When one of them last ran, ISO 8601; absent when none ever did. */
  last?: string;
}

/** What a project takes on disk, in bytes, by what it is: only `data` is never pruned. */
/** Where a project that says `group_data: true` keeps its group's shared services. */
const GROUP_DIR = '.octopod/group';

/** Where a group's shared services keep their files. */
export interface GroupPlace {
  name: string;
  /** The stack octopod runs them as: `<group>-shared`. */
  stack: string;
  /** Its folder: the stack's declaration, its data, its secrets' copy. */
  dir: string;
  data: string;
  secrets: string;
  /** The project that keeps them (`group_data: true`); absent: octopod's state directory. */
  host?: string;
}

export interface DiskUse {
  name: string;
  /** Its folder. */
  root: string;
  /** The group whose shared services it uses, and where they keep their data (not counted here). */
  group?: GroupPlace;
  /** `.octopod/data`: databases, uploads. Only `destroy` removes it. */
  data: number;
  /** Its users' homes kept in `.octopod/home`. */
  home: number;
  /** `.octopod/cache` and `.octopod/temp`: what `prune` empties. */
  cache: number;
  temp: number;
  /** The images built for it, and the nameless ones its rebuilds left (`prune` removes these). */
  images: number;
  leftovers: number;
}

/**
 * What one service takes, in bytes: its image (`docker`), what it keeps (`data`: its volumes
 * in `.octopod/data`, its kept home), what may be lost (`temp`: its caches and temporary
 * folders), and the project's folders it mounts (`code`).
 */
export interface ServiceDisk {
  service: string;
  image: number;
  data: number;
  temp: number;
  code: number;
}

/** What `prune` freed: the folders it emptied, and the bytes. */
export interface Pruned {
  freed: number;
  emptied: string[];
  images: number;
  buildCache?: number;
}

/** What `destroy` removes (or would, without confirm): each thing and its size. */
export interface Destroyed {
  done: boolean;
  removed: { what: string; path?: string; bytes?: number }[];
  freed: number;
}

/** A known service: what the console draws (`recipe`), where its icon leads (`link`), what it is. */
export interface KnownService {
  /** The recipe it is made of: the console draws its icon. */
  recipe?: string;
  /** Where its icon leads: its route (an admin's at its `link`), or for a database its admin's. */
  link?: string;
  /** It works on the project's files. */
  app?: boolean;
  /** An app's own services it is wired to (the group's left out): the console draws them with it. */
  uses?: string[];
  /** It has an `info` action: the console's page of what runs in it (`GET …/info`). */
  info?: boolean;
  /** The names of the variables it gets, each with the service it comes from: never the values. */
  env?: { name: string; from?: string }[];
  /** The service it is the admin of (phpMyAdmin of a MariaDB): the console draws the two as one. */
  admin?: string;
  /** Services of other projects it reaches (`reach:`): the name each answers to, the variable with its URL. */
  reaches?: { project: string; service: string; alias: string; env?: string }[];
}

/** A server of the group this project uses, under the project's own name for it. */
export interface SharedService extends KnownService {
  service: string;
  /** The group's server it is (`mariadb-11-4`), in `stack`. */
  server: string;
  /** The group's stack that runs it (`<group>-shared`): where its logs are. */
  stack: string;
  /** Its address at the edge, when it is routed (the inbox, the provider). */
  url?: string;
  state: string;
  health?: string;
}

export interface ProjectStatus extends Project {
  /** This status is of instance N (`<project>-N`). */
  instance?: number;
  /** The project's other instances up, when this is the first. */
  instances?: number[];
  /** `programs`: a supervised service's, as its supervisor reports them, when it runs. */
  services: ({ service: string; state: string; health?: string; programs?: { program: string; state: string; detail: string }[]; code?: CodeState[] } & KnownService)[];
  /** The group's servers the project uses, each in the state the group's stack has it. */
  shared?: SharedService[];
  /** The variant it runs (`up --variant`), and those it declares. */
  variant?: string;
  variants?: { name: string; summary?: string; url?: string }[];
  /** The variants run beside it (those with a `url:`): their compose project, routes and services. */
  beside?: BesideStatus[];
  /** Things the operator should fix, e.g. data written by a service that runs as another user. */
  warnings?: string[];
}

/** What docker says when a service's container cannot take an exec right now. */
/** Why a registered name is not a project any more: its folder now declares another. */
function renamed(name: string, now: string): string {
  return `"${name}" is registered from a folder whose ${DECLARATION_FILE} now says project ${now}: octopod unregister ${name}`;
}

/** On a variant's own containers, beside its project: the project's name. */
const BESIDE_LABEL = 'octopod.beside';

const NOT_RUNNING = /is restarting|is not running|no container found|service ".*" is not running|cannot exec in a stopped state/i;

export interface ExecResult {
  ok: boolean;
  /**
   * `exec`: in the running service. `run`: the service was not running (stopped, or
   * restarting in a loop), so in a one-off container of it — same image, mounts, user,
   * network — kept out of the edge's routes.
   */
  mode: 'exec' | 'run';
  /** Output (or the error), the end of it when longer than the bound. */
  output: string;
  truncated: boolean;
}

export interface ShellOptions {
  /** The service to enter; the project's first routed one by default. */
  service?: string;
  instance?: number;
  /** As root (uid 0), whatever user the service runs as: no sudo in the image. */
  root?: boolean;
  /** In a fresh container of the service, for when it is not running. */
  oneshot?: boolean;
  /** A command instead of a shell. */
  command?: string[];
  /** Whether there is a terminal to attach to; without one, the command's output is streamed. */
  tty?: boolean;
}

/** bash when the image has it, else sh: the shell of a VM, whatever the image. */
export const SHELL = ['sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'];

export interface EdgeStatus {
  running: boolean;
  port: number | null;
  /** Traefik's dashboard. */
  dashboard: string | null;
  /** octopod's console: the projects, their services and logs (it needs `octopod serve`). */
  console: string | null;
}

/** A declaration as `up` uses it: its recipes rendered, and what it asks of its group. */
type Prepared = Declaration & {
  /** The group's services it uses, by its own name for each: which server, asked for how. */
  sharedServices?: Record<string, { server: string; recipe: string; params: Record<string, unknown> }>;
  /** Its tenancies in them: its own database and user, made before it starts. */
  tenancies?: Tenancy[];
  /** A variant beside the project: its services as rendered for it (as the project, not under its own name). */
  made?: RenderedService[];
};

/** One finding of `octopod doctor`: what was checked, how it is, and what to do when it is wrong. */
export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface OctopodOptions {
  stateDir?: string;
  /** Prefix of every name octopod creates in Docker; tests use their own. */
  instance?: string;
  docker?: Docker;
  /** Ports to try for the edge, in order. */
  ports?: number[];
  /** The API's unix socket, which the console relays to. */
  socket?: string;
  /** The API on 127.0.0.1 with a token instead of a socket: Windows, which has none. */
  tcp?: boolean;
  /** Reads the git state of the code the containers mount; tests give their own. */
  code?: CodeReader;
}

/**
 * Where the API listens where there are no unix sockets (Windows): loopback, on a port kept
 * once chosen, and a token every request must carry — any local process can open a TCP
 * port, and a web page can send it a GET, but neither has the token. The console relay
 * adds it.
 */
export interface ApiTcp {
  port: number;
  token: string;
}

/** The header that carries the token. */
export const TOKEN_HEADER = 'x-octopod-token';

/** A port nothing listens on now, from the system. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** Where `octopod serve` listens, and the console finds it. */
export function defaultSocket(): string {
  return join(process.env.XDG_RUNTIME_DIR || join(tmpdir(), `octopod-${process.getuid?.() ?? 'user'}`), 'octopod', 'octopod.sock');
}

/**
 * The API socket's folder, the operator's alone. One that exists but is not theirs was made
 * by Docker for the console before octopod's service started (an octopod before 0.3.4, after
 * a reboot): said plainly, with the way out, rather than a bare EPERM.
 */
export async function prepareSocketDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  const owner = (await lstat(dir)).uid;
  if (uid !== undefined && owner !== uid) {
    throw new OctopodError(
      `${dir} belongs to uid ${owner}, not you: Docker made it for the console before octopod's service started. ` +
        `Give it back — sudo chown $(id -u):$(id -g) ${dir} — then: systemctl --user reset-failed octopod && systemctl --user restart octopod`,
    );
  }
  await chmod(dir, 0o700);
}

/** The operator's `uid:gid`, where there is one (not on Windows). */
function currentOwner(): string | undefined {
  return typeof process.getuid === 'function' && typeof process.getgid === 'function' ? `${process.getuid()}:${process.getgid()}` : undefined;
}

export class OctopodError extends Error {}

function defaultStateDir(): string {
  return process.env.OCTOPOD_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'octopod');
}

/** OCTOPOD_PORTS="18480,18481": the ports to try, for a test or a second instance. */
function envPorts(): number[] | undefined {
  const raw = process.env.OCTOPOD_PORTS;
  if (!raw) return undefined;
  const ports = raw.split(',').map((p) => Number(p.trim()));
  return ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536) ? ports : undefined;
}

/** Whether the API answers a connection there: a unix socket, or a loopback port. */
function reachable(target: { path: string } | { host: string; port: number }): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = 'path' in target ? createConnection(target.path) : createConnection(target.port, target.host);
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

/** Whether something already listens on 127.0.0.1:port. */
function portTaken(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * The compose file that puts a group's shared services on each project's network: one
 * network per project (made here, internal), the services on all of them.
 */
function sharedNetworks(services: string[], networks: Record<string, string>, aliases: Record<string, Record<string, string[]>>): string {
  // Keyed by project, sorted: a project joining the group adds a network and changes none,
  // which compose would recreate under the containers attached to it.
  const members = Object.keys(networks).sort();
  const key = (member: string) => `${SHARED_NETWORK}_${member}`;
  return (
    JSON.stringify(
      {
        networks: Object.fromEntries(members.map((m) => [key(m), { name: networks[m], internal: true }])),
        // On a project's network, a server answers to the project's own names for it (`db`).
        services: Object.fromEntries(
          services.map((s) => [s, { networks: { default: {}, ...Object.fromEntries(members.map((m) => [key(m), aliases[m]?.[s] ? { aliases: aliases[m][s] } : {}])) } }]),
        ),
      },
      null,
      2,
    ) + '\n'
  );
}

/** A service with no picture of its own: a box. */
const GENERIC_ICON =
  '<svg role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>Service</title><path fill="none" stroke="rgb(100,116,139)" stroke-width="2" stroke-linejoin="round" d="M12 2.5 21 7v10l-9 4.5L3 17V7z M3 7l9 4.5L21 7 M12 11.5v10"/></svg>';

/** The copy of a project's secrets beside its data, git-ignored with the rest of `.octopod/`. */
function projectSecrets(root: string, project: string): string {
  return join(root, '.octopod', `secrets.${project}.json`);
}

/** A secrets file: none when it is absent, an error when it cannot be read — never an empty set in its place. */
async function secretsFile(file: string): Promise<Record<string, Record<string, string>>> {
  const text = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined;
    throw new OctopodError(`${file} cannot be read (${e.message}): octopod will not make new secrets over it`);
  });
  if (text === undefined) return {};
  try {
    return JSON.parse(text) as Record<string, Record<string, string>>;
  } catch (e) {
    throw new OctopodError(`${file} is not valid JSON (${(e as Error).message}): octopod will not make new secrets over it — put it right, or remove it to start again`);
  }
}

/**
 * A file written only when its content changes — a project is rendered at each read, and
 * rewriting it each time races with whoever reads it — whole or not at all, in `mode`.
 */
async function writeIfChanged(file: string, content: string, mode?: number): Promise<void> {
  const before = await readFile(file, 'utf8').catch(() => undefined);
  if (before === content) {
    if (mode !== undefined) await chmod(file, mode).catch(() => undefined);
    return;
  }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content, mode === undefined ? {} : { mode });
  await rename(tmp, file);
}

/** The image octopod builds for a service: compose's own name, tagged with the variant when one runs. */
function builtImage(project: string, service: string, variant?: string): string {
  return variant ? `${project}-${service}:${variant}` : `${project}-${service}`;
}

/** A service of another project a project reaches (`reach:`), and how: kept in `reach.json`. */
interface Reach {
  consumer: string;
  target: string;
  service: string;
  network: string;
  alias: string;
}

/** Who an OIDC sign-in on demand is for: a user of the provider, or a passing identity's claims. */
export interface OidcIdentity {
  sub?: string;
  claims?: Record<string, unknown>;
  issuer?: string;
}

export class Octopod {
  readonly stateDir: string;
  readonly instance: string;
  private readonly docker: Docker;
  private readonly code: CodeReader;
  private readonly ports: number[];
  readonly socket: string;
  readonly tcp: boolean;
  /** The browsers enrolled in the console, and the codes waiting to enroll one. */
  readonly access: ConsoleAccess;
  /** Set by `serve`: octopod changed on disk since it started, and it is restarting. */
  stale: () => boolean = () => false;

  constructor(options: OctopodOptions = {}) {
    this.socket = options.socket ?? defaultSocket();
    this.tcp = options.tcp ?? process.platform === 'win32';
    this.stateDir = options.stateDir ?? defaultStateDir();
    this.instance = options.instance ?? process.env.OCTOPOD_INSTANCE ?? 'octopod';
    this.docker = options.docker ?? cliDocker();
    this.code = options.code ?? new CodeReader();
    this.ports = options.ports ?? envPorts() ?? [PREFERRED_PORT, FALLBACK_PORT];
    this.access = new ConsoleAccess(this.path('console-access.json'));
  }

  // ─── State ──────────────────────────────────────────────────────────────────

  private path(...parts: string[]): string {
    return join(this.stateDir, ...parts);
  }

  private async readJson<T>(file: string, fallback: T): Promise<T> {
    try {
      return JSON.parse(await readFile(this.path(file), 'utf8')) as T;
    } catch {
      return fallback;
    }
  }

  private async writeJson(file: string, value: unknown): Promise<void> {
    await this.writeAtomic(file, JSON.stringify(value, null, 2) + '\n');
  }

  /** Written whole or not at all: a reader never meets a half-written file, nor a killed writer. */
  private async writeAtomic(file: string, content: string, mode?: number): Promise<void> {
    await mkdir(join(this.path(file), '..'), { recursive: true });
    const tmp = `${this.path(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, content, mode === undefined ? {} : { mode });
    await rename(tmp, this.path(file));
  }

  /**
   * A project's secrets: none when it has none yet, and an error when the file cannot be read.
   * Never an empty set in its place: new passwords over a database made with the old ones
   * lock the project out of it.
   */
  private async readSecrets(project: string, root?: string): Promise<Record<string, Record<string, string>>> {
    const state = await secretsFile(this.path('projects', project, 'secrets.json'));
    if (!root) return state;
    // The copy beside the data: what a lost state (another machine, a purge) comes back from.
    // The state's values win where both have one.
    const copy = await secretsFile(projectSecrets(root, project));
    const out: Record<string, Record<string, string>> = { ...copy };
    for (const [service, values] of Object.entries(state)) out[service] = { ...copy[service], ...values };
    return out;
  }

  /** The secrets octopod's state and the project's copy hold differently: the state's are used. */
  private async secretsDiffer(declaration: Declaration): Promise<string[]> {
    const state = await secretsFile(this.path('projects', declaration.project, 'secrets.json')).catch(() => ({}) as Record<string, Record<string, string>>);
    const copy = await secretsFile(projectSecrets(declaration.root, declaration.project)).catch(() => ({}) as Record<string, Record<string, string>>);
    return Object.entries(state).flatMap(([service, values]) =>
      Object.entries(values)
        .filter(([key, value]) => copy[service]?.[key] !== undefined && copy[service][key] !== value)
        .map(([key]) => `${service}/${key}`),
    );
  }

  /** The API's port and token (TCP only): made the first time, kept after, readable by the operator only. */
  async apiTcp(): Promise<ApiTcp> {
    const saved = await this.readJson<Partial<ApiTcp>>('api.json', {});
    if (typeof saved.port === 'number' && typeof saved.token === 'string' && saved.token.length >= 32) return saved as ApiTcp;
    const api = { port: await freePort(), token: randomBytes(32).toString('hex') };
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(this.path('api.json'), JSON.stringify(api, null, 2) + '\n', { mode: 0o600 });
    return api;
  }

  private registry(): Promise<Record<string, string>> {
    return this.readJson('projects.json', {});
  }

  // ─── Edge ───────────────────────────────────────────────────────────────────

  private async edgeRunning(): Promise<boolean> {
    const out = await this.docker
      .run(['ps', '--filter', `name=^${edgeContainer(this.instance)}$`, '--format', '{{.Names}}'])
      .catch(() => '');
    return out.trim() === edgeContainer(this.instance);
  }

  async edgeStatus(): Promise<EdgeStatus> {
    const running = await this.edgeRunning();
    const { port } = await this.readJson<{ port: number | null }>('edge/edge.json', { port: null });
    const up = running && port;
    return { running, port: running ? port : null, dashboard: up ? this.url(DASHBOARD_HOST, port) : null, console: up ? this.url(CONSOLE_HOST, port) : null };
  }

  private url(host: string, port: number): string {
    return `http://${host}${port === 80 ? '' : `:${port}`}`;
  }

  /**
   * The port the edge uses, or will use: kept once chosen, so URLs do not move between
   * restarts; before that, the first free one — so routes announced before the edge
   * starts are the routes it will serve.
   */
  private async edgePort(options: { choose: boolean }): Promise<number> {
    const saved = await this.readJson<{ port?: number }>('edge/edge.json', {});
    if (saved.port) return saved.port;
    for (const port of this.ports) {
      if (!(await portTaken(port))) {
        if (options.choose) await this.writeJson('edge/edge.json', { port });
        return port;
      }
    }
    throw new OctopodError(`no free port for the edge among ${this.ports.join(', ')}`);
  }

  async edgeUp(): Promise<EdgeStatus> {
    const port = await this.edgePort({ choose: true });
    // The socket's folder, before Docker binds it into the console: Docker would create it as root.
    // With the API on TCP, no socket: the console reaches it through host.docker.internal.
    const socketDir = this.tcp ? undefined : dirname(this.socket);
    if (socketDir) await prepareSocketDir(socketDir);
    const traefik = JSON.stringify(traefikConfig(this.instance, port), null, 2) + '\n';
    const nginx = consoleNginxConfig(this.tcp ? await this.apiTcp() : basename(this.socket));
    await mkdir(this.path('edge', 'dynamic'), { recursive: true });
    await writeFile(this.path('edge', 'traefik.yml'), traefik);
    // It carries the API's token when the API is on TCP: the operator's alone, like api.json.
    await writeFile(this.path('edge', 'console.conf'), nginx, { mode: 0o600 });
    await chmod(this.path('edge', 'console.conf'), 0o600);
    const compose = edgeCompose({
      instance: this.instance,
      port,
      configFile: this.path('edge', 'traefik.yml'),
      dynamicDir: this.path('edge', 'dynamic'),
      consoleConfig: this.path('edge', 'console.conf'),
      socketDir,
      owner: currentOwner(),
      digest: createHash('sha256').update(traefik).update(nginx).digest('hex').slice(0, 12),
    });
    await this.writeJson('edge/compose.json', compose);
    // Always: compose leaves what has not changed alone, and brings what has — a console
    // added, a configuration changed — up to date.
    await composeUp(this.docker, ['compose', '-f', this.path('edge', 'compose.json'), 'up', '-d', '--remove-orphans']);
    // Docker Desktop (Windows) passes no file events through a bind mount: Traefik never
    // sees the middleware change, and keeps the console and the dashboard closed until it
    // starts again.
    if ((await this.writeLocalOnly()) && process.platform === 'win32') await this.docker.run(['restart', edgeContainer(this.instance)]);
    // After a restart the edge has lost its project networks: connect it to each again,
    // every instance of each included.
    for (const name of Object.keys(await this.registry())) {
      await this.connect(name);
      for (const n of await this.instances(name)) await this.connect(instanceName(name, n));
    }
    return this.edgeStatus();
  }

  /**
   * The middleware that keeps the console and the dashboard to the host, from the edge
   * network's subnets — known once compose has created it. Written in place atomically:
   * Traefik watches the folder. Says whether it changed.
   */
  private async writeLocalOnly(): Promise<boolean> {
    const network = `${this.instance}-edge_default`;
    const subnets = await this.subnets(network);
    if (subnets.length === 0) throw new OctopodError(`network ${network} has no subnet: the console and the dashboard stay closed`);
    return this.writeDynamic('local.yml', localOnlyConfig(subnets));
  }

  /** A network's subnets; none when it does not exist. */
  private async subnets(network: string): Promise<string[]> {
    const out = await this.docker.run(['network', 'inspect', network, '--format', '{{json .IPAM.Config}}']).catch(() => '');
    return ((JSON.parse(out.trim() || 'null') ?? []) as { Subnet?: string }[]).map((c) => c.Subnet).filter((s): s is string => !!s);
  }

  /** A file of Traefik's dynamic configuration, written in place atomically; says whether it changed. */
  private async writeDynamic(name: string, config: unknown): Promise<boolean> {
    const file = this.path('edge', 'dynamic', name);
    const content = JSON.stringify(config, null, 2) + '\n';
    if ((await readFile(file, 'utf8').catch(() => undefined)) === content) return false;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, content);
    await rename(`${file}.tmp`, file);
    return true;
  }

  /**
   * What a project's routes answer: the host, and the project's own containers. A group's
   * shared services also answer the projects that use them. Until it is written, the
   * project's routes answer nothing: closed by default.
   */
  private async writeAllowList(project: string, members: string[] = []): Promise<void> {
    const subnets = [
      ...(await this.subnets(`${this.instance}-edge_default`)),
      ...(await this.subnets(edgeNetwork(this.instance, project))),
      ...(await Promise.all(members.map((m) => this.subnets(edgeNetwork(this.instance, m))))).flat(),
    ];
    const changed = await this.writeDynamic(`from-${project}.yml`, projectAllowConfig(project, [...new Set(subnets)]));
    // Docker Desktop (Windows) passes no file events through a bind mount: Traefik reads it on restart.
    if (changed && process.platform === 'win32') await this.docker.run(['restart', edgeContainer(this.instance)]);
  }

  async edgeDown(): Promise<EdgeStatus> {
    await this.docker.run(['compose', '-f', this.path('edge', 'compose.json'), 'down']).catch(() => '');
    return this.edgeStatus();
  }

  /**
   * The console's relay, started when it is not running — after a reboot Docker cannot start
   * it before the API's folder exists (it no longer makes it, as root). Called by `serve`
   * once it listens. Nothing to do when the edge was never set up, or on TCP.
   */
  async ensureConsole(): Promise<void> {
    if (this.tcp) return;
    const name = consoleContainer(this.instance);
    const running = await this.docker.run(['inspect', '--format', '{{.State.Running}}', name]).catch(() => undefined);
    if (running?.trim() === 'false') await this.docker.run(['start', name]).catch(() => undefined);
  }

  /**
   * The edge on a project's edge network, under each of the project's hosts as an alias:
   * Docker's DNS answers `api.demo.octopod.localhost` with the edge there, so the project's routed
   * containers reach their own hosts at the URLs a browser uses. Its own hosts only, on its
   * own network. Reconnected when the hosts changed: Docker sets aliases at connection.
   */
  private async connect(project: string): Promise<void> {
    const network = edgeNetwork(this.instance, project);
    const exists = await this.docker.run(['network', 'ls', '--filter', `name=^${network}$`, '--format', '{{.Name}}']).catch(() => '');
    if (exists.trim() !== network) return;
    const edge = edgeContainer(this.instance);
    const hosts = await this.readJson<string[]>(join('projects', project, 'hosts.json'), []);
    const attached = await this.docker
      .run(['inspect', '--format', '{{json .NetworkSettings.Networks}}', edge])
      .then((out) => (JSON.parse(out.trim() || '{}') as Record<string, { Aliases?: string[] | null }>)[network])
      .catch(() => undefined);
    if (attached) {
      if (hosts.every((h) => attached.Aliases?.includes(h))) return;
      await this.docker.run(['network', 'disconnect', network, edge]).catch(() => undefined);
    }
    await this.docker.run(['network', 'connect', ...hosts.flatMap((h) => ['--alias', h]), network, edge]).catch((e: Error) => {
      if (!/already exists|already connected/i.test(e.message)) throw e;
    });
  }

  private async disconnect(project: string): Promise<void> {
    await this.docker
      .run(['network', 'disconnect', edgeNetwork(this.instance, project), edgeContainer(this.instance)])
      .catch(() => undefined);
  }

  // ─── Projects ───────────────────────────────────────────────────────────────

  /** The declaration of a project, or of its instance N (`demo-N`), its recipes rendered. */
  private async declaration(name: string, instance = 1): Promise<Prepared> {
    const registry = await this.registry();
    const root = registry[name];
    if (!root) throw new OctopodError(`no project "${name}"; register it first`);
    return this.withRecipes(await this.declarationOf(name, root, registry, instance), true);
  }

  /** Where the variant a project's instance runs is kept (`up --variant`): octopod's state, never the project. */
  private variantFile(name: string, instance: number): string {
    return join('projects', instanceName(name, instance), 'variant.json');
  }

  private async chosenVariant(name: string, instance: number): Promise<string | undefined> {
    return (await this.readJson<{ variant?: string }>(this.variantFile(name, instance), {})).variant;
  }

  private async declarationOf(name: string, root: string, registry: Record<string, string>, instance: number): Promise<Declaration> {
    // The variant chosen at `up`; one no longer declared leaves the declaration as it is (status says so).
    const chosen = await this.chosenVariant(name, instance);
    const declaration = chosen ? await loadDeclaration(root, chosen).catch(() => loadDeclaration(root)) : await loadDeclaration(root);
    // Registered under a name its octopod.yaml no longer says: read as the other, it would act
    // on the other's containers (a down, an unregister). It is a problem to clear, not a project.
    if (declaration.project !== name) throw new OctopodError(renamed(name, declaration.project));
    if (instance === 1) return declaration;
    let copy: Declaration;
    try {
      copy = withInstance(declaration, instance);
    } catch (e) {
      throw new OctopodError((e as Error).message);
    }
    if (registry[copy.project]) throw new OctopodError(`instance ${instance} of "${name}" would be named "${copy.project}", which is a registered project`);
    return copy;
  }

  // ─── Recipes ────────────────────────────────────────────────────────────────

  /** Recipe folders for a project, from the most general to the closest. */
  private recipeDirs(declaration?: Declaration): string[] {
    return [
      BUILTIN_RECIPES,
      ...envRecipeDirs(),
      ...(declaration?.recipeDirs ?? []),
      ...(declaration ? [join(declaration.root, '.octopod', 'recipes')] : []),
    ];
  }

  private async render(declaration: Declaration, keepSecrets: boolean, withReach = true, beside?: RenderOptions['beside']) {
    const reach = withReach ? await this.reachWays(declaration, keepSecrets) : undefined;
    const book = await loadRecipes(this.recipeDirs(declaration)).catch((e: Error) => {
      throw new OctopodError(e.message);
    });
    const kept = keepSecrets ? await this.readSecrets(declaration.project, declaration.root) : {};
    try {
      return {
        book,
        rendered: renderServices({
          project: declaration.project,
          book,
          services: declaration.services ?? {},
          workspace: declaration.workspace ?? declaration.root,
          owner: currentOwner(),
          secrets: kept,
          edgePort: await this.edgePort({ choose: false }).catch(() => undefined),
          domain: projectDomain(declaration.project, declaration.group),
          ...(declaration.shareGroup
            ? {
                shared: {
                  project: this.sharedOf(declaration.shareGroup).project,
                  network: this.sharedNetwork(declaration.shareGroup, declaration.project),
                  tenant: declaration.project,
                  domain: projectDomain(this.sharedOf(declaration.shareGroup).project, declaration.shareGroup),
                },
              }
            : {}),
          ...(declaration.instance ? { instance: declaration.instance } : {}),
          ...(reach && Object.keys(reach).length > 0 ? { reach } : {}),
          ...(declaration.variant ? { variant: declaration.variant } : {}),
          ...(beside ? { beside } : {}),
          ...(keepSecrets ? {} : { secretFactory: () => '‹generated›' }),
        }),
      };
    } catch (e) {
      throw new OctopodError((e as Error).message);
    }
  }

  /**
   * A declaration with services made of recipes becomes one with one more compose file:
   * rendered into the project's `.octopod/` (with its build contexts), its routed services
   * exposed unless the project exposes them itself. Secrets generated for it are kept in
   * octopod's state, never in the project.
   */
  private async withRecipes(asDeclared: Declaration, write: boolean, beside?: { variant: string; changed: string[]; name: string; domain: string }): Promise<Prepared> {
    if (!asDeclared.services) return asDeclared;
    // Which services the group runs, as the project or the machine says: settled first.
    const declaration = settleSharing(asDeclared, await this.shareDefault());
    let { rendered } = await this.render(declaration, write);
    // A variant beside the project: rendered as the project (its secrets, its providers),
    // its own services at its address. Which they are, the first rendering says.
    const own = beside ? besideServices(rendered.services, beside.changed) : undefined;
    const apart = beside && own ? { services: own, domain: beside.domain } : undefined;
    if (apart) ({ rendered } = await this.render(declaration, write, true, apart));
    const dir = join(declaration.root, '.octopod');
    const composeFile = join(dir, `recipes.${beside ? beside.name : declaration.project}.json`);
    if (write) {
      // Every read of a project renders it (status, logs, the console's refresh): its secrets
      // are written only when one is new, and a secret kept is never replaced — not by this
      // rendering, nor by another process's that made a new one at the same moment. A
      // service gone from this rendering keeps its secrets too: its data may still need them.
      const file = join('projects', declaration.project, 'secrets.json');
      const stateKept = await secretsFile(this.path(file));
      const kept = await this.readSecrets(declaration.project, declaration.root);
      const merged: Record<string, Record<string, string>> = { ...kept };
      for (const [service, values] of Object.entries(rendered.secrets)) merged[service] = { ...values, ...kept[service] };
      if (JSON.stringify(merged) !== JSON.stringify(stateKept)) {
        await this.writeSecret(file, merged);
        // Another process kept other values first: render with those.
        if (Object.entries(rendered.secrets).some(([service, values]) => Object.entries(values).some(([k, v]) => merged[service][k] !== v))) {
          ({ rendered } = await this.render(declaration, write, true, apart));
        }
      }
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined);
      // A copy beside the data they unlock, unless it holds other values (said by status):
      // the data was made with the state's, or the copy's, and octopod does not guess which.
      const copy = projectSecrets(declaration.root, declaration.project);
      const secrets = await this.readSecrets(declaration.project);
      if ((await this.secretsDiffer(declaration)).length === 0) {
        const old = await secretsFile(copy).catch(() => ({}) as Record<string, Record<string, string>>);
        const both: Record<string, Record<string, string>> = { ...old };
        for (const [service, values] of Object.entries(secrets)) both[service] = { ...old[service], ...values };
        await writeIfChanged(copy, JSON.stringify(both, null, 2) + '\n', 0o600);
      }
      // The compose file carries the secrets in its environment: the operator's alone.
      await writeIfChanged(composeFile, JSON.stringify(rendered.compose, null, 2) + '\n', 0o600);
      for (const [path, content] of Object.entries(rendered.files)) {
        await mkdir(join(declaration.root, dirname(path)), { recursive: true });
        await writeIfChanged(join(declaration.root, path), content);
      }
      // A kept home, caches and temporary folders in .octopod/, created as the operator: docker would create them as root.
      for (const service of rendered.services) {
        if (service.home && !isAbsolute(service.home)) await mkdir(join(declaration.root, service.home), { recursive: true });
        for (const dir of [...(service.caches ?? []), ...(service.temp ?? [])]) await mkdir(join(declaration.root, dir), { recursive: true });
      }
    }
    const declared = new Set(declaration.expose.map((e) => e.service));
    // Beside the project, its own services only, under its address.
    const domain = projectDomain(declaration.project, declaration.group);
    const expose =
      beside && own
        ? declaration.expose.filter((e) => own.includes(e.service)).map((e) => ({ ...e, host: `${e.host.slice(0, -domain.length)}${beside.domain}` }))
        : [...declaration.expose];
    for (const service of rendered.services) {
      if (service.route === undefined || declared.has(service.name) || (own && !own.includes(service.name))) continue;
      const host = beside ? [...(service.route ? [service.route] : []), beside.domain].join('.') : fullHost(declaration.project, service.route || undefined, declaration.group);
      const taken = expose.find((e) => e.host === host);
      if (taken) throw new OctopodError(`services ${taken.service} and ${service.name} both want ${host}: expose one of them under a host of its own`);
      expose.push({ service: service.name, host });
    }
    // Tools' profile is never activated: `up` leaves them alone, `compose run` starts one.
    const profiles = [...new Set(Object.values(rendered.compose.services).flatMap((svc) => (svc.profiles as string[] | undefined) ?? []))].filter((p) => p !== TOOL_PROFILE);
    const tools = rendered.services.filter((s) => s.tool).map((s) => s.name);
    const shared = Object.keys(rendered.shared).length > 0 ? { sharedServices: rendered.shared, tenancies: rendered.tenancies } : {};
    const prepared: Prepared = { ...declaration, compose: [composeFile, ...declaration.compose], expose, ...(profiles.length > 0 ? { profiles } : {}), ...(tools.length > 0 ? { tools } : {}), ...shared };
    return beside && own ? { ...prepared, project: beside.name, base: declaration.project, beside: { variant: beside.variant, services: own }, made: rendered.services } : prepared;
  }

  /** The recipes a project (or any project) can name, and where each comes from. */
  async recipes(root?: string): Promise<{ recipes: { id: string; title: string; summary: string; dir: string; digest: string }[]; shadowed: Shadowed[] }> {
    const declaration = root ? await loadDeclaration(root).catch(() => ({ root, project: '', compose: [], expose: [] }) as Declaration) : undefined;
    const book = await loadRecipes(this.recipeDirs(declaration)).catch((e: Error) => {
      throw new OctopodError(e.message);
    });
    return {
      recipes: [...book.recipes.values()].map((e) => ({ id: e.id, title: e.recipe.title, summary: e.recipe.summary, dir: e.dir, digest: e.digest })),
      shadowed: book.shadowed,
    };
  }

  /**
   * A recipe's icon (an SVG of its folder), the one a project sees when it is named — its own
   * recipe folders included; a plain glyph for a recipe without one, or unknown.
   */
  async recipeIcon(id: string, project?: string): Promise<string> {
    const registry = await this.registry();
    const declaration = project && registry[project] ? await loadDeclaration(registry[project]).catch(() => undefined) : undefined;
    const book = await loadRecipes(this.recipeDirs(declaration)).catch(() => undefined);
    const entry = book?.recipes.get(id);
    if (entry?.recipe.icon) {
      const svg = await readFile(join(entry.dir, entry.id, entry.recipe.icon), 'utf8').catch(() => undefined);
      if (svg) return svg;
    }
    return GENERIC_ICON;
  }

  /** Each built recipe's Dockerfile against octopod's rules (`recipes --check`): a help, not a gate. */
  async checkRecipes(root?: string): Promise<{ recipes: { id: string; dir: string; problems: string[] }[] }> {
    const declaration = root ? await loadDeclaration(root).catch(() => ({ root, project: '', compose: [], expose: [] }) as Declaration) : undefined;
    const book = await loadRecipes(this.recipeDirs(declaration)).catch((e: Error) => {
      throw new OctopodError(e.message);
    });
    return {
      recipes: [...book.recipes.values()].filter((e) => e.dockerfile !== undefined).map((e) => ({ id: e.id, dir: e.dir, problems: lintDockerfile(e.dockerfile ?? '') })),
    };
  }

  /** What `up` would run for a project folder, registered or not: for an approval. Writes nothing. */
  async plan(root: string, instance = 1, variant?: string): Promise<{ project: string; group?: GroupPlace; text: string; services: RenderedService[]; compose: unknown }> {
    let declaration = await loadDeclaration(root, variant).catch((e: Error) => {
      throw new OctopodError(e.message);
    });
    if (instance > 1) declaration = withInstance(declaration, instance);
    declaration = settleSharing(declaration, await this.shareDefault());
    const { rendered } = await this.render(declaration, false);
    const group = declaration.shareGroup ? await this.groupPlace(declaration.shareGroup) : undefined;
    return {
      project: declaration.project,
      ...(group ? { group } : {}),
      text:
        formatPlan(declaration.project, rendered.services, declaration.workspace ?? declaration.root, projectDomain(declaration.project, declaration.group)) +
        (group ? `\ngroup ${group.name}'s shared services keep their data in ${group.data}${group.host ? ` (project ${group.host}'s group_data)` : ''}\n` : ''),
      services: rendered.services,
      compose: rendered.compose,
    };
  }

  private async writeSecret(file: string, value: unknown): Promise<void> {
    await this.writeAtomic(file, JSON.stringify(value, null, 2) + '\n', 0o600);
  }

  /** The instances beyond the first that have been brought up and not down. */
  private instances(base: string): Promise<number[]> {
    return this.readJson<number[]>(join('projects', base, 'instances.json'), []);
  }

  private async noteInstance(base: string, instance: number, running: boolean): Promise<void> {
    const now = new Set(await this.instances(base));
    if (running) now.add(instance);
    else now.delete(instance);
    await this.writeJson(join('projects', base, 'instances.json'), [...now].sort((a, b) => a - b));
  }

  private async routes(declaration: Declaration): Promise<Route[]> {
    const port = await this.edgePort({ choose: false });
    const resolved = await this.readJson<Record<string, ResolvedPort>>(join('projects', declaration.project, 'ports.json'), {});
    return declaration.expose.map((e) => {
      const r = resolved[e.host];
      return { service: e.service, url: this.url(e.host, port), ...(r ? { port: r.port, portSource: r.source } : {}) };
    });
  }

  /** The TCP ports an image exposes; pulled or built first when it is not there yet. */
  private async imageExposed(declaration: Declaration, service: string, spec: ComposeService): Promise<number[]> {
    const image = spec.image ?? `${declaration.project}-${service}`;
    const inspect = (): Promise<string> => this.docker.run(['image', 'inspect', image, '--format', '{{json .Config.ExposedPorts}}']);
    let out = await inspect().catch(() => undefined);
    if (out === undefined) {
      await this.docker.run([...this.composeArgs(declaration, false), spec.build ? 'build' : 'pull', service]).catch(() => '');
      out = await inspect().catch(() => 'null');
    }
    return imagePorts(JSON.parse(out.trim() || 'null') as Record<string, unknown> | null);
  }

  /** The port of each exposure: declared, else the compose file's, else the image's, else a guess. */
  private async resolvePorts(declaration: Declaration, services: Record<string, ComposeService>): Promise<Record<string, ResolvedPort>> {
    const out: Record<string, ResolvedPort> = {};
    for (const e of declaration.expose) {
      const spec = services[e.service] ?? {};
      const compose = composePorts(spec);
      const image = e.port === undefined && compose.length === 0 ? await this.imageExposed(declaration, e.service, spec) : [];
      out[e.host] = choosePort(e.port, compose, image);
    }
    return out;
  }

  private async project(declaration: Declaration): Promise<Project> {
    return {
      name: declaration.project,
      root: declaration.root,
      ...(declaration.group ? { group: declaration.group } : {}),
      ...(declaration.tags ? { tags: declaration.tags } : {}),
      ...(declaration.labels ? { labels: declaration.labels } : {}),
      ...(declaration.branch ? { branch: declaration.branch } : {}),
      ...(declaration.group && this.isSharedStack(declaration) ? { sharedOf: declaration.group } : {}),
      compose: declaration.compose,
      routes: await this.routes(declaration),
    };
  }

  async register(root: string): Promise<Project> {
    const declaration = await loadDeclaration(root);
    const registry = await this.registry();
    // A name that is another project's running instance (`demo-2`) is taken.
    const copyOf = /^(.+)-(\d+)$/.exec(declaration.project);
    if (copyOf && registry[copyOf[1]] && (await this.instances(copyOf[1])).includes(Number(copyOf[2]))) {
      throw new OctopodError(`"${declaration.project}" is instance ${copyOf[2]} of project "${copyOf[1]}"`);
    }
    const owner = registry[declaration.project];
    if (owner && owner !== root) throw new OctopodError(`project "${declaration.project}" is already registered from ${owner}`);
    // Beside the machine pool's shared services at the top of the domain: their addresses are taken.
    const pool = [...(await loadRecipes([BUILTIN_RECIPES])).recipes.values()].flatMap((e) => (e.recipe.route && e.recipe.route !== true ? [e.recipe.route.subdomain] : []));
    const reserved = reservedName(declaration.project, declaration.group, [...RESERVED_PROJECTS, ...pool]);
    if (reserved) throw new OctopodError(reserved);
    registry[declaration.project] = root;
    await this.writeJson('projects.json', registry);
    return this.project(await this.withRecipes(declaration, false));
  }

  /**
   * The project declared in a folder, registered if it is not yet — what `octopod up` does
   * in a freshly cloned project. A name already registered from another folder is refused,
   * as `register` refuses it.
   */
  async ensureRegistered(root: string): Promise<{ name: string; registered: boolean }> {
    const declaration = await loadDeclaration(root);
    const registry = await this.registry();
    if (registry[declaration.project] === root) return { name: declaration.project, registered: false };
    await this.register(root);
    return { name: declaration.project, registered: true };
  }

  /**
   * Every registered project — or those of a group, or carrying a tag. One that cannot be
   * read is listed with its problem (and only when nothing is filtered): it never hides the others.
   */
  async list(filter: { group?: string; tag?: string } = {}): Promise<Project[]> {
    const out: Project[] = [];
    const filtered = filter.group !== undefined || filter.tag !== undefined;
    const registry = await this.registry();
    const activity = await this.activity(Object.keys(registry)).catch(() => undefined);
    for (const project of await this.listed(registry, filter, filtered)) {
      const seen = activity?.get(project.name);
      out.push(activity ? { ...project, activity: seen ?? { containers: 0, running: 0 } } : project);
    }
    return out;
  }

  /**
   * Every project's containers, from two Docker calls whatever their number: each is the
   * project's by its compose project, an instance's (`<name>-<n>`) or a variant's beside it.
   */
  private async activity(names: string[]): Promise<Map<string, Activity>> {
    const out = new Map<string, Activity>();
    const ids = (await this.docker.run(['ps', '-aq', '--filter', 'label=com.docker.compose.project'])).split('\n').map((l) => l.trim()).filter(Boolean);
    if (ids.length === 0) return out;
    const format = '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "' + BESIDE_LABEL + '"}}|{{.State.Running}}|{{.State.StartedAt}}|{{.State.FinishedAt}}';
    const lines = (await this.docker.run(['inspect', '--format', format, ...ids])).split('\n').filter(Boolean);
    const known = new Set(names);
    for (const line of lines) {
      const [compose = '', beside = '', running, started = '', finished = ''] = line.split('|');
      const instance = /^(.+)-(\d+)$/.exec(compose);
      const name = beside && known.has(beside) ? beside : known.has(compose) ? compose : instance && known.has(instance[1]!) ? instance[1]! : undefined;
      if (!name) continue;
      const seen = out.get(name) ?? { containers: 0, running: 0 };
      seen.containers += 1;
      // Docker's zero time (0001-01-01) for a container that never started or stopped.
      const at = running === 'true' ? new Date().toISOString() : [started, finished].filter((t) => !t.startsWith('0001')).sort().pop();
      if (running === 'true') seen.running += 1;
      if (at && (!seen.last || at > seen.last)) seen.last = at;
      out.set(name, seen);
    }
    return out;
  }

  private async listed(registry: Record<string, string>, filter: { group?: string; tag?: string }, filtered: boolean): Promise<Project[]> {
    const out: Project[] = [];
    for (const [name, root] of Object.entries(registry)) {
      try {
        const project = await this.project(await this.declaration(name));
        if (filter.group !== undefined && project.group !== filter.group) continue;
        if (filter.tag !== undefined && !project.tags?.includes(filter.tag)) continue;
        out.push(project);
      } catch (e) {
        // Between a change of octopod on disk and the service's restart, old code reads new
        // recipes: say so, rather than what the old code made of them.
        const why = this.stale() ? `octopod changed on disk since this service started: it is restarting (${(e as Error).message})` : (e as Error).message;
        if (!filtered) out.push({ name, root, compose: [], routes: [], problem: why });
      }
    }
    return out;
  }

  private composeArgs(declaration: Declaration, withOverride: boolean): string[] {
    const files = declaration.compose.flatMap((f) => ['-f', f]);
    const override = withOverride ? ['-f', this.path('projects', declaration.project, 'override.json')] : [];
    const envFile = declaration.envFile ? ['--env-file', declaration.envFile] : [];
    const profiles = (declaration.profiles ?? []).flatMap((p) => ['--profile', p]);
    return ['compose', '-p', declaration.project, '--project-directory', declaration.root, ...envFile, ...profiles, ...files, ...override];
  }

  /**
   * The project's whole configuration, tools included: their volumes are bound into
   * .octopod/data like the others' (or `compose run` would make them Docker volumes), and
   * removed with them.
   */
  private configArgs(declaration: Declaration): string[] {
    const tools = declaration.tools ? ['--profile', TOOL_PROFILE] : [];
    return [...this.composeArgs(declaration, false), ...tools, 'config', '--format', 'json'];
  }

  /**
   * `options.variant`: switch to that variant, `null` back to the declaration as it is;
   * absent, the variant chosen last stays.
   */
  async up(name: string, instance = 1, options: { variant?: string | null } = {}): Promise<ProjectStatus> {
    // A variant with a url runs beside the project: the project itself stays as it is.
    const beside = options.variant ? await this.besideUrl(name, options.variant) : undefined;
    if (beside && instance > 1) throw new OctopodError(`variant ${options.variant} runs beside the project, which instance ${instance} cannot: octopod up ${name} --variant ${options.variant}`);
    const switched = options.variant !== undefined && !beside ? await this.chooseVariant(name, instance, options.variant) : undefined;
    const declaration = await this.declaration(name, instance);
    const config = JSON.parse(await this.docker.run(this.configArgs(declaration))) as {
      services?: Record<string, ComposeService>;
      volumes?: Record<string, ComposeVolume>;
    };
    if (instance > 1) {
      const blockers = duplicationBlockers(config.services ?? {});
      if (blockers.length > 0) throw new OctopodError(`"${name}" cannot run twice: ${blockers.join('; ')}`);
    }
    const data = dataVolumes(declaration.root, config.volumes ?? {}, instance);
    await this.prepareData(declaration, config.volumes ?? {}, data);
    // The project's folders its services mount: a missing one, Docker would create as root.
    const binds = bindSources(declaration.root, config.services ?? {});
    for (const source of binds) {
      if (!(await stat(source).then(() => true, () => false))) await mkdir(source, { recursive: true });
    }
    await this.writeJson(join('projects', declaration.project, 'binds.json'), binds);
    const ports = await this.resolvePorts(declaration, config.services ?? {});
    await this.writeJson(join('projects', declaration.project, 'ports.json'), ports);
    const override = projectOverride(this.instance, declaration, config.services ?? {}, data, Object.fromEntries(Object.entries(ports).map(([h, r]) => [h, r.port])));
    await this.writeJson(join('projects', declaration.project, 'override.json'), override);
    await this.edgeUp();
    // The group's services first: the project's network to them, and its tenancies, must be there.
    const { hosts: sharedHosts, notes: sharedNotes } = declaration.sharedServices ? await this.upShared(declaration) : { hosts: [], notes: [] };
    await this.writeJson(join('projects', declaration.project, 'hosts.json'), [...new Set([...declaration.expose.map((e) => e.host), ...sharedHosts])]);
    // compose builds an image only when it is missing: one whose recipe or build arguments
    // changed is built again here, before up recreates its container.
    // Its networks to the other projects it reaches: compose joins them, it does not make them.
    await this.prepareReach(declaration);
    const stale = await this.staleBuilds(declaration);
    if (stale.length > 0) await this.docker.run([...this.composeArgs(declaration, true), 'build', ...stale]);
    // --remove-orphans: a service the project no longer runs (now the group's, or gone from
    // its files) is taken away, its data left where it is.
    await composeUp(this.docker, [...this.composeArgs(declaration, true), 'up', '-d', '--remove-orphans']);
    await this.forgetOrphanVolumes(declaration, config.volumes ?? {});
    // Tools are not started, but built now: run on demand, they answer at once.
    if (declaration.tools) await this.docker.run([...this.composeArgs(declaration, true), '--profile', TOOL_PROFILE, 'build', ...declaration.tools]);
    // The images those builds replaced, now nameless: the project's only — a recipe's, and
    // one its own compose files build, which compose labels with the project.
    if (stale.length > 0 || declaration.tools) {
      await this.docker.run(['image', 'prune', '-f', '--filter', `label=${PROJECT_LABEL}=${declaration.project}`]).catch(() => undefined);
    }
    await this.docker.run(['image', 'prune', '-f', '--filter', `label=com.docker.compose.project=${declaration.project}`]).catch(() => undefined);
    await this.connect(declaration.project);
    // The services it reaches, and those that reach it: their containers may be new.
    await this.wireReach(declaration.project);
    // Its routes answer the host and its own containers; a group's shared services, the
    // projects that use them too — this one among them, now that its network exists.
    await this.writeAllowList(declaration.project, await this.allowMembers(declaration));
    if (declaration.shareGroup && declaration.sharedServices) await this.writeAllowList(this.sharedOf(declaration.shareGroup).project, await this.sharedMembers(declaration.shareGroup));
    if (instance > 1) await this.noteInstance(name, instance, true);
    const failed = [...sharedNotes, ...(switched ? await this.onSwitch(name, instance, declaration, switched) : [])];
    // The variants beside it, as `up --variant` left them, and the one asked for now: after
    // the project, whose services they use. One that does not start is said, the project stays up.
    if (instance === 1) {
      const wanted = [...new Set([...(await this.besideVariants(name)), ...(beside ? [options.variant!] : [])])];
      for (const v of wanted) {
        try {
          await this.upBeside(name, v);
        } catch (e) {
          if (v === options.variant) throw e;
          failed.push(`variant ${v} beside the project did not start: ${(e as Error).message}`);
        }
      }
    }
    const status = await this.status(name, instance);
    return failed.length > 0 ? { ...status, warnings: [...(status.warnings ?? []), ...failed] } : status;
  }

  // ─── Variants beside the project ────────────────────────────────────────────

  /** The variants run beside a project, as `up --variant` and `down --variant` left them: its `up` starts them again. */
  private async besideVariants(name: string): Promise<string[]> {
    return this.readJson<string[]>(join('projects', name, 'beside.json'), []);
  }

  private async noteBeside(name: string, variant: string, running: boolean): Promise<void> {
    const now = new Set(await this.besideVariants(name));
    if (running) now.add(variant);
    else now.delete(variant);
    await this.writeJson(join('projects', name, 'beside.json'), [...now].sort());
  }

  /** The url of a variant of a registered project, when it has one: it then runs beside the project. */
  private async besideUrl(name: string, variant: string): Promise<string | undefined> {
    const root = (await this.registry())[name];
    if (!root) throw new OctopodError(`no project "${name}"; register it first`);
    const declaration = await loadDeclaration(root).catch((e: Error) => {
      throw new OctopodError(e.message);
    });
    return declaration.variants?.find((v) => v.name === variant)?.url;
  }

  /**
   * A variant run beside the project: rendered as the project — its secrets, the services it
   * uses — under the compose project `<project>-<variant>`, its own services at
   * `<url>.<project's domain>`.
   */
  private async besideDeclaration(name: string, variant: string): Promise<Prepared> {
    const registry = await this.registry();
    const root = registry[name];
    if (!root) throw new OctopodError(`no project "${name}"; register it first`);
    const declaration = await loadDeclaration(root, variant).catch((e: Error) => {
      throw new OctopodError(e.message);
    });
    const info = declaration.variants?.find((v) => v.name === variant);
    if (!info?.url) throw new OctopodError(`variant ${variant} of "${name}" has no url: it switches the project (octopod up --variant ${variant}), it does not run beside it`);
    const copy = `${name}-${variant}`;
    if (!LABEL_RE.test(copy)) throw new OctopodError(`variant ${variant} of "${name}" would run as "${copy}", which is not a DNS label: a shorter name`);
    if (registry[copy]) throw new OctopodError(`variant ${variant} of "${name}" would run as "${copy}", which is a registered project`);
    return this.withRecipes(declaration, true, { variant, changed: info.services ?? [], name: copy, domain: `${info.url}.${projectDomain(name, declaration.group)}` });
  }

  /**
   * The network between a variant beside the project and the project: made by octopod,
   * internal. The project's services the variant does not run join it under their names
   * (`db` there is the project's); the variant's, under none — on it, the project never
   * sees the variant's `cache` for its own. Each side's own network is left as it is.
   */
  private besideNetwork(copy: string): string {
    return `${this.instance}-beside-${copy}`;
  }

  /** A variant beside the project up: its own services only (`--no-deps`), then wired to the project's others. */
  private async upBeside(name: string, variant: string): Promise<void> {
    const base = await this.declaration(name);
    const copy = await this.besideDeclaration(name, variant);
    const own = copy.beside!.services;
    const grouped = (copy.made ?? []).filter((s) => own.includes(s.name) && s.shared).map((s) => s.name);
    if (grouped.length > 0) throw new OctopodError(`variant ${variant}: ${grouped.join(', ')} is run by the group, not by the project: it cannot run beside it`);
    for (const e of copy.expose) {
      const taken = base.expose.find((b) => b.host === e.host);
      if (taken) throw new OctopodError(`variant ${variant}: ${e.host} is already the project's ${taken.service}: another url`);
    }
    const config = JSON.parse(await this.docker.run(this.configArgs(copy))) as { services?: Record<string, ComposeService> };
    const services = config.services ?? {};
    // Its data is the project's: two containers on one database's files would break it.
    for (const s of own) {
      const kept = (services[s]?.volumes ?? []).filter((v) => typeof v === 'object' && v.type === 'volume' && v.source);
      if (kept.length > 0) throw new OctopodError(`variant ${variant}: ${s} keeps data, which the project's ${s} has: a variant that changes it switches (no url)`);
    }
    const binds = bindSources(copy.root, Object.fromEntries(own.filter((s) => services[s]).map((s) => [s, services[s]])));
    for (const source of binds) {
      if (!(await stat(source).then(() => true, () => false))) await mkdir(source, { recursive: true });
    }
    const ports = await this.resolvePorts(copy, services);
    await this.writeJson(join('projects', copy.project, 'ports.json'), ports);
    const override = projectOverride(this.instance, copy, services, {}, Object.fromEntries(Object.entries(ports).map(([h, r]) => [h, r.port])));
    const labelled = override.services as Record<string, { labels?: Record<string, string> }>;
    for (const s of own) labelled[s] = { ...labelled[s], labels: { ...labelled[s]?.labels, [BESIDE_LABEL]: name } };
    await this.writeJson(join('projects', copy.project, 'override.json'), override);
    // Its containers reach its own hosts, and the project's, at the browser's URLs.
    const hosts = await this.readJson<string[]>(join('projects', name, 'hosts.json'), []);
    await this.writeJson(join('projects', copy.project, 'hosts.json'), [...new Set([...copy.expose.map((e) => e.host), ...hosts])]);
    const stale = (await this.staleBuilds(copy)).filter((s) => own.includes(s));
    if (stale.length > 0) await this.docker.run([...this.composeArgs(copy, true), 'build', ...stale]);
    await composeUp(this.docker, [...this.composeArgs(copy, true), 'up', '-d', '--no-deps', '--remove-orphans', ...own]);
    await this.connect(copy.project);
    const network = this.besideNetwork(copy.project);
    if (!(await this.docker.run(['network', 'inspect', network]).then(() => true, () => false))) {
      await this.docker.run(['network', 'create', '--internal', '--label', `${BESIDE_LABEL}=${name}`, network]);
    }
    await this.wireBeside(name, copy.project, own);
    // Its routes answer it and the project; the project's (and its group's), it too.
    await this.noteBeside(name, variant, true);
    await this.writeAllowList(copy.project, [name]);
    await this.writeAllowList(name, await this.allowMembers(base));
    if (base.shareGroup && base.sharedServices) await this.writeAllowList(this.sharedOf(base.shareGroup).project, await this.sharedMembers(base.shareGroup));
  }

  /** Who a project's routes answer besides itself: the group's projects for its shared stack, its variants beside it. */
  private async allowMembers(declaration: Declaration): Promise<string[]> {
    const group = declaration.group;
    const members = group && declaration.project === this.sharedOf(group).project ? await this.sharedMembers(group) : [];
    const besides = declaration.instance && declaration.instance > 1 ? [] : (await this.besideVariants(declaration.project)).map((v) => `${declaration.project}-${v}`);
    return [...members, ...besides];
  }

  /** The containers of a compose project, with their service: running ones, or all. */
  private async composeContainers(project: string, all = false): Promise<{ id: string; service: string }[]> {
    const out = await this.docker
      .run(['ps', ...(all ? ['-a'] : []), '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.ID}} {{.Label "com.docker.compose.service"}}'])
      .catch(() => '');
    return out
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [id, service = ''] = l.split(' ');
        return { id, service };
      });
  }

  /** On the network between them: the variant's containers under no name, the project's others under their own. */
  private async wireBeside(name: string, copy: string, own: string[]): Promise<void> {
    const network = this.besideNetwork(copy);
    // Already there: Docker refuses a second time, nothing to do.
    for (const c of await this.composeContainers(copy)) await this.docker.run(['network', 'connect', network, c.id]).catch(() => undefined);
    for (const c of await this.composeContainers(name)) {
      if (!c.service || own.includes(c.service)) continue;
      await this.docker.run(['network', 'connect', '--alias', c.service, network, c.id]).catch(() => undefined);
    }
  }

  /**
   * A variant beside the project down — its containers, its networks, the one between them
   * once both sides are off it. `forget`: not started again by the project's `up` (`down --variant`).
   */
  private async downBeside(name: string, variant: string, forget: boolean): Promise<void> {
    const copy = `${name}-${variant}`;
    await this.disconnect(copy);
    const network = this.besideNetwork(copy);
    for (const c of [...(await this.composeContainers(name, true)), ...(await this.composeContainers(copy, true))]) {
      await this.docker.run(['network', 'disconnect', '--force', network, c.id]).catch(() => undefined);
    }
    const declaration = await this.besideDeclaration(name, variant).catch(() => undefined);
    const done = declaration ? await this.docker.run([...this.composeArgs(declaration, true), 'down', '--remove-orphans']).then(() => true, () => false) : false;
    if (!done) {
      // No longer declared, or never up: what runs under its name, by Docker's labels.
      const ids = (await this.composeContainers(copy, true)).map((c) => c.id);
      if (ids.length > 0) await this.docker.run(['rm', '-f', ...ids]).catch(() => undefined);
      for (const network of [`${copy}_default`, edgeNetwork(this.instance, copy)]) await this.docker.run(['network', 'rm', network]).catch(() => undefined);
    }
    await this.docker.run(['network', 'rm', network]).catch(() => undefined);
    if (forget) {
      await this.noteBeside(name, variant, false);
      await rm(this.path('edge', 'dynamic', `from-${copy}.yml`), { force: true });
      await rm(this.path('projects', copy), { recursive: true, force: true });
    }
  }

  /** The variants beside a project as they run, or why one cannot be read. */
  private async besideStates(name: string): Promise<{ beside: BesideStatus[]; warnings: string[] }> {
    const beside: BesideStatus[] = [];
    const warnings: string[] = [];
    for (const variant of await this.besideVariants(name)) {
      const copy = await this.besideDeclaration(name, variant).catch((e: Error) => e);
      if (copy instanceof Error) {
        warnings.push(`variant ${variant} beside the project: ${copy.message} — octopod down --variant ${variant}`);
        continue;
      }
      const running = new Map((await this.composeContainers(copy.project, true)).map((c) => [c.service, c.id]));
      const rows = await this.docker.run([...this.composeArgs(copy, false), 'ps', '--all', '--format', 'json']).catch(() => '');
      const parsed = rows.trim().startsWith('[') ? (JSON.parse(rows) as Record<string, string>[]) : rows.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>);
      const code = await this.codeOf(copy.project);
      const services = copy.beside!.services.map((s) => {
        const r = parsed.find((x) => x.Service === s);
        return { service: s, state: r?.State ?? (running.has(s) ? 'created' : 'down'), ...(r?.Health ? { health: r.Health } : {}), ...(code.has(s) ? { code: code.get(s) } : {}) };
      });
      warnings.push(...this.codeSignals(code, copy.branch).map((w) => `variant ${variant}: ${w}`));
      beside.push({ variant, project: copy.project, routes: await this.routes(copy), services, ...(copy.labels ? { labels: copy.labels } : {}), ...(copy.branch ? { branch: copy.branch } : {}) });
    }
    return { beside, warnings };
  }

  /**
   * Keep the variant chosen for an instance, a declared one only. Returns what the switch
   * was, or nothing when it is the one already running.
   */
  private async chooseVariant(name: string, instance: number, variant: string | null): Promise<{ from?: string; to?: string } | undefined> {
    const root = (await this.registry())[name];
    if (!root) throw new OctopodError(`no project "${name}"; register it first`);
    if (variant) {
      await loadDeclaration(root, variant).catch((e: Error) => {
        throw new OctopodError(e.message);
      });
    }
    const from = await this.chosenVariant(name, instance);
    const to = variant ?? undefined;
    if (from === to) return undefined;
    await this.writeJson(this.variantFile(name, instance), to ? { variant: to } : {});
    return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  }

  /**
   * After an `up` that switched variants: the actions of the variant switched to, or of the
   * one left for the declaration (a cache to empty, a worker to start again). What fails is
   * said, the project stays up.
   */
  private async onSwitch(name: string, instance: number, declaration: Declaration, switched: { from?: string; to?: string }): Promise<string[]> {
    const which = switched.to ?? switched.from;
    const actions = declaration.variants?.find((v) => v.name === which)?.onSwitch ?? [];
    const failed: string[] = [];
    for (const step of actions) {
      const [service, action] = step.split('/') as [string, string];
      const done = await this.runAction(name, service, action, { instance }).catch((e: Error) => ({ ok: false, code: -1, stderr: e.message }));
      if (!done.ok) failed.push(`on-switch ${step} failed: ${done.stderr.trim().split('\n').slice(-1)[0] || `exit ${done.code}`}`);
    }
    return failed;
  }

  /**
   * The volume objects of services the project no longer runs: octopod's pointers to its
   * `.octopod/data` only — the data stays, and a volume of Docker's own storage is left alone.
   */
  private async forgetOrphanVolumes(declaration: Declaration, volumes: Record<string, ComposeVolume>): Promise<void> {
    const kept = new Set(Object.entries(volumes).map(([key, v]) => v.name ?? `${declaration.project}_${key}`));
    const listed = await this.docker.run(['volume', 'ls', '--filter', `label=com.docker.compose.project=${declaration.project}`, '--format', '{{.Name}}']).catch(() => '');
    const ours = join(declaration.root, DATA_DIR);
    for (const name of listed.split('\n').map((l) => l.trim()).filter((l) => l && !kept.has(l))) {
      const options = await this.docker.run(['volume', 'inspect', name, '--format', '{{json .Options}}']).catch(() => 'null');
      const device = ((JSON.parse(options.trim() || 'null') ?? {}) as Record<string, string>).device ?? '';
      if (device === ours || device.startsWith(`${ours}/`)) await this.docker.run(['volume', 'rm', name]).catch(() => undefined);
    }
  }

  /**
   * The data folders, in the project, before compose binds them; and a refusal when a
   * volume of the same name already holds data in Docker's storage — binding over it would
   * hide that data, and moving it is the operator's call.
   */
  private async prepareData(declaration: Declaration, volumes: Record<string, ComposeVolume>, data: Record<string, string>): Promise<void> {
    if (Object.keys(data).length === 0) return;
    const dir = join(declaration.root, '.octopod');
    await mkdir(dir, { recursive: true });
    // The data is the project's, not its history: git leaves the folder alone, and the
    // project's own .gitignore is not touched.
    await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined);
    for (const [key, device] of Object.entries(data)) {
      const volume = volumes[key]?.name ?? `${declaration.project}_${key}`;
      const found = await this.docker.run(['volume', 'inspect', volume, '--format', '{{json .Options}}']).catch(() => undefined);
      if (found !== undefined) {
        const options = (JSON.parse(found.trim() || 'null') ?? {}) as Record<string, string>;
        if (options.device !== device) {
          throw new OctopodError(
            `volume ${volume} already holds data in Docker's storage; octopod keeps data in the project (${DATA_DIR}/${key}). ` +
              `Copy it there and remove the volume, then up again: ` +
              `docker run --rm -v ${volume}:/from -v ${device}:/to alpine cp -a /from/. /to/ && docker volume rm ${volume}`,
          );
        }
      }
      await mkdir(device, { recursive: true });
    }
  }

  /**
   * The Docker volume objects octopod bound into the project: pointers only — the data is
   * in `.octopod/data` and stays. Left behind, a pointer to a folder that moved would make
   * the next `up` of the same name refuse. Volumes the project configured itself are not
   * octopod's and are left alone.
   */
  private async forgetDataVolumes(name: string, instance: number): Promise<void> {
    const declaration = await this.declaration(name, instance).catch(() => undefined);
    if (!declaration) return;
    const config = await this.docker
      .run(this.configArgs(declaration))
      .then((out) => JSON.parse(out) as { volumes?: Record<string, ComposeVolume> })
      .catch(() => undefined);
    for (const key of Object.keys(dataVolumes(declaration.root, config?.volumes ?? {}, instance))) {
      const volume = config?.volumes?.[key]?.name ?? `${declaration.project}_${key}`;
      await this.docker.run(['volume', 'rm', volume]).catch(() => undefined);
    }
  }

  /** A port octopod had to choose or guess: said, so a wrong one is found in a glance. */
  private async portWarnings(declaration: Declaration): Promise<string[]> {
    const resolved = await this.readJson<Record<string, ResolvedPort>>(join('projects', declaration.project, 'ports.json'), {});
    const out: string[] = [];
    for (const [host, r] of Object.entries(resolved)) {
      if (r.source === 'guess') out.push(`${host}: no port found in the compose file or the image; routing to ${r.port} — set port: in octopod.yaml`);
      else if (r.candidates.length > 1) out.push(`${host}: port ${r.port} chosen among ${r.candidates.join(', ')} (${r.source}) — set port: in octopod.yaml for another`);
    }
    return out;
  }

  /**
   * Data folders holding files the operator does not own: a service that writes as root
   * (or as its image's own user) leaves files in the project that only root can delete.
   * octopod does not force a user on an image; it says which folder, so the service gets
   * a `user:` or its Dockerfile is adjusted.
   */
  private async foreignData(declaration: Declaration): Promise<string[]> {
    const uid = process.getuid?.();
    if (uid === undefined) return [];
    const base = join(declaration.root, DATA_DIR);
    const folders = await readdir(base).catch(() => [] as string[]);
    const out: string[] = [];
    for (const folder of folders) {
      const dir = join(base, folder);
      const entries = [dir, ...(await readdir(dir).catch(() => [] as string[])).map((e) => join(dir, e))];
      const owners = new Set<number>();
      for (const entry of entries) {
        const info = await lstat(entry).catch(() => undefined);
        if (info && info.uid !== uid) owners.add(info.uid);
      }
      if (owners.size > 0) {
        out.push(`${DATA_DIR}/${folder} holds files owned by uid ${[...owners].join(', ')}, not you: run the service that writes it as your user (user: in compose, or in its Dockerfile)`);
      }
    }
    return out;
  }

  /**
   * The project's mounted folders (as `up` last found them) that the operator does not own:
   * what a service writes there, or what Docker created there as root before octopod made
   * them, the operator can neither change nor remove. `.octopod/data` is foreignData's.
   */
  private async foreignBinds(declaration: Declaration): Promise<string[]> {
    const uid = process.getuid?.();
    if (uid === undefined) return [];
    const binds = await this.readJson<string[]>(join('projects', declaration.project, 'binds.json'), []);
    const data = join(declaration.root, DATA_DIR);
    const out: string[] = [];
    for (const source of binds) {
      if (source === data || source.startsWith(`${data}/`)) continue;
      const info = await lstat(source).catch(() => undefined);
      if (info && info.uid !== uid) {
        out.push(`${relative(declaration.root, source)} is owned by uid ${info.uid}, not you: neither you nor a service running as you can write there — give it back (sudo chown -R $(id -u):$(id -g) ${source})`);
      }
    }
    return out;
  }

  /**
   * `options.variant`: only that variant beside the project (one with a url), which the
   * project's `up` then no longer starts. Without it, the project and the variants beside
   * it, which its next `up` starts again.
   */
  async down(name: string, options: { volumes?: boolean; instance?: number; images?: boolean; variant?: string } = {}): Promise<ProjectStatus> {
    const instance = options.instance ?? 1;
    if (options.variant) {
      const remembered = (await this.besideVariants(name)).includes(options.variant);
      if (!remembered && !(await this.besideUrl(name, options.variant))) {
        throw new OctopodError(`variant ${options.variant} does not run beside "${name}": a variant without a url switches the project — octopod up ${name} --variant -`);
      }
      await this.downBeside(name, options.variant, true);
      return this.status(name);
    }
    if (instance === 1) for (const v of await this.besideVariants(name)) await this.downBeside(name, v, false);
    const declaration = await this.declaration(name, instance);
    // Before `down`: compose cannot remove a network the edge is still attached to.
    await this.disconnect(declaration.project);
    // `--rmi local`: the images compose built for the project (recipes that build), never a pulled one.
    // Tools' profile too: their image goes with the others, and a one-off left behind with them.
    const tools = declaration.services ? ['--profile', TOOL_PROFILE] : [];
    await this.docker.run([...this.composeArgs(declaration, true), ...tools, 'down', ...(options.volumes ? ['--volumes'] : []), ...(options.images ? ['--rmi', 'local'] : [])]);
    await this.unwireReach(declaration.project);
    // `--rmi local` leaves an image compose was told the name of: a variant's.
    if (options.images) {
      const ids = (await this.docker.run(['image', 'ls', '-q', '--filter', `label=${PROJECT_LABEL}=${declaration.project}`]).catch(() => '')).trim().split('\n').filter(Boolean);
      if (ids.length > 0) await this.docker.run(['image', 'rm', '-f', ...new Set(ids)]).catch(() => undefined);
    }
    if (instance > 1) await this.noteInstance(name, instance, false);
    if (declaration.sharedServices && declaration.shareGroup) await this.downSharedWhenIdle(declaration.shareGroup);
    return this.status(name, instance);
  }

  // ─── A group's shared services ──────────────────────────────────────────────

  /**
   * Where a group's shared services live: a project of their own, `<group>-shared`, made by
   * octopod in its state directory (its data too: it belongs to no one project), on a
   * network the projects that use them join.
   */
  private sharedOf(group: string): { project: string; dir: string } {
    return { project: `${group}-shared`, dir: this.path('groups', group) };
  }

  /**
   * Where a group's shared services keep their files, data included: in the `.octopod/group/`
   * of the registered project of the group that says `group_data: true` — they travel with
   * it — or else in octopod's state directory.
   */
  async groupPlace(group: string): Promise<GroupPlace> {
    const { project, dir: state } = this.sharedOf(group);
    const hosts: { name: string; root: string }[] = [];
    for (const [name, root] of Object.entries(await this.registry())) {
      if (name === project) continue;
      const declared = await loadDeclaration(root).catch(() => undefined);
      if (declared?.project === name && declared.group === group && declared.groupData) hosts.push({ name, root });
    }
    if (hosts.length > 1) throw new OctopodError(`group ${group}: ${hosts.map((h) => h.name).join(' and ')} each say group_data: true — one project keeps the group's data`);
    const dir = hosts[0] ? join(hosts[0].root, GROUP_DIR) : state;
    return { name: group, stack: project, dir, data: join(dir, DATA_DIR), secrets: projectSecrets(dir, project), ...(hosts[0] ? { host: hosts[0].name } : {}) };
  }

  /** Whether a folder is where octopod keeps a group's shared services: its state's, or a project's. */
  private isSharedRoot(root: string): boolean {
    return dirname(root) === this.path('groups') || root.endsWith(`/${GROUP_DIR}`);
  }

  /**
   * A group's files moved to where it now keeps them (a project said, or stopped saying,
   * `group_data: true`), its stack down first. Refused when both places hold data: octopod
   * does not choose between two databases. Across disks, it says the command: it never
   * copies then deletes a database on its own.
   */
  private async moveGroup(group: string, from: string, to: string): Promise<string | undefined> {
    const hasData = async (dir: string) => (await readdir(join(dir, DATA_DIR)).catch(() => [])).length > 0;
    if (!(await hasData(from))) return undefined;
    if (await hasData(to)) throw new OctopodError(`group ${group} has data in ${from} and in ${to}: keep one, move the other away, then up again`);
    const { project } = this.sharedOf(group);
    await this.down(project).catch(() => undefined);
    // Docker's volume objects point at the old folder: forgotten, the data stays.
    await this.forgetDataVolumes(project, 1);
    // What is there is octopod's own rendering, with no data: made again by this up.
    await rm(to, { recursive: true, force: true });
    await mkdir(dirname(to), { recursive: true });
    await rename(from, to).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'EXDEV') throw new OctopodError(`group ${group}'s data is to move from ${from} to ${to}, on another disk: with the group down, mv ${from} ${to}, then up again`);
      throw e;
    });
    return `group ${group}'s files moved from ${from} to ${to}`;
  }

  /**
   * The network between a group's shared services and one project: one per project, so a
   * project reaches the shared services and nothing of the group's other projects.
   */
  private sharedNetwork(group: string, project: string): string {
    return `${this.instance}-${group}-shared-${project}`;
  }

  /** The machine's default for `shared:` (`octopod share`): what every project shares unless it says otherwise. */
  async shareDefault(): Promise<ShareList | undefined> {
    return (await this.readJson<{ share?: ShareList }>('config.json', {})).share;
  }

  /** Sets the machine's default (`true`: the databases; a list of recipes), or clears it (`null`). */
  async setShareDefault(share: ShareList | null): Promise<{ share: ShareList | null }> {
    const config = await this.readJson<Record<string, unknown>>('config.json', {});
    if (share === null) delete config.share;
    else config.share = share;
    await this.writeJson('config.json', config);
    return { share };
  }

  /**
   * The projects that use a group's shared services, each instance by its own name, with
   * which servers each uses under which of its own names. The group's own stack is none.
   */
  private async membersOf(group: string): Promise<{ name: string; base: string; instance: number; shared: NonNullable<Prepared['sharedServices']> }[]> {
    const machine = await this.shareDefault();
    const members: { name: string; base: string; instance: number; shared: NonNullable<Prepared['sharedServices']> }[] = [];
    for (const [name, root] of Object.entries(await this.registry())) {
      if (name === this.sharedOf(group).project) continue;
      const declared = await loadDeclaration(root).catch(() => undefined);
      if (!declared || declared.project !== name) continue;
      const settled = settleSharing(declared, machine);
      if (settled.shareGroup !== group) continue;
      const prepared = await this.withRecipes(settled, false).catch(() => undefined);
      if (!prepared?.sharedServices) continue;
      for (const n of [1, ...(await this.instances(name))]) members.push({ name: instanceName(name, n), base: name, instance: n, shared: prepared.sharedServices });
    }
    return members;
  }

  /** The names of the projects that use a group's shared services: who their routes answer. */
  private async sharedMembers(group: string): Promise<string[]> {
    const out: string[] = [];
    for (const m of await this.membersOf(group)) {
      out.push(m.name);
      // Its variants beside it use the same shared services.
      if (m.instance === 1) out.push(...(await this.besideVariants(m.base)).map((v) => `${m.base}-${v}`));
    }
    return out;
  }

  /**
   * The group's shared servers up — one per recipe and way of asking (`mariadb-11-4`), each
   * known in a project by the project's own name for it — then this project's tenancies made
   * in them. Returns their hosts: the project reaches them at the browser's URLs too.
   */
  private async upShared(declaration: Prepared): Promise<{ hosts: string[]; notes: string[] }> {
    const group = declaration.shareGroup!;
    const { project } = this.sharedOf(group);
    const place = await this.groupPlace(group);
    const dir = place.dir;
    const registry = await this.registry();
    const notes: string[] = [];
    if (registry[project] && registry[project] !== dir) {
      if (!this.isSharedRoot(registry[project])) throw new OctopodError(`"${project}" is a registered project: group ${group}'s shared services need that name`);
      const moved = await this.moveGroup(group, registry[project], dir);
      if (moved) notes.push(moved);
    }
    // A group born here while a project of it already has a tenant's password: its data is
    // likely on another machine, and this group starts empty, with new passwords.
    const fresh = (await readdir(place.data).catch(() => [])).length === 0;
    if (fresh) {
      const copy = await secretsFile(projectSecrets(declaration.root, declaration.project)).catch(() => ({}) as Record<string, Record<string, string>>);
      const known = Object.keys(declaration.sharedServices ?? {}).filter((local) => copy[local] && Object.keys(copy[local]).length > 0);
      if (known.length > 0)
        notes.push(
          `group ${group} starts empty in ${dir}, yet ${declaration.project} already has passwords for ${known.join(', ')}: if the group's data is on another machine, down the group, bring its folder here (${place.data}), and up again`,
        );
    }
    const members = (await this.membersOf(group)).filter((m) => m.name !== declaration.project);
    members.push({ name: declaration.project, base: declaration.project, instance: declaration.instance ?? 1, shared: declaration.sharedServices! });
    const servers: Record<string, { recipe: string; params: Record<string, unknown> }> = {};
    const aliases: Record<string, Record<string, string[]>> = {};
    for (const m of members) {
      for (const [local, s] of Object.entries(m.shared)) {
        servers[s.server] = { recipe: s.recipe, params: s.params };
        ((aliases[m.name] ??= {})[s.server] ??= []).push(local);
      }
    }
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, DECLARATION_FILE),
      // shared: false — the stack runs them; it shares nothing with anyone.
      JSON.stringify({ project, group, compose: ['network.json'], services: Object.fromEntries(Object.entries(servers).map(([s, r]) => [s, { recipe: r.recipe, ...r.params, shared: false }])) }, null, 2) + '\n',
    );
    await writeFile(join(dir, 'network.json'), sharedNetworks(Object.keys(servers), Object.fromEntries(members.map((m) => [m.name, this.sharedNetwork(group, m.name)])), aliases));
    if (registry[project] !== dir) await this.writeJson('projects.json', { ...registry, [project]: dir });
    await this.up(project);
    // A tenancy is made in a running server, ready: healthy, when it can say so.
    const serverOf = (local: string) => declaration.sharedServices![local]!.server;
    const waiting = [...new Set((declaration.tenancies ?? []).map((t) => serverOf(t.service)))];
    for (let i = 0; waiting.length > 0; i++) {
      const status = await this.status(project);
      const ready = waiting.every((s) => status.services.some((x) => x.service === s && x.state === 'running' && (!x.health || x.health === 'healthy')));
      if (ready) break;
      if (i >= 120) throw new OctopodError(`group ${group}'s ${waiting.join(', ')} not ready after 2 minutes: octopod logs ${project}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    const stack = await this.declaration(project);
    for (const t of declaration.tenancies ?? []) {
      // The secret on the command's input, never on a command line.
      await this.docker
        .run([...this.composeArgs(stack, true), 'exec', '-T', '-e', `TENANT=${t.tenant}`, serverOf(t.service), ...t.command], { input: `${t.secret ?? ''}\n`, timeoutMs: 60_000, withStderr: true })
        .catch((e: Error) => {
          throw new OctopodError(`${t.tenant}'s tenancy in ${project}/${serverOf(t.service)} failed: ${e.message}`);
        });
    }
    return { hosts: await this.readJson<string[]>(join('projects', project, 'hosts.json'), []), notes };
  }

  /** The group's shared services down, once no project that uses them runs. */
  private async downSharedWhenIdle(group: string): Promise<void> {
    const { project } = this.sharedOf(group);
    if (!(await this.registry())[project]) return;
    for (const m of await this.membersOf(group)) {
      const status = await this.status(m.base, m.instance).catch(() => undefined);
      if (status?.services.some((s) => s.state === 'running')) return;
    }
    await this.down(project);
  }

  // ─── Another project's services ─────────────────────────────────────────────

  /**
   * The network between a project and another it reaches (`reach:`): one per pair, internal,
   * made by octopod. The reached services join it under `<project>-<service>` alone, the
   * reaching ones as they are: neither joins the other's own network, where a bare name
   * (`db`) would answer for two services.
   */
  private reachNetwork(consumer: string, target: string): string {
    return `${this.instance}-reach-${consumer}-${target}`;
  }

  /** What a project's services reach, as `reach.json` keeps it for both projects' `up`. */
  private reachOf(declaration: Declaration): Reach[] {
    const out: Reach[] = [];
    for (const request of Object.values(declaration.services ?? {})) {
      for (const [target, services] of Object.entries(request.reach ?? {})) {
        for (const service of services) {
          if (target === declaration.project || out.some((r) => r.target === target && r.service === service)) continue;
          out.push({ consumer: declaration.project, target, service, network: this.reachNetwork(declaration.project, target), alias: reachAlias(target, service) });
        }
      }
    }
    return out;
  }

  /**
   * For the rendering of a project that reaches others: each one's network, and the URL each
   * reached service answers at on it, from what its recipe exports (with the reached
   * project's secrets, or placeholders for a plan). A project not registered, or not made of
   * recipes, gives no URL: the name still answers once it runs.
   */
  private async reachWays(declaration: Declaration, keepSecrets: boolean): Promise<RenderOptions['reach']> {
    const wanted = this.reachOf(declaration);
    if (wanted.length === 0) return undefined;
    const registry = await this.registry();
    const ways: NonNullable<RenderOptions['reach']> = {};
    for (const target of new Set(wanted.map((r) => r.target))) {
      const urls: Record<string, string> = {};
      const root = registry[target];
      const other = root ? await loadDeclaration(root).catch(() => undefined) : undefined;
      if (other?.services) {
        const settled = settleSharing(other, await this.shareDefault());
        const exported = await this.render(settled, keepSecrets, false).then((r) => r.rendered.exports, () => ({}) as Record<string, Record<string, string>>);
        for (const r of wanted.filter((w) => w.target === target)) {
          const e = exported[r.service];
          if (e?.url) urls[r.service] = reachUrl(e.url, e.host ?? r.service, r.alias);
        }
      }
      ways[target] = { network: this.reachNetwork(declaration.project, target), urls };
    }
    return ways;
  }

  /** Before a project's `up`: its networks to the projects it reaches made, those it no longer reaches taken away. */
  private async prepareReach(declaration: Declaration): Promise<void> {
    const wanted = this.reachOf(declaration);
    const kept = await this.readJson<Reach[]>('reach.json', []);
    const before = kept.filter((r) => r.consumer === declaration.project);
    if (wanted.length === 0 && before.length === 0) return;
    for (const old of before.filter((b) => !wanted.some((w) => w.network === b.network && w.service === b.service))) await this.cutReach(old);
    for (const network of new Set(before.map((b) => b.network))) {
      if (!wanted.some((w) => w.network === network)) await this.docker.run(['network', 'rm', network]).catch(() => undefined);
    }
    for (const network of new Set(wanted.map((w) => w.network))) {
      const exists = await this.docker.run(['network', 'inspect', network]).then(() => true, () => false);
      if (!exists) await this.docker.run(['network', 'create', '--internal', '--label', `octopod.reach=${declaration.project}`, network]);
    }
    await this.writeJson('reach.json', [...kept.filter((r) => r.consumer !== declaration.project), ...wanted]);
  }

  /** The container a reached service runs in, if it runs. */
  private async reachedContainer(r: Reach): Promise<string | undefined> {
    const out = await this.docker.run(['ps', '-q', '--filter', `label=com.docker.compose.project=${r.target}`, '--filter', `label=com.docker.compose.service=${r.service}`]).catch(() => '');
    return out.trim().split('\n').filter(Boolean)[0];
  }

  /** After an `up`: the reached services on their networks, under their names there — those of this project, and those it reaches. */
  private async wireReach(project: string): Promise<void> {
    for (const r of (await this.readJson<Reach[]>('reach.json', [])).filter((x) => x.consumer === project || x.target === project)) {
      const id = await this.reachedContainer(r);
      if (!id) continue;
      // Already there: Docker refuses a second time, nothing to do.
      await this.docker.run(['network', 'connect', '--alias', r.alias, r.network, id]).catch(() => undefined);
    }
  }

  private async cutReach(r: Reach): Promise<void> {
    const id = await this.reachedContainer(r);
    if (id) await this.docker.run(['network', 'disconnect', '--force', r.network, id]).catch(() => undefined);
  }

  /** After a project's `down`: its networks to the others taken away; the projects it reached keep running. */
  private async unwireReach(project: string): Promise<void> {
    const kept = await this.readJson<Reach[]>('reach.json', []);
    const mine = kept.filter((r) => r.consumer === project);
    if (mine.length === 0) return;
    for (const r of mine) await this.cutReach(r);
    for (const network of new Set(mine.map((r) => r.network))) await this.docker.run(['network', 'rm', network]).catch(() => undefined);
    await this.writeJson('reach.json', kept.filter((r) => r.consumer !== project));
  }

  /** What a project reaches and cannot: not registered, not running, not on the network yet. */
  private async reachWarnings(declaration: Declaration): Promise<string[]> {
    const wanted = this.reachOf(declaration);
    if (wanted.length === 0) return [];
    const registry = await this.registry();
    const out: string[] = [];
    for (const r of wanted) {
      if (!registry[r.target]) {
        out.push(`reach ${r.target}/${r.service}: no project "${r.target}" is registered`);
        continue;
      }
      const id = await this.reachedContainer(r);
      if (!id) {
        out.push(`reach ${r.target}/${r.service}: not running — octopod up ${r.target}; it answers as ${r.alias} then`);
        continue;
      }
      const networks = await this.docker.run(['inspect', '--format', '{{json .NetworkSettings.Networks}}', id]).then((o) => Object.keys(JSON.parse(o) as object), () => [] as string[]);
      if (!networks.includes(r.network)) out.push(`reach ${r.target}/${r.service}: not on ${r.network} yet — octopod up ${declaration.base ?? declaration.project}`);
    }
    return out;
  }

  async status(name: string, instance = 1): Promise<ProjectStatus> {
    const declaration = await this.declaration(name, instance);
    const out = await this.docker.run([...this.composeArgs(declaration, false), 'ps', '--all', '--format', 'json']).catch((e: DockerError) => {
      throw new OctopodError(e.message);
    });
    // One JSON object per line (compose v2+), or an array (older versions).
    const rows = out.trim().startsWith('[')
      ? (JSON.parse(out) as Record<string, string>[])
      : out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>);
    // A supervised service stays up when its app crashes: what runs in it is asked of its supervisor.
    const running = new Set(rows.filter((r) => r.State === 'running').map((r) => r.Service));
    const made = await this.recipeServices(declaration);
    const supervisors = new Map(made.flatMap((s) => (s.supervisor && running.has(s.name) ? [[s.name, s.supervisor] as const] : [])));
    // A tool has no container to list: it is shown as what it is, not as a service down.
    const tools = made.filter((s) => s.tool && !rows.some((r) => r.Service === s.name)).map((s) => ({ service: s.name, state: 'tool' }));
    const programs = supervisors.size > 0 ? await this.programStates(declaration, supervisors) : [];
    const failing = programs.filter((p) => p.state === 'FATAL' || p.state === 'BACKOFF').map((p) => `${p.service}/${p.program} is ${p.state}: it keeps failing to start — octopod logs --service ${p.service}`);
    const warnings = [
      ...(await this.portWarnings(declaration)),
      ...(await this.foreignData(declaration)),
      ...(await this.foreignBinds(declaration)),
      ...(await this.rootWarnings(rows)),
      ...(await this.sharedLeftovers(declaration)),
      ...(await this.reachWarnings(declaration)),
      ...(await this.variantWarnings(name, instance, declaration)),
      ...(await this.secretsDiffer(declaration)).map(
        (k) => `${k}: octopod's state and .octopod/secrets.${declaration.project}.json hold two values; the state's is used — if the data was made with the other, put it in the state (octopod secrets shows it)`,
      ),
      ...failing,
    ];
    const code = await this.codeOf(declaration.project);
    warnings.push(...this.codeSignals(code, declaration.branch));
    const others = instance === 1 ? await this.instances(name) : [];
    const besides = instance === 1 ? await this.besideStates(name) : { beside: [], warnings: [] };
    warnings.push(...besides.warnings);
    const known = await this.knownServices(declaration, made);
    const shared = await this.sharedStates(declaration);
    return {
      ...(await this.project(declaration)),
      ...(instance > 1 ? { instance } : others.length > 0 ? { instances: others } : {}),
      services: rows
        .map((r) => {
          const own = programs.filter((p) => p.service === r.Service).map(({ program, state, detail }) => ({ program, state, detail }));
          return { service: r.Service, state: r.State, ...(r.Health ? { health: r.Health } : {}), ...(supervisors.has(r.Service) ? { programs: own } : {}), ...(code.has(r.Service) ? { code: code.get(r.Service) } : {}) };
        })
        .concat(tools)
        .map((s) => ({ ...s, ...known.get(s.service) })),
      ...(shared.length > 0 ? { shared } : {}),
      ...(declaration.variant ? { variant: declaration.variant } : {}),
      ...(declaration.variants ? { variants: declaration.variants.map(({ name: v, summary, url }) => ({ name: v, ...(summary ? { summary } : {}), ...(url ? { url } : {}) })) } : {}),
      ...(besides.beside.length > 0 ? { beside: besides.beside } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /**
   * The code each service of a compose project serves: the git work trees of the folders its
   * containers bind-mount, read now. Folders git ignores (data, caches, homes) are not code.
   */
  private async codeOf(project: string): Promise<Map<string, CodeState[]>> {
    const out = new Map<string, CodeState[]>();
    const containers = await this.composeContainers(project, true);
    if (containers.length === 0) return out;
    const lines = await this.docker.run(['inspect', '--format', '{{index .Config.Labels "com.docker.compose.service"}}\t{{json .Mounts}}', ...containers.map((c) => c.id)]).catch(() => '');
    for (const line of lines.split('\n').filter(Boolean)) {
      const [service = '', json = '[]'] = line.split('\t');
      let mounts: { Type?: string; Source?: string }[] = [];
      try {
        mounts = JSON.parse(json) as typeof mounts;
      } catch {
        continue;
      }
      const tops = new Set<string>();
      for (const m of mounts) {
        if (m.Type !== 'bind' || !m.Source || !m.Source.startsWith('/')) continue;
        const top = await this.code.top(m.Source);
        if (top) tops.add(top);
      }
      const states = (await Promise.all([...tops].sort().map((t) => this.code.state(t)))).filter((c): c is CodeState => c !== undefined);
      if (states.length > 0) out.set(service, states);
    }
    return out;
  }

  /** The warnings of the code the services serve, each work tree once. */
  private codeSignals(code: Map<string, CodeState[]>, expected?: string): string[] {
    const seen = new Map<string, { code: CodeState; services: string[] }>();
    for (const [service, states] of code) for (const c of states) seen.set(c.path, { code: c, services: [...(seen.get(c.path)?.services ?? []), service] });
    return [...seen.values()].flatMap(({ code: c, services }) => codeWarnings(c, expected).map((w) => `${services.sort().join(', ')}: ${w}`));
  }

  /** A variant chosen at `up` that the declaration no longer has: the project runs as declared. */
  private async variantWarnings(name: string, instance: number, declaration: Declaration): Promise<string[]> {
    const chosen = await this.chosenVariant(name, instance);
    return chosen && declaration.variant !== chosen ? [`variant ${chosen} is chosen but no longer declared, or no longer valid: it runs as declared — octopod up --variant <another>, or --variant -`] : [];
  }

  /**
   * The users of the OIDC provider a project signs in with — its own `oidc` service, or its
   * group's — through the provider's admin API, at its address at the edge, with its admin
   * token: `octopod oidc`, for an agent as for a person, whether the admin asks for the token
   * or not.
   */
  async oidcUsers(name: string, method: 'GET' | 'PUT' | 'DELETE', sub?: string, body?: unknown, instance = 1): Promise<unknown> {
    return this.oidcAdmin(name, method, `users${sub === undefined ? '' : `/${encodeURIComponent(sub)}`}`, body, instance);
  }

  /** The groups of the project's OIDC provider, as `oidcUsers` its users. */
  async oidcGroups(name: string, method: 'GET' | 'PUT' | 'DELETE', group?: string, body?: unknown, instance = 1): Promise<unknown> {
    return this.oidcAdmin(name, method, `groups${group === undefined ? '' : `/${encodeURIComponent(group)}`}`, body, instance);
  }

  /** The project's OIDC provider — its own, or its group's — where it answers, and its admin token. */
  private async oidcProvider(name: string, instance = 1): Promise<{ base: URL; token?: string; label: string }> {
    const status = await this.status(name, instance);
    const own = status.services.find((s) => s.recipe === 'oidc');
    const shared = own ? undefined : status.shared?.find((s) => s.recipe === 'oidc');
    if (!own && !shared) throw new OctopodError(`${name} has no OIDC provider (a service of recipe oidc, its own or its group's)`);
    const project = shared ? shared.stack : name;
    const service = shared ? shared.server : own!.service;
    const route = (shared ? (await this.status(project)).routes : status.routes).find((r) => r.service === service);
    if (!route) throw new OctopodError(`${project}/${service} has no route: is it up?`);
    const token = (await this.secrets(project, shared ? undefined : instance)).find((s) => s.service === service && s.name === 'admin-token')?.value;
    return { base: new URL(route.url), ...(token ? { token } : {}), label: `${project}/${service}` };
  }

  private async oidcAdmin(name: string, method: 'GET' | 'PUT' | 'DELETE' | 'POST', resource: string, body?: unknown, instance = 1): Promise<unknown> {
    const provider = await this.oidcProvider(name, instance);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const answer = await edgeRequest(new URL(`/admin/api/${resource}`, provider.base), {
      method,
      headers: { ...(provider.token ? { authorization: `Bearer ${provider.token}` } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) },
      ...(payload ? { body: payload } : {}),
    }).catch((e: Error) => {
      throw new OctopodError(`${provider.label}: ${e.message}`);
    });
    const parsed = (() => {
      try {
        return JSON.parse(answer.body) as { error_description?: string };
      } catch {
        return { error_description: answer.body.slice(0, 200) };
      }
    })();
    if (answer.status >= 400) throw new OctopodError(`${provider.label}: ${parsed.error_description ?? `HTTP ${answer.status}`}`);
    return parsed;
  }

  /**
   * A session of an app, signed in as a user of the project's OIDC provider (or a passing
   * identity, its claims given) with no password: the app's own sign-in, run from `start`
   * through the edge, the provider letting the user in at once. The cookies the app set.
   */
  async oidcSession(name: string, who: OidcIdentity, start: string, instance = 1): Promise<{ cookies: Cookie[]; jar: string; header: string; landed: string }> {
    const provider = await this.oidcProvider(name, instance);
    const { ticket } = (await this.oidcAdmin(name, 'POST', 'sign-in', who, instance)) as { ticket: string };
    const app = edgeUrl(start);
    const jar = new CookieJar();
    // The ticket goes with the redirect to the provider's authorize, and nowhere else.
    const { url, answer } = await follow(app, jar, (next) => {
      if (next.host === provider.base.host && next.pathname.endsWith('/authorize')) next.searchParams.set('login_ticket', ticket);
      return next;
    }).catch((e: Error) => {
      throw new OctopodError(`${start}: ${e.message}`);
    });
    if (answer.status >= 400) throw new OctopodError(`${start}: the app's sign-in ended on ${url} with ${answer.status}`);
    const own = jar.cookies.filter((c) => c.domain === app.hostname || (c.wide && app.hostname.endsWith(`.${c.domain}`)));
    return { cookies: own, jar: jar.netscape(), header: own.map((c) => `${c.name}=${c.value}`).join('; '), landed: url.toString() };
  }

  /** A link that signs a browser in as `who`, once and briefly: the provider sets its ticket, then sends it to `start`. */
  async oidcLink(name: string, who: OidcIdentity, start: string, instance = 1): Promise<{ url: string; expires_in: number }> {
    const provider = await this.oidcProvider(name, instance);
    edgeUrl(start);
    const { ticket, expires_in } = (await this.oidcAdmin(name, 'POST', 'sign-in', who, instance)) as { ticket: string; expires_in: number };
    const url = new URL('/sign-in', provider.base);
    url.searchParams.set('ticket', ticket);
    url.searchParams.set('next', start);
    return { url: url.toString(), expires_in };
  }

  /** Signed tokens for `who`, with no flow and no password grant: for an API's bearer. */
  async oidcToken(name: string, who: OidcIdentity, options: { issuer?: string; client?: string; scope?: string } = {}, instance = 1): Promise<Record<string, unknown>> {
    return (await this.oidcAdmin(
      name,
      'POST',
      'tokens',
      { ...who, ...(options.issuer ? { issuer: options.issuer } : {}), ...(options.client ? { client_id: options.client } : {}), ...(options.scope ? { scope: options.scope } : {}) },
      instance,
    )) as Record<string, unknown>;
  }

  /**
   * What runs in a service, as its recipe's `info` action reads it (the runtime, its packages,
   * its environment): the console's page of an app. The project's secrets never show in it,
   * nor the password of a URL.
   */
  async info(name: string, service: string, instance = 1): Promise<{ service: string; ok: boolean; text: string }> {
    const declaration = await this.declaration(name, instance);
    const made = (await this.recipeServices(declaration)).find((s) => s.name === service);
    const spec = made?.actions?.info;
    if (!spec) throw new OctopodError(`service "${service}" of "${name}" has no info action`);
    const result = await this.exec(name, service, spec.command, { timeoutMs: 60_000, maxBytes: 1024 * 1024, instance });
    const secrets = [...new Set((await this.secrets(name, instance).catch(() => [])).map((s) => s.value))].filter((v) => v.length >= 6);
    let text = result.output;
    for (const value of secrets) text = text.split(value).join('‹secret›');
    text = text.replace(/(\w+:\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1‹secret›@');
    return { service, ok: result.ok, text };
  }

  /**
   * The services whose main process runs as root, read where it cannot be wrong: the running
   * process itself (its uid in /proc), whatever the image's USER or the compose file's
   * `user:` said — and a database whose image starts as root and drops to its own user is
   * seen as that user. A warning, never a refusal: octopod shows, the project decides.
   */
  private async rootWarnings(rows: Record<string, string>[]): Promise<string[]> {
    const running = rows.filter((r) => r.State === 'running' && r.ID);
    if (running.length === 0 || process.platform !== 'linux') return [];
    const out = await this.docker.run(['inspect', '--format', '{{.Id}}|{{.State.Pid}}', ...running.map((r) => r.ID)]).catch(() => '');
    const warnings: string[] = [];
    for (const line of out.trim().split('\n').filter(Boolean)) {
      const [id, pid] = line.split('|');
      const row = running.find((r) => id.startsWith(r.ID));
      const status = Number(pid) > 0 ? await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '') : '';
      const uid = /^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1];
      if (row && uid === '0') warnings.push(`${row.Service} runs as root: what it writes in the project is root's — give it a user (user: in compose, or USER in its Dockerfile)`);
    }
    return warnings;
  }

  async restart(name: string, service?: string, instance = 1): Promise<ProjectStatus> {
    const declaration = await this.declaration(name, instance);
    await this.docker.run([...this.composeArgs(declaration, true), 'restart', ...(service ? [service] : [])]);
    return this.status(name, instance);
  }

  /**
   * Run a command in a service: argv, never a shell string octopod would build. Output is
   * bounded; a command that runs past `timeoutMs` is killed.
   *
   * A service that is not running — stopped, or restarting in a loop, as an app does
   * before its dependencies are installed — cannot take an exec: the command then runs in
   * a one-off container of the service (its image, mounts, user, network), with argv as
   * the whole command as exec would, and a label that keeps the edge from routing to it.
   */
  /** `options.variant`: in that variant beside the project, one of its own services. */
  async exec(name: string, service: string, argv: string[], options: { timeoutMs?: number; maxBytes?: number; instance?: number; variant?: string } = {}): Promise<ExecResult> {
    if (argv.length === 0) throw new OctopodError('exec needs a command');
    const instance = options.instance ?? 1;
    const declaration = options.variant ? await this.besideDeclaration(name, options.variant) : await this.declaration(name, instance);
    if (declaration.beside && !declaration.beside.services.includes(service)) {
      throw new OctopodError(`variant ${options.variant} runs ${declaration.beside.services.join(', ')} of its own: ${service} is the project's — octopod exec ${name} ${service}`);
    }
    const maxBytes = options.maxBytes ?? 64 * 1024;
    const bounded = (text: string): Pick<ExecResult, 'output' | 'truncated'> => ({ output: text.length > maxBytes ? text.slice(-maxBytes) : text, truncated: text.length > maxBytes });
    const attempt = async (mode: ExecResult['mode']): Promise<ExecResult> => {
      const command =
        mode === 'exec'
          ? ['exec', '-T', service, ...argv]
          : ['run', '--rm', '--no-deps', '-T', '--label', 'traefik.enable=false', '--entrypoint', argv[0], service, ...argv.slice(1)];
      try {
        const out = await this.docker.run([...this.composeArgs(declaration, true), ...command], { timeoutMs: options.timeoutMs ?? 60_000, withStderr: true });
        return { ok: true, mode, ...bounded(out) };
      } catch (e) {
        return { ok: false, mode, ...bounded((e as Error).message) };
      }
    };
    // A service in a crash loop is "running" between two restarts: its state, read first,
    // cannot be trusted. Exec when it looks up, and fall back when docker says it is not.
    const running = declaration.beside
      ? (await this.composeContainers(declaration.project)).some((c) => c.service === service)
      : (await this.status(name, instance)).services.some((s) => s.service === service && s.state === 'running');
    if (!running) return attempt('run');
    const first = await attempt('exec');
    return !first.ok && NOT_RUNNING.test(first.output) ? attempt('run') : first;
  }

  /** The supervised services of a project, with their supervisor's configuration. */
  private async supervised(name: string, instance: number): Promise<{ declaration: Declaration; services: Map<string, string> }> {
    const declaration = await this.declaration(name, instance);
    return { declaration, services: await this.supervisors(declaration) };
  }

  private async supervisors(declaration: Declaration): Promise<Map<string, string>> {
    return new Map((await this.recipeServices(declaration)).flatMap((s) => (s.supervisor ? [[s.name, s.supervisor] as const] : [])));
  }

  /**
   * The built services whose image exists but was built from something else — another
   * Dockerfile, other arguments — than what the recipe now says. A missing image compose
   * builds by itself; a tool is built at each up anyway.
   */
  private async staleBuilds(declaration: Declaration): Promise<string[]> {
    const stale: string[] = [];
    for (const s of await this.recipeServices(declaration)) {
      if (!s.buildTag || s.tool) continue;
      const built = await this.docker
        .run(['image', 'inspect', builtImage(declaration.beside ? declaration.base! : declaration.project, s.name, declaration.variant), '--format', `{{index .Config.Labels "${BUILD_LABEL}"}}`])
        .catch(() => undefined);
      if (built !== undefined && built.trim() !== s.buildTag) stale.push(s.name);
    }
    return stale;
  }

  /**
   * What the console shows of a recipe's service: its recipe (for its icon), and where its
   * icon leads — its route (an admin's at its `link`), or, for a database, the route of the
   * admin wired to it (phpMyAdmin for MariaDB).
   */
  private async knownServices(declaration: Declaration, made: RenderedService[]): Promise<Map<string, KnownService>> {
    const port = (await this.readJson<{ port?: number }>('edge/edge.json', {})).port ?? 80;
    const urlOf = (service: string): string | undefined => {
      const host = declaration.expose.find((e) => e.service === service)?.host;
      return host ? this.url(host, port) : undefined;
    };
    const out = new Map<string, KnownService>();
    for (const s of made) {
      const url = urlOf(s.name);
      // The project's link may be a URL of its own; a path is on the service's route.
      const link = s.link && /^https?:\/\//.test(s.link) ? s.link : url && s.link ? `${url}${s.link === '/' ? '' : s.link}` : undefined;
      out.set(s.name, {
        recipe: s.recipe,
        ...(link ? { link } : {}),
        ...(s.info ? { info: true } : {}),
        ...(s.gets ? { env: s.gets } : {}),
        ...(s.app ? { app: true } : {}),
        ...(s.app && s.uses ? { uses: s.uses } : {}),
        ...(s.reaches ? { reaches: s.reaches } : {}),
      });
    }
    // An admin lends its address to what it administers.
    for (const s of made) {
      const url = urlOf(s.name);
      if (s.app || !url) continue;
      for (const p of s.uses ?? []) {
        const target = out.get(p);
        if (target && !target.link) {
          target.link = url;
          out.get(s.name)!.admin = p;
        }
      }
    }
    return out;
  }

  /**
   * The group's servers a project uses, under its own names, in the state the group's stack
   * has them; an admin's `admin` named as the project names what it administers.
   */
  private async sharedStates(declaration: Prepared): Promise<SharedService[]> {
    const shared = Object.entries(declaration.sharedServices ?? {});
    if (shared.length === 0 || !declaration.shareGroup) return [];
    const { project } = this.sharedOf(declaration.shareGroup);
    const stack = (await this.registry())[project] ? await this.status(project).catch(() => undefined) : undefined;
    const localOf = new Map(shared.map(([local, s]) => [s.server, local]));
    return shared.map(([local, s]) => {
      const row = stack?.services.find((x) => x.service === s.server);
      const url = stack?.routes.find((r) => r.service === s.server)?.url;
      const admin = row?.admin ? localOf.get(row.admin) : undefined;
      return {
        service: local,
        server: s.server,
        stack: project,
        ...(url ? { url } : {}),
        state: row?.state ?? 'absent',
        ...(row?.health ? { health: row.health } : {}),
        recipe: s.recipe,
        ...(row?.link ? { link: row.link } : {}),
        ...(admin ? { admin } : {}),
      };
    });
  }

  /** Whether a declaration is a group's shared services, the stack octopod made for them. */
  private isSharedStack(declaration: Declaration): boolean {
    if (!declaration.group) return false;
    return declaration.project === this.sharedOf(declaration.group).project && this.isSharedRoot(declaration.root);
  }

  /**
   * A service now the group's whose former data is still in the project: said, with the way
   * over — octopod does not move a database's data on its own.
   */
  private async sharedLeftovers(declaration: Prepared): Promise<string[]> {
    const out: string[] = [];
    for (const [local, s] of Object.entries(declaration.sharedServices ?? {})) {
      const dir = join(declaration.root, DATA_DIR, `${local}-data`);
      if ((await readdir(dir).catch(() => [])).length === 0) continue;
      out.push(`${local} is group ${declaration.shareGroup}'s now (${s.server}): its former data stays in ${DATA_DIR}/${local}-data — to bring it over, run the former server from it and dump, then octopod run ${local} load`);
    }
    return out;
  }

  private async recipeServices(declaration: Declaration): Promise<RenderedService[]> {
    if (!declaration.services) return [];
    // Rendered as the project, not under its own name.
    if ((declaration as Prepared).made) return (declaration as Prepared).made!;
    return (await this.render(declaration, false)).rendered.services;
  }

  /**
   * The programs of each supervised service — the recipe's own and the project's — as its
   * supervisor reports them. A service that is not running has none to report: it is left
   * out, and `status` says why.
   */
  async programs(name: string, instance = 1): Promise<ProgramState[]> {
    const { declaration, services } = await this.supervised(name, instance);
    return this.programStates(declaration, services);
  }

  private async programStates(declaration: Declaration, services: Map<string, string>): Promise<ProgramState[]> {
    const out: ProgramState[] = [];
    for (const [service, config] of services) {
      const report = await this.docker
        .run([...this.composeArgs(declaration, true), 'exec', '-T', service, 'supervisorctl', '-c', config, 'status'], { timeoutMs: 30_000, okExitCodes: [3] })
        .catch(() => undefined);
      for (const line of report?.split('\n') ?? []) {
        const m = /^(\S+)\s+([A-Z]+)\s*(.*)$/.exec(line.trim());
        if (m) out.push({ service, program: m[1], state: m[2], detail: m[3] });
      }
    }
    return out;
  }

  /** The actions of a project's services, the recipes' and its own. */
  async actions(name: string, instance = 1): Promise<ActionInfo[]> {
    const declaration = await this.declaration(name, instance);
    return (await this.recipeServices(declaration)).flatMap((s) =>
      Object.entries(s.actions ?? {}).map(([action, spec]) => ({
        service: s.name,
        action,
        input: spec.input,
        tty: spec.tty,
        ...(spec.summary ? { summary: spec.summary } : {}),
        ...(spec.confirm ? { confirm: spec.confirm } : {}),
      })),
    );
  }

  /**
   * The docker command that runs an action, and what it is: for the CLI, which gives it the
   * terminal or a file. In the running service; a tool's, in a one-off container.
   */
  async actionCommand(
    name: string,
    service: string,
    action: string,
    options: { instance?: number; tty?: boolean } = {},
  ): Promise<{ argv: string[]; spec: ActionInfo; env: Record<string, string> }> {
    const instance = options.instance ?? 1;
    const declaration = await this.declaration(name, instance);
    const made = (await this.recipeServices(declaration)).find((s) => s.name === service);
    const spec = made?.actions?.[action];
    if (!made || !spec) {
      const known = (await this.actions(name, instance)).filter((a) => a.service === service).map((a) => a.action);
      throw new OctopodError(`service "${service}" of "${name}" has no action "${action}"${known.length ? ` (it has ${known.join(', ')})` : ''}`);
    }
    const tty = options.tty && spec.tty ? [] : ['-T'];
    let argv: string[];
    let env: Record<string, string> = {};
    if (made.shared && declaration.shareGroup && declaration.sharedServices?.[service]) {
      // The group's server, as the project's tenant: its own account, on its own database.
      // The tenant's names and password reach the action through docker's environment
      // (`-e NAME` takes the value from it), never on a command line.
      const stack = this.sharedOf(declaration.shareGroup).project;
      const server = declaration.sharedServices[service].server;
      const state = (await this.status(stack)).services.find((s) => s.service === server)?.state;
      if (state !== 'running') throw new OctopodError(`${service} is group ${declaration.shareGroup}'s ${server}, which is ${state ?? 'not created'}: \`octopod up\` starts it`);
      env = declaration.tenancies?.find((t) => t.service === service)?.env ?? {};
      argv = ['docker', ...this.composeArgs(await this.declaration(stack), true), 'exec', ...tty, ...Object.keys(env).flatMap((k) => ['-e', k]), server, ...spec.command];
    } else if (made.tool) {
      argv = ['docker', ...this.composeArgs(declaration, true), 'run', '--rm', '--no-deps', ...tty, '--label', 'traefik.enable=false', '--entrypoint', spec.command[0], service, ...spec.command.slice(1)];
    } else {
      const state = (await this.status(name, instance)).services.find((s) => s.service === service)?.state;
      if (state !== 'running') throw new OctopodError(`${service} is ${state ?? 'not created'}: its actions run in it — \`octopod up\` starts it`);
      argv = ['docker', ...this.composeArgs(declaration, true), 'exec', ...tty, service, ...spec.command];
    }
    const info: ActionInfo = { service, action, input: spec.input, tty: spec.tty, ...(spec.summary ? { summary: spec.summary } : {}), ...(spec.confirm ? { confirm: spec.confirm } : {}) };
    return { argv, spec: info, env };
  }

  /**
   * Run an action for a client, files as its input and output (a dump written to a file, a
   * file loaded): streamed, never through memory. An interactive action is refused; one
   * that destroys needs `confirm`.
   */
  async runAction(
    name: string,
    service: string,
    action: string,
    options: { instance?: number; input?: string; output?: string; confirm?: boolean } = {},
  ): Promise<{ ok: boolean; code: number; stderr: string }> {
    const { argv, spec, env } = await this.actionCommand(name, service, action, { instance: options.instance, tty: false });
    if (spec.tty) throw new OctopodError(`${service}/${action} is interactive: \`octopod run\` in a terminal`);
    if (spec.confirm && !options.confirm) throw new OctopodError(`${service}/${action} ${spec.confirm}: confirm it`);
    if (spec.input && !options.input) throw new OctopodError(`${service}/${action} reads its input: give a file`);
    if (!this.docker.pipe) throw new OctopodError('this docker runner cannot stream');
    const result = await this.docker.pipe(argv.slice(1), { ...(spec.input ? { stdin: options.input } : {}), ...(options.output ? { stdout: options.output } : {}), env });
    return { ok: result.code === 0, ...result };
  }

  /**
   * Read a supervised service's configuration again — a file dropped, changed or removed in
   * its supervisor_d folder — and apply it: new programs started, changed ones restarted,
   * removed ones stopped; the others, the recipe's own included, left running.
   */
  async reload(name: string, service: string, instance = 1): Promise<ProgramState[]> {
    const { declaration, services } = await this.supervised(name, instance);
    const config = services.get(service);
    if (!config) throw new OctopodError(`service "${service}" of "${name}" runs no supervisor`);
    const ctl = [...this.composeArgs(declaration, true), 'exec', '-T', service, 'supervisorctl', '-c', config];
    await this.docker.run([...ctl, 'reread'], { timeoutMs: 60_000, withStderr: true });
    await this.docker.run([...ctl, 'update'], { timeoutMs: 120_000, withStderr: true });
    return (await this.programs(name, instance)).filter((p) => p.service === service);
  }

  /** Start, stop or restart one program of a supervised service. */
  async program(name: string, service: string, program: string, action: 'start' | 'stop' | 'restart', instance = 1): Promise<ProgramState[]> {
    const { declaration, services } = await this.supervised(name, instance);
    const config = services.get(service);
    if (!config) throw new OctopodError(`service "${service}" of "${name}" runs no supervisor`);
    const known = (await this.programs(name, instance)).filter((p) => p.service === service);
    if (!known.some((p) => p.program === program)) {
      throw new OctopodError(`service "${service}" has no program "${program}"${known.length ? ` (it has ${known.map((p) => p.program).join(', ')})` : ', or is not running'}`);
    }
    await this.docker.run([...this.composeArgs(declaration, true), 'exec', '-T', service, 'supervisorctl', '-c', config, action, program], { timeoutMs: 60_000, withStderr: true });
    return (await this.programs(name, instance)).filter((p) => p.service === service);
  }

  /**
   * The secrets octopod generated for a project (the `secret` params of its recipes), kept
   * in its state: for a client to mask them, never to show them. Every running instance's,
   * unless one is named — for masking, one forgotten would be a leak.
   */
  async secrets(name: string, instance?: number): Promise<Secret[]> {
    if (!(await this.names()).includes(name)) throw new OctopodError(`no project "${name}"; register it first`);
    const instances = instance !== undefined ? [instance] : [1, ...(await this.instances(name))];
    const out: Secret[] = [];
    for (const n of instances) {
      const project = instanceName(name, n);
      const kept = await this.readSecrets(project);
      for (const [service, values] of Object.entries(kept)) {
        for (const [key, value] of Object.entries(values)) out.push({ project, service, name: key, value });
      }
    }
    return out;
  }

  /** The names of the registered projects. */
  async names(): Promise<string[]> {
    return Object.keys(await this.registry());
  }

  /**
   * The docker command that opens a shell (or runs a command) in a service, as its own user
   * in its working directory — or as root. For the CLI to run on a terminal: a shell is
   * interactive, which the JSON API is not. A service that is not running is refused, with
   * the way out: `oneshot`, a fresh container of it (same image, mounts, user, network) that
   * the edge does not route to.
   */
  async shellCommand(name: string, options: ShellOptions = {}): Promise<string[]> {
    const instance = options.instance ?? 1;
    const declaration = await this.declaration(name, instance);
    const status = await this.status(name, instance);
    const service = options.service ?? declaration.expose[0]?.service ?? status.services[0]?.service;
    if (!service) throw new OctopodError(`"${declaration.project}" has no service to enter: name one`);
    const program = options.command && options.command.length > 0 ? options.command : SHELL;
    const tty = options.tty === false ? ['-T'] : [];
    const user = options.root ? ['-u', '0'] : [];
    // A tool never runs: entering it is running it.
    const tool = status.services.some((s) => s.service === service && s.state === 'tool');
    if (options.oneshot || tool) {
      return ['docker', ...this.composeArgs(declaration, true), 'run', '--rm', '--no-deps', ...tty, ...user, '--label', 'traefik.enable=false', '--entrypoint', program[0], service, ...program.slice(1)];
    }
    const state = status.services.find((s) => s.service === service)?.state;
    if (state !== 'running') {
      const known = status.services.map((s) => s.service);
      if (state === undefined && !known.includes(service) && !declaration.expose.some((e) => e.service === service)) {
        throw new OctopodError(`"${declaration.project}" has no service "${service}"${known.length > 0 ? ` (it has ${known.join(', ')})` : ''}`);
      }
      throw new OctopodError(
        `${service} is ${state ?? 'not created'}: nothing to enter. ` +
          `\`octopod up\` starts it; \`--oneshot\` opens a shell in a fresh container of it instead (same image, mounts and user).`,
      );
    }
    return ['docker', ...this.composeArgs(declaration, true), 'exec', ...tty, ...user, service, ...program];
  }

  async logs(name: string, service: string | undefined, tail: number, instance = 1): Promise<string[]> {
    const declaration = await this.declaration(name, instance);
    const out = await this.docker.run([...this.composeArgs(declaration, false), 'logs', '--no-color', '--tail', String(tail), ...(service ? [service] : [])]);
    return out.split('\n').filter((l) => l !== '');
  }

  /**
   * What is wrong on this machine, and how to put it right: Docker, the edge, the console,
   * the API, the state directory's modes, projects whose folder is gone, secrets whose two
   * copies differ. Reads only.
   */
  async doctor(): Promise<{ checks: DoctorCheck[] }> {
    const checks: DoctorCheck[] = [];
    const add = (name: string, ok: boolean, detail: string, fix: string): void => {
      checks.push({ name, ok, detail, ...(ok ? {} : { fix }) });
    };
    const answer = (args: string[]) => this.docker.run(args).then((s) => s.trim(), () => undefined);
    const server = await answer(['version', '--format', '{{.Server.Version}}']);
    add('docker', !!server, server ? `Docker ${server}` : 'the daemon does not answer', 'start Docker, and check that your user may use it: docker version');
    const compose = server ? await answer(['compose', 'version', '--short']) : undefined;
    add('compose', !!compose, compose ? `Compose ${compose}` : 'docker compose does not answer', 'install Docker Compose v2 (the docker compose plugin)');
    if (server) {
      const [os = '', security = ''] = ((await answer(['info', '--format', '{{.OperatingSystem}}|{{json .SecurityOptions}}'])) ?? '').split('|');
      const rootless = security.includes('rootless');
      add('platform', true, `${process.platform}, ${os || 'Docker'}${rootless ? ', rootless: port 80 needs net.ipv4.ip_unprivileged_port_start, 8480 is used otherwise' : ''}`, '');
    }
    const edge = await this.edgeStatus();
    add('edge', edge.running, edge.running ? `on 127.0.0.1:${edge.port}` : 'not running', 'octopod edge up');
    if (!this.tcp) {
      const relay = await answer(['inspect', '--format', '{{.State.Running}}', consoleContainer(this.instance)]);
      add('console', relay === 'true', relay === 'true' ? `the relay runs (${edge.console ?? 'http://octopod.localhost'})` : 'the relay is not running', 'octopod edge up');
    }
    const target = this.tcp ? { host: '127.0.0.1', port: (await this.readJson<Partial<ApiTcp>>('api.json', {})).port ?? 0 } : { path: this.socket };
    const serving = await reachable(target);
    add('api', serving, serving ? `served (${this.tcp ? `127.0.0.1:${target.port}` : this.socket})` : 'not served: the console has no data', process.platform === 'linux' ? 'systemctl --user start octopod, or octopod serve' : 'octopod serve');
    if (process.platform !== 'win32') {
      const open: string[] = [];
      for (const file of [this.path('console-access.json'), this.path('api.json'), ...(await this.names()).map((n) => this.path('projects', n, 'secrets.json'))]) {
        const mode = await stat(file).then((s) => s.mode & 0o077, () => 0);
        if (mode) open.push(file);
      }
      add('state', open.length === 0, open.length === 0 ? `${this.stateDir}: secrets readable by you alone` : `readable by others: ${open.join(', ')}`, `chmod 600 ${open.join(' ')}`);
    }
    const registry = await this.registry();
    const gone: string[] = [];
    for (const [name, root] of Object.entries(registry)) {
      if (!(await stat(join(root, DECLARATION_FILE)).then(() => true, () => false))) gone.push(name);
    }
    add('projects', gone.length === 0, gone.length === 0 ? `${Object.keys(registry).length} registered, each folder in place` : `no ${DECLARATION_FILE} any more for ${gone.join(', ')}`, gone.map((n) => `octopod unregister ${n}`).join('; '));
    const moved: string[] = [];
    for (const [name, root] of Object.entries(registry)) {
      const declared = gone.includes(name) ? undefined : await loadDeclaration(root).catch(() => undefined);
      if (declared && declared.project !== name) moved.push(renamed(name, declared.project));
    }
    add('renamed', moved.length === 0, moved.length === 0 ? 'each project registered under the name its octopod.yaml says' : moved.join('; '), 'octopod unregister <the old name>: only its entry goes, the project it became is left running');
    const differ: string[] = [];
    for (const [name, root] of Object.entries(registry)) {
      if (gone.includes(name)) continue;
      const declared = await loadDeclaration(root).catch(() => undefined);
      if (declared && (await this.secretsDiffer(declared)).length > 0) differ.push(name);
    }
    add(
      'secrets',
      differ.length === 0,
      differ.length === 0 ? "each project's copy of its secrets agrees with octopod's" : `octopod's state and the project's .octopod/secrets.<project>.json differ for ${differ.join(', ')}`,
      `octopod status ${differ[0] ?? ''} says which; the state's are used: a database made with the other values refuses them`,
    );
    // A container joined by hand to another project's network (`docker network connect`):
    // where a name (`db`) answers on two of its networks, it may reach the wrong one.
    if (server) {
      const clashes = await this.nameClashes();
      add('names', clashes.length === 0, clashes.length === 0 ? 'no container sees a name answer for two services' : clashes.join('; '), "take the hand-made link away (docker network disconnect), and reach the other project's service with reach: in octopod.yaml");
    }
    // What may be lost, grown large: caches, temporary files, the leftovers of rebuilds.
    if (server) {
      const heavy = (await this.disk().catch(() => ({ projects: [] as DiskUse[] }))).projects.filter((p) => p.cache + p.temp + p.leftovers > PRUNE_HINT);
      add('disk', heavy.length === 0, heavy.length === 0 ? `no project keeps more than ${humanSize(PRUNE_HINT)} it could lose` : `${heavy.map((p) => `${p.name} (${humanSize(p.cache + p.temp + p.leftovers)})`).join(', ')}: caches, temporary files and leftover images`, heavy.map((p) => `octopod prune ${p.name}`).join('; '));
    }
    return { checks };
  }

  /**
   * The running containers that see one name answer for two containers (themselves among
   * them), on two of their networks. Left out: octopod's edge (it routes by host, never by those names), a
   * group's shared servers and a reached service (they answer, they do not ask), on the
   * networks that make them so.
   */
  private async nameClashes(): Promise<string[]> {
    const ids = (await this.docker.run(['ps', '-q']).catch(() => '')).trim().split('\n').filter(Boolean);
    if (ids.length === 0) return [];
    type Seen = { Id: string; Name: string; Config: { Labels?: Record<string, string> | null }; NetworkSettings: { Networks?: Record<string, { Aliases?: string[] | null; DNSNames?: string[] | null }> | null } };
    const seen = JSON.parse(await this.docker.run(['inspect', ...ids]).catch(() => '[]')) as Seen[];
    const registry = await this.registry();
    const sharedStacks = new Set(Object.entries(registry).filter(([, root]) => this.isSharedRoot(root)).map(([name]) => name));
    const reach = await this.readJson<Reach[]>('reach.json', []);
    // A variant beside its project: its own containers answer on its own network only — on
    // a group's network, its `app` beside the project's is no one's business, as no shared
    // server calls an app — and they are not asked what they see.
    // On each network, which containers each name answers for.
    const answers = new Map<string, Map<string, Set<string>>>();
    for (const c of seen) {
      const copyOf = c.Config.Labels?.[BESIDE_LABEL];
      const own = copyOf ? `${c.Config.Labels?.['com.docker.compose.project']}_default` : undefined;
      for (const [network, n] of Object.entries(c.NetworkSettings.Networks ?? {})) {
        if (own && network !== own) continue;
        const names = answers.get(network) ?? new Map<string, Set<string>>();
        answers.set(network, names);
        for (const name of [...(n.DNSNames ?? n.Aliases ?? []), c.Name.replace(/^\//, '')]) (names.get(name) ?? names.set(name, new Set()).get(name)!).add(c.Id);
      }
    }
    const out: string[] = [];
    for (const c of seen) {
      const labels = c.Config.Labels ?? {};
      const project = labels['com.docker.compose.project'] ?? '';
      if (labels['octopod.edge'] || labels[BESIDE_LABEL] || sharedStacks.has(project)) continue;
      const networks = Object.keys(c.NetworkSettings.Networks ?? {}).filter((n) => !reach.some((r) => r.network === n && r.target === project));
      if (networks.length < 2) continue;
      // Itself counts: its own service's name answering for another container elsewhere is the same trap.
      const where = new Map<string, { network: string; owners: Set<string> }[]>();
      for (const network of networks) {
        for (const [name, owners] of answers.get(network) ?? []) where.set(name, [...(where.get(name) ?? []), { network, owners }]);
      }
      for (const [name, on] of where) {
        const distinct = new Set(on.flatMap((o) => [...o.owners]));
        if (on.length > 1 && distinct.size > 1) out.push(`${c.Name.replace(/^\//, '')} sees "${name}" on ${on.map((o) => o.network).join(' and ')}`);
      }
    }
    return out;
  }

  // ─── Disk ───────────────────────────────────────────────────────────────────

  /** The instances a project has: 1, and those `up --instance N` made. */
  private async everyInstance(name: string): Promise<number[]> {
    return [1, ...(await this.instances(name)).filter((n) => n !== 1)];
  }

  /** The bytes of the images labelled for a project, and of the nameless ones among them. */
  private async imageBytes(project: string, dangling: boolean): Promise<number> {
    const seen = new Map<string, number>();
    for (const label of [`${PROJECT_LABEL}=${project}`, `com.docker.compose.project=${project}`]) {
      const out = await this.docker.run(['image', 'ls', '--filter', `label=${label}`, ...(dangling ? ['--filter', 'dangling=true'] : []), '--format', '{{.ID}} {{.Size}}']).catch(() => '');
      for (const [id, size] of out.split('\n').map((l) => l.trim().split(' ')).filter(([id]) => id)) seen.set(id!, dockerBytes(size ?? ''));
    }
    return [...seen.values()].reduce((a, b) => a + b, 0);
  }

  /**
   * What each project takes (or one, every instance together), and with every project the
   * machine's build cache (slow to read: Docker sizes everything for it). With an instance,
   * that instance's alone: instance N keeps its folders in `<folder>/<N>/`, the first in
   * the rest.
   */
  async disk(name?: string, instance?: number): Promise<{ projects: DiskUse[]; buildCache?: number; services?: ServiceDisk[] }> {
    const registry = await this.registry();
    const names = name ? [name] : Object.keys(registry);
    const projects: DiskUse[] = [];
    const machine = await this.shareDefault();
    const of = async (path: string): Promise<number> => {
      if (instance === undefined) return sizeOf(path);
      if (instance > 1) return sizeOf(join(path, String(instance)));
      let total = 0;
      for (const entry of await readdir(path).catch(() => [])) if (!/^\d+$/.test(entry)) total += await sizeOf(join(path, entry));
      return total;
    };
    for (const project of names) {
      const root = registry[project];
      if (!root) throw new OctopodError(`no project "${project}"`);
      const dir = join(root, '.octopod');
      const named = instance ? [instanceName(project, instance)] : [project, ...(await this.instances(project)).filter((n) => n > 1).map((n) => instanceName(project, n))];
      let images = 0;
      let leftovers = 0;
      for (const n of named) {
        images += await this.imageBytes(n, false);
        leftovers += await this.imageBytes(n, true);
      }
      const declared = await loadDeclaration(root).catch(() => undefined);
      const shareGroup = declared ? settleSharing(declared, machine).shareGroup : undefined;
      const group = shareGroup ? await this.groupPlace(shareGroup).catch(() => undefined) : undefined;
      projects.push({
        name: instance && instance > 1 ? instanceName(project, instance) : project,
        root,
        ...(group ? { group } : {}),
        data: await of(join(root, DATA_DIR)),
        home: await of(join(dir, 'home')),
        cache: await of(join(dir, 'cache')),
        temp: await of(join(dir, 'temp')),
        images,
        leftovers,
      });
    }
    if (!name) return { projects, buildCache: await this.buildCacheBytes() };
    return instance ? { projects, services: await this.servicesDisk(name, instance) } : { projects };
  }

  /** Each service of an instance, from what compose mounts in it: see {@link ServiceDisk}. */
  private async servicesDisk(name: string, instance: number): Promise<ServiceDisk[]> {
    const declaration = await this.declaration(name, instance);
    const config = await this.docker
      .run(this.configArgs(declaration))
      .then((out) => JSON.parse(out) as { services?: Record<string, ComposeService>; volumes?: Record<string, ComposeVolume> })
      .catch(() => undefined);
    if (!config?.services) return [];
    const data = dataVolumes(declaration.root, config.volumes ?? {}, instance);
    const dot = join(declaration.root, '.octopod');
    const inside = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);
    // A folder two services mount (the project, for an app and its worker) is read once.
    const sizes = new Map<string, Promise<number>>();
    const size = (path: string): Promise<number> => {
      // The project's code without what octopod keeps in it (`.octopod/`, counted apart).
      if (!sizes.has(path)) sizes.set(path, sizeOf(path, inside(path, dot) ? [] : ['.octopod']));
      return sizes.get(path)!;
    };
    const out: ServiceDisk[] = [];
    for (const [service, spec] of Object.entries(config.services)) {
      const row: ServiceDisk = { service, image: 0, data: 0, temp: 0, code: 0 };
      const image = spec.image ?? `${declaration.project}-${service}`;
      row.image = Number((await this.docker.run(['image', 'inspect', image, '--format', '{{.Size}}']).catch(() => '0')).trim()) || 0;
      for (const v of spec.volumes ?? []) {
        if (typeof v !== 'object' || !v.source) continue;
        if (v.type === 'volume') {
          if (data[v.source]) row.data += await size(data[v.source]!);
          continue;
        }
        if (v.type !== 'bind') continue;
        if (inside(v.source, join(dot, 'data')) || inside(v.source, join(dot, 'home'))) row.data += await size(v.source);
        else if (inside(v.source, join(dot, 'cache')) || inside(v.source, join(dot, 'temp'))) row.temp += await size(v.source);
        else if (!inside(v.source, dot) && [declaration.root, declaration.workspace].some((d) => d && inside(v.source!, d))) row.code += await size(v.source);
      }
      out.push(row);
    }
    return out;
  }


  private async buildCacheBytes(): Promise<number> {
    const df = await this.docker.run(['system', 'df', '--format', '{{json .}}']).catch(() => '');
    const cache = df.split('\n').map((l) => (l.trim() ? (JSON.parse(l) as { Type?: string; Size?: string }) : {})).find((r) => r.Type === 'Build Cache');
    return dockerBytes(cache?.Size ?? '');
  }

  /**
   * Empty what may be lost: the caches and temporary folders the recipes and the project
   * declare (one service's, or all), and the images the project's rebuilds left nameless.
   * The data is never touched. A service whose temporary folders were emptied is restarted,
   * so it does not keep a file it thinks is there.
   */
  async prune(name: string, options: { service?: string; instance?: number } = {}): Promise<Pruned> {
    const out: Pruned = { freed: 0, emptied: [], images: 0 };
    for (const n of options.instance ? [options.instance] : await this.everyInstance(name)) {
      const declaration = await this.declaration(name, n);
      const services = (await this.recipeServices(declaration)).filter((s) => !options.service || s.name === options.service);
      if (options.service && services.length === 0) throw new OctopodError(`"${name}" has no service "${options.service}" made of a recipe`);
      const restart: string[] = [];
      for (const s of services) {
        for (const dir of [...(s.caches ?? []), ...(s.temp ?? [])]) {
          const path = join(declaration.root, dir);
          out.freed += await empty(path);
          out.emptied.push(path);
        }
        if (s.temp) restart.push(s.name);
      }
      if (restart.length > 0) await this.docker.run([...this.composeArgs(declaration, true), 'restart', ...restart]).catch(() => undefined);
    }
    const project = options.instance ? instanceName(name, options.instance) : name;
    const before = await this.imageBytes(project, true);
    for (const label of [`${PROJECT_LABEL}=${project}`, `com.docker.compose.project=${project}`]) {
      await this.docker.run(['image', 'prune', '-f', '--filter', `label=${label}`]).catch(() => undefined);
    }
    out.images = before - (await this.imageBytes(project, true));
    out.freed += out.images;
    return out;
  }

  /** The machine's build cache, which every project's builds share: emptied, the next builds are slower. */
  async pruneBuildCache(): Promise<number> {
    const before = await this.buildCacheBytes();
    await this.docker.run(['builder', 'prune', '-f'], { timeoutMs: 600_000 });
    return before - (await this.buildCacheBytes());
  }

  /**
   * Remove a project's data for good (or one service's): what it keeps in `.octopod/`, its
   * images and volumes, and its secrets unless `keepSecrets` — the next `up` starts empty,
   * with new passwords. On the group's server, its tenant's database is reset; the server
   * stays. Without `confirm`, only what it would remove, and the sizes.
   */
  async destroy(name: string, options: { service?: string; keepSecrets?: boolean; confirm?: boolean } = {}): Promise<Destroyed> {
    const removed: Destroyed['removed'] = [];
    const paths: string[] = [];
    const resets: { service: string; server: string }[] = [];
    const root = (await this.registry())[name];
    if (!root) throw new OctopodError(`no project "${name}"`);
    const one = options.service;
    const add = async (what: string, path: string): Promise<void> => {
      if (!(await lstat(path).then(() => true, () => false))) return;
      paths.push(path);
      removed.push({ what, path, bytes: await sizeOf(path) });
    };
    if (!one) {
      for (const [what, dir] of [['data', DATA_DIR], ['homes', '.octopod/home'], ['caches', '.octopod/cache'], ['temporary files', '.octopod/temp']]) await add(what!, join(root, dir!));
    }
    for (const n of await this.everyInstance(name)) {
      const declaration = await this.declaration(name, n);
      const services = (await this.recipeServices(declaration)).filter((s) => !one || s.name === one);
      if (one && services.length === 0) throw new OctopodError(`"${name}" has no service "${one}" made of a recipe`);
      for (const s of services) {
        if (s.sharedAs?.tenant && s.actions?.reset) resets.push({ service: s.name, server: s.sharedAs.server });
        if (!one) continue;
        const data = n === 1 ? join(root, DATA_DIR) : join(root, DATA_DIR, String(n));
        for (const volume of s.volumes) await add(`${s.name}'s data`, join(data, volume));
        if (s.home && !isAbsolute(s.home)) await add(`${s.name}'s home`, join(root, s.home));
        for (const dir of [...(s.caches ?? []), ...(s.temp ?? [])]) await add(`${s.name}'s ${dir.includes('/cache/') ? 'cache' : 'temporary files'}`, join(root, dir));
      }
    }
    for (const r of resets) removed.push({ what: `${r.service}: its database on the group's server ${r.server}, reset (the server stays)` });
    const images = await this.imageBytes(name, false);
    if (images > 0) removed.push({ what: 'its images (built again at the next up)', bytes: images });
    if (!options.keepSecrets) removed.push({ what: one ? `${one}'s secrets (new ones at the next up)` : 'its secrets (new ones at the next up)' });
    const freed = removed.reduce((a, r) => a + (r.bytes ?? 0), 0);
    if (!options.confirm) return { done: false, removed, freed };

    // The tenant's database first: the group's server runs whatever the project does.
    for (const r of resets) await this.runAction(name, r.service, 'reset', { confirm: true, output: '/dev/null' }).catch(() => undefined);
    for (const n of await this.everyInstance(name)) await this.down(name, { instance: n, volumes: true, images: true }).catch(() => undefined);
    for (const path of paths) await rm(path, { recursive: true, force: true });
    if (!options.keepSecrets) {
      const files = [this.path('projects', name, 'secrets.json'), projectSecrets(root, name)];
      for (const file of files) {
        if (!one) {
          await rm(file, { force: true });
          continue;
        }
        const kept = await secretsFile(file).catch(() => undefined);
        if (!kept || !kept[one]) continue;
        delete kept[one];
        await writeIfChanged(file, JSON.stringify(kept, null, 2) + '\n', 0o600);
      }
    }
    return { done: true, removed, freed };
  }

  /** Every registered project down, each of its instances too, the data left in place: for `uninstall`. */
  async stopAll(): Promise<string[]> {
    const stopped: string[] = [];
    for (const name of await this.names()) {
      for (const n of [...(await this.instances(name)), 1]) {
        await this.down(name, { instance: n }).catch(() => undefined);
        stopped.push(instanceName(name, n));
      }
    }
    return stopped;
  }

  async unregister(name: string): Promise<void> {
    for (const n of [...(await this.instances(name)), 1]) {
      await this.down(name, { instance: n, images: true }).catch(() => undefined);
      await this.forgetDataVolumes(name, n);
    }
    const registry = await this.registry();
    const root = registry[name];
    delete registry[name];
    await this.writeJson('projects.json', registry);
    // The data in .octopod/data stays, and with it the secrets it was made with: a database
    // kept there opens with them only — registered again, the project finds them.
    await rm(this.path('edge', 'dynamic', `from-${name}.yml`), { force: true });
    const dir = this.path('projects', name);
    const data = root ? await stat(join(root, DATA_DIR)).catch(() => undefined) : undefined;
    if (!data) return rm(dir, { recursive: true, force: true });
    for (const entry of await readdir(dir).catch(() => [])) {
      if (entry !== 'secrets.json') await rm(join(dir, entry), { recursive: true, force: true });
    }
  }
}
