/**
 * `octopod.yaml`: what a project exposes. The project keeps its own compose files; this
 * only says which services the edge routes to, on which port, under which host.
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { ActionSchema, type ActionSpec } from './recipes/recipe.js';
import { said } from './meta.js';
import { fullHost, instanceName, LABEL_RE, projectDomain, reservedName, slugify } from './names.js';

export const DECLARATION_FILE = 'octopod.yaml';
const DEFAULT_COMPOSE = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

/**
 * A program a supervised service runs beside its own (a worker, a task started by hand):
 * one line, split by supervisord, no shell. No line break, which would end the entry.
 */
const Program = z
  .object({
    command: z.string().min(1).max(1_000).regex(/^[^\r\n]*$/, 'one line'),
    /** Started with the container; false: started by hand (`octopod program start`). */
    autostart: z.boolean().default(true),
  })
  .strict();

export interface ProgramSpec {
  command: string;
  autostart: boolean;
}

/** A service's folders that may be lost, beside its recipe's: `{ media: /app/media }` (see the recipe's `caches`, `temp`). */
const Folders = z.record(z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, 'a name: a-z, 0-9 and -'), z.string().regex(/^\/[A-Za-z0-9._/-]*$/, 'an absolute path in the container'));

/**
 * Free labels (`org.admi.role: boutique`): put on the project's containers as Docker labels,
 * shown by the console and status. octopod's, Traefik's and Docker's own keys are theirs.
 */
const Labels = z.record(z.string(), z.string().max(200)).superRefine((labels, ctx) => {
  const keys = Object.keys(labels);
  if (keys.length > 32) ctx.addIssue({ code: 'custom', message: 'at most 32 labels' });
  for (const key of keys) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(key)) ctx.addIssue({ code: 'custom', path: [key], message: 'a label key: a-z, 0-9, . _ and -' });
    else if (/^(octopod|traefik|com\.docker)\./.test(key)) ctx.addIssue({ code: 'custom', path: [key], message: 'octopod., traefik. and com.docker. keys are taken' });
  }
});

/** The branch the mounted code is expected on: another one is a warning. */
const Branch = z.string().regex(/^[A-Za-z0-9._][A-Za-z0-9._\/-]{0,199}$/, 'a branch name');

/** A variant's name: `php71`. */
const VARIANT_RE = /^[a-z][a-z0-9-]{0,30}$/;

/**
 * A variant: a set of changes over the declaration, chosen at `up` (`--variant php71`),
 * never by editing the versioned file. Its services are merged over the declaration's, key
 * by key; a service it names that the declaration has not is added.
 */
const Variant = z
  .object({
    summary: z.string().max(200).optional(),
    /**
     * Its address, a label under the project's domain (`php71` → `php71.<project>…`): it then
     * runs beside the declaration instead of in its place. See `besideServices`.
     */
    url: z.string().regex(LABEL_RE, 'a DNS label: a-z, 0-9 and -').optional(),
    workspace: z.string().min(1).max(400).optional(),
    /** Labels added to the project's, or changing them, on its containers. */
    labels: Labels.optional(),
    branch: Branch.optional(),
    /** Compose files added after the project's own. */
    compose: z.array(z.string().min(1).max(200)).max(16).optional(),
    services: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    /** Actions run once after an `up` that switched to or from it: `app/cache-clear`. */
    'on-switch': z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-z][a-z0-9_-]*$/, 'service/action')).max(16).optional(),
  })
  .strict();

export const DeclarationSchema = z
  .object({
    project: z.string().regex(LABEL_RE, 'must be a DNS label: a-z, 0-9 and -, at most 63').optional(),
    compose: z.array(z.string().min(1).max(200)).min(1).optional(),
    /** Variables for the compose files' interpolation, relative to the project; compose's own `.env` otherwise. */
    env_file: z.string().min(1).max(200).optional(),
    expose: z
      .array(
        z
          .object({
            service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
            port: z.number().int().min(1).max(65535).optional(),
            host: z.string().max(200).optional(),
          })
          .strict(),
      )
      .default([]),
    /** Services made of recipes: `app: { recipe: node-app }`, `db: { recipe: postgres, persist: true }`. */
    services: z
      .record(z.string(), z.object({ recipe: z.string().min(1).max(64), programs: z.record(z.string(), Program).optional(), supervisor_d: z.string().min(1).max(400).optional(), actions: z.record(z.string(), ActionSchema).optional(), home: z.union([z.literal(true), z.string().min(1).max(400)]).optional(), route: z.literal(false).optional(), shared: z.boolean().optional(), workdir: z.string().regex(/^\/[A-Za-z0-9._-][A-Za-z0-9._/-]*$/, 'an absolute path in the container').optional(), link: z.string().regex(/^(\/[A-Za-z0-9._~\/?=&%#-]*|https?:\/\/[^\s"'<>]+)$/, 'a path on its route, or an http(s) URL').max(400).optional(), caches: Folders.optional(), temp: Folders.optional(), reach: z.record(z.string().regex(LABEL_RE, 'a project: a DNS label'), z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, 'a service of that project')).min(1).max(16)).optional() }).catchall(z.union([z.string().max(200), z.number(), z.boolean(), z.array(z.string().max(64)).max(128)])))
      .optional(),
    /** More recipe folders, relative to the project; after octopod's own and OCTOPOD_RECIPES, before `.octopod/recipes/`. */
    recipes: z.array(z.string().min(1).max(400)).optional(),
    /** The folder a recipe's workspace mounts; the project's folder by default. */
    workspace: z.string().min(1).max(400).optional(),
    /**
     * The recipes whose services the project's group runs for it (`[mariadb, oidc]`), or
     * `true`: the databases. The machine's own (`octopod share`) when absent.
     */
    shared: z.union([z.literal(true), z.array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, 'a recipe id')).max(32)]).optional(),
    /** To find it among the others: one group (`m2m`), and free tags (`php`, `legacy`). */
    // At most 57: its domain is the label group-<group>.
    group: z.string().regex(LABEL_RE, 'must be a DNS label: a-z, 0-9 and -').max(57).optional(),
    /** The group's shared services keep their data in this project's `.octopod/group/`: it travels with the project. */
    group_data: z.literal(true).optional(),
    tags: z.array(z.string().regex(LABEL_RE, 'must be a DNS label: a-z, 0-9 and -, at most 63')).max(16).optional(),
    labels: Labels.optional(),
    branch: Branch.optional(),
    variants: z.record(z.string().regex(VARIANT_RE, 'a variant: a-z, 0-9 and -, at most 31'), Variant).optional(),
  })
  .strict();

export interface VariantInfo {
  name: string;
  summary?: string;
  /** Its address under the project's domain: it runs beside the declaration, not in its place. */
  url?: string;
  /** The services it changes (its `services:`). */
  services?: string[];
  /** Its actions after an `up` that switched to it or from it: `service/action`. */
  onSwitch?: string[];
}

export interface Exposure {
  service: string;
  /** Declared: it wins. Absent: octopod finds it in the compose file or the image. */
  port?: number;
  /** The full host name, e.g. api.demo.octopod.localhost. */
  host: string;
}

export interface Declaration {
  project: string;
  /** Instance N of the project, 1 for the project itself; `project` is then `<base>-N`. */
  instance?: number;
  /** The project's own name, whatever the instance. */
  base?: string;
  root: string;
  /** Compose files, absolute. */
  compose: string[];
  /** The declared env file, absolute: passed as --env-file. */
  envFile?: string;
  /** Services made of recipes, with their parameters. */
  services?: Record<string, { recipe: string; params: Record<string, string | number | boolean | string[]>; programs?: Record<string, ProgramSpec>; supervisorD?: string; actions?: Record<string, ActionSpec>; home?: true | string; workdir?: string; route?: false; shared?: boolean; link?: string; caches?: Record<string, string>; temp?: Record<string, string>; reach?: Record<string, string[]> }>;
  /** Extra recipe folders, absolute, in the order declared. */
  recipeDirs?: string[];
  /** The folder a recipe's workspace mounts, absolute. */
  workspace?: string;
  /** Its group and its tags, to find it among the others. */
  group?: string;
  /** The recipes its group runs for it (`shared:`), or the databases. */
  shared?: true | string[];
  /** The group that runs its shared services: its own, or the machine's pool (settled, not declared). */
  shareGroup?: string;
  tags?: string[];
  /** Services made of tool recipes: built by `up`, never started by it. */
  tools?: string[];
  /** Compose profiles the recipes put services in: activated, or those services would not start. */
  profiles?: string[];
  expose: Exposure[];
  /** Its free labels, a variant's over the project's: Docker labels on its containers. */
  labels?: Record<string, string>;
  /** The branch its mounted code is expected on. */
  branch?: string;
  /** Its group's shared services keep their data in its `.octopod/group/`. */
  groupData?: true;
  /** The variant it was loaded with (`up --variant`), and the variants it declares. */
  variant?: string;
  variants?: VariantInfo[];
  /**
   * A variant run beside the project (its `url:`): `project` is then `<base>-<variant>`, and
   * these are the services it runs of its own; the others it uses are the project's.
   */
  beside?: { variant: string; services: string[] };
}

export class DeclarationError extends Error {}

/**
 * The declaration with a variant's changes over it: its workspace, its services merged key
 * by key. Validated again whole: a variant may say only what the declaration could.
 */
function overlay(data: z.infer<typeof DeclarationSchema>, name: string, file: string): z.infer<typeof DeclarationSchema> {
  const variant = data.variants?.[name];
  if (!variant) throw new DeclarationError(`${file}: no variant "${name}"; declared: ${Object.keys(data.variants ?? {}).join(', ') || 'none'}`);
  const services: Record<string, unknown> = { ...data.services };
  for (const [service, changes] of Object.entries(variant.services ?? {})) services[service] = { ...(data.services?.[service] ?? {}), ...changes };
  const merged = DeclarationSchema.safeParse({
    ...data,
    ...(variant.workspace ? { workspace: variant.workspace } : {}),
    ...(variant.labels ? { labels: { ...data.labels, ...variant.labels } } : {}),
    ...(variant.branch ? { branch: variant.branch } : {}),
    ...(Object.keys(services).length > 0 ? { services } : {}),
  });
  if (!merged.success) throw new DeclarationError(`${file}: variant ${name}: ${merged.error.issues.map(said).join('; ')}`);
  return merged.data;
}

/**
 * A variant with a `url` runs beside the declaration: what it changes must be said service by
 * service (octopod cannot tell which services a compose file changes), it never switches,
 * and no two such variants share an address.
 */
function besideRules(data: z.infer<typeof DeclarationSchema>, file: string): void {
  const urls = new Map<string, string>();
  for (const [name, v] of Object.entries(data.variants ?? {})) {
    if (!v.url) continue;
    if (v.compose) throw new DeclarationError(`${file}: variant ${name}: url and compose do not go together; a variant that runs beside the project says what it changes in services:`);
    if (v['on-switch']) throw new DeclarationError(`${file}: variant ${name}: on-switch is for a variant that switches; one with a url runs beside the project`);
    if (!v.services || Object.keys(v.services).length === 0) throw new DeclarationError(`${file}: variant ${name}: a url needs services: the ones it runs of its own`);
    const other = urls.get(v.url);
    if (other) throw new DeclarationError(`${file}: variants ${other} and ${name} both have the url ${v.url}`);
    urls.set(v.url, name);
  }
}

export async function loadDeclaration(root: string, variant?: string): Promise<Declaration> {
  const file = join(root, DECLARATION_FILE);
  let raw: unknown;
  try {
    raw = parse(await readFile(file, 'utf8'));
  } catch (e) {
    throw new DeclarationError(`${file}: ${(e as Error).message}`);
  }
  let parsed = DeclarationSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DeclarationError(`${file}: ${parsed.error.issues.map(said).join('; ')}`);
  }
  const declared = parsed.data;
  besideRules(declared, file);
  if (variant) parsed = { ...parsed, data: overlay(declared, variant, file) };
  const project = parsed.data.project ?? slugify(basename(root));
  if (parsed.data.group_data && !parsed.data.group) throw new DeclarationError(`${file}: group_data: needs a group: the group whose data the project keeps`);
  const reserved = reservedName(project, parsed.data.group);
  if (reserved) throw new DeclarationError(`${file}: ${reserved}`);

  let compose: string[];
  if (parsed.data.compose) {
    compose = parsed.data.compose.map((f) => join(root, f));
  } else {
    const found = [];
    for (const name of DEFAULT_COMPOSE) {
      if (await stat(join(root, name)).then(() => true, () => false)) found.push(join(root, name));
    }
    if (found.length === 0 && !parsed.data.services) throw new DeclarationError(`${file}: no compose file in ${root} (${DEFAULT_COMPOSE.join(', ')}), and no services`);
    // As compose itself does without -f: the main file, then its override when there is
    // one. octopod passes -f, which turns that lookup off — so it does it here.
    compose = [];
    if (found.length > 0) {
      const prefix = basename(found[0]).replace(/\.ya?ml$/, '');
      const override = [`${prefix}.override.yaml`, `${prefix}.override.yml`].map((n) => join(root, n));
      const present = [];
      for (const o of override) if (await stat(o).then(() => true, () => false)) present.push(o);
      compose = [found[0], ...present.slice(0, 1)];
    }
  }
  // A variant's compose files come after the project's own: they change what those say.
  if (variant) compose.push(...(declared.variants?.[variant]?.compose ?? []).map((f) => join(root, f)));

  const expose: Exposure[] = [];
  const seen = new Set<string>();
  for (const e of parsed.data.expose) {
    let host: string;
    try {
      host = fullHost(project, e.host, parsed.data.group);
    } catch (err) {
      throw new DeclarationError(`${file}: ${(err as Error).message}`);
    }
    if (seen.has(host)) throw new DeclarationError(`${file}: host ${host} is exposed twice`);
    seen.add(host);
    expose.push({ service: e.service, host, ...(e.port !== undefined ? { port: e.port } : {}) });
  }
  let envFile: string | undefined;
  if (parsed.data.env_file !== undefined) {
    envFile = resolve(root, parsed.data.env_file);
    if (relative(root, envFile).startsWith('..') || isAbsolute(parsed.data.env_file)) {
      throw new DeclarationError(`${file}: env_file must be a path inside the project`);
    }
  }
  if (expose.length === 0 && !parsed.data.services) throw new DeclarationError(`${file}: nothing to serve — declare expose, or services made of recipes`);
  let services: Declaration['services'];
  if (parsed.data.services) {
    services = {};
    // A folder of the project a service mounts. It must exist: docker would create a missing
    // one, as root, in the project.
    const folder = async (service: string, key: string, path: string): Promise<string> => {
      const abs = resolve(root, path);
      if (isAbsolute(path) || relative(root, abs).startsWith('..')) throw new DeclarationError(`${file}: services.${service}.${key} must be a folder inside the project`);
      if (!(await stat(abs).then((st) => st.isDirectory(), () => false))) throw new DeclarationError(`${file}: services.${service}.${key}: ${path} is not a folder of the project`);
      return abs;
    };
    for (const [name, { recipe, programs, supervisor_d, actions, home, workdir, route, shared, link, caches, temp, reach, ...params }] of Object.entries(parsed.data.services)) {
      const supervisorD = supervisor_d !== undefined ? await folder(name, 'supervisor_d', supervisor_d) : undefined;
      const homeDir = typeof home === 'string' ? await folder(name, 'home', home) : home;
      services[name] = {
        recipe,
        params,
        ...(programs ? { programs } : {}),
        ...(supervisorD ? { supervisorD } : {}),
        ...(actions ? { actions } : {}),
        ...(homeDir ? { home: homeDir } : {}),
        ...(workdir ? { workdir } : {}),
        ...(route === false ? { route: false as const } : {}),
        ...(shared !== undefined ? { shared } : {}),
        ...(link ? { link } : {}),
        ...(caches ? { caches } : {}),
        ...(temp ? { temp } : {}),
        ...(reach ? { reach: Object.fromEntries(Object.entries(reach).map(([p, list]) => [p, [...new Set(list)]])) } : {}),
      };
    }
  }
  return {
    project,
    root,
    compose,
    expose,
    ...(envFile ? { envFile } : {}),
    ...(services ? { services } : {}),
    ...(parsed.data.recipes ? { recipeDirs: parsed.data.recipes.map((d) => resolve(root, d)) } : {}),
    ...(parsed.data.workspace ? { workspace: resolve(root, parsed.data.workspace) } : {}),
    ...(parsed.data.group ? { group: parsed.data.group } : {}),
    ...(parsed.data.group_data ? { groupData: true as const } : {}),
    ...(parsed.data.shared !== undefined ? { shared: parsed.data.shared } : {}),
    ...(parsed.data.tags?.length ? { tags: [...new Set(parsed.data.tags)] } : {}),
    ...(parsed.data.labels && Object.keys(parsed.data.labels).length > 0 ? { labels: parsed.data.labels } : {}),
    ...(parsed.data.branch ? { branch: parsed.data.branch } : {}),
    ...(variant ? { variant } : {}),
    ...(declared.variants ? { variants: Object.entries(declared.variants).map(([name, v]) => ({ name, ...(v.summary ? { summary: v.summary } : {}), ...(v.url ? { url: v.url } : {}), ...(v.services ? { services: Object.keys(v.services) } : {}), ...(v['on-switch'] ? { onSwitch: v['on-switch'] } : {}) })) } : {}),
  };
}

/** The declaration of instance N: its name, and its hosts moved under that name. */
export function withInstance(declaration: Declaration, n: number): Declaration {
  const name = instanceName(declaration.project, n);
  if (n === 1) return declaration;
  const suffix = projectDomain(declaration.project, declaration.group);
  return {
    ...declaration,
    project: name,
    instance: n,
    base: declaration.project,
    expose: declaration.expose.map((e) => ({ ...e, host: `${e.host.slice(0, -suffix.length)}${projectDomain(name, declaration.group)}` })),
  };
}
