#!/usr/bin/env node
/**
 * octopod — the command line. The same operations as the API, run in-process; `serve`
 * starts the API for other tools.
 *
 *   octopod edge up|down|status
 *   octopod register [dir]
 *   octopod up|down|status|logs [project] [--service s] [--tail n] [--volumes]
 *   octopod unregister <project>
 *   octopod list
 *   octopod serve [--socket path]
 *   octopod mcp                      (an MCP server on stdio, for coding agents)
 *   octopod shell [project] [service] [--root] [--oneshot] [-- command…]
 *   octopod secrets [project] [--instance N]
 *   octopod oidc users|user|remove [project] [user] [--claims JSON] [--password p | --no-password] [--issuers a,b]
 *   octopod ps [project]
 *   octopod run [project] <service> [<action> [file]] [--yes]
 *   octopod program start|stop|restart [project] <service>/<program>
 *   octopod program reload [project] <service>
 *   octopod recipes [dir] [--check]
 *   octopod console code|revoke
 *   octopod version
 *   octopod setup [--no-service] [--no-edge] [--gnome-extension] [--mcp]
 *   octopod doctor
 *   octopod share [true | <recipe>…] [--off]
 *   octopod uninstall [--purge]
 *
 * `--json` prints the API's JSON; otherwise a short human summary.
 */
import { helpText } from './help.js';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, read as readFs } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { humanSize } from './disk.js';
import { dockerEnv } from './docker.js';
import { DECLARATION_FILE, loadDeclaration } from './declaration.js';
import { listen } from './api.js';
import { setup, uninstall } from './setup.js';
import { recipesOf, type ShareList } from './sharing.js';
import { fingerprint, RESTART_EXIT, selfWatch, supervised } from './fingerprint.js';
import type { CodeState } from './code.js';
import { Octopod, version, type EdgeStatus, type Project, type ProjectStatus } from './octopod.js';

function flag(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

/** The code a service serves, on one line: `admi-legacy @ main 6415543, changed, 3 behind ← /path`. */
function codeLine(c: CodeState): string {
  const facts = [c.dirty ? 'changed' : 'clean', c.behind ? `${c.behind} behind ${c.upstream}` : ''].filter(Boolean).join(', ');
  return `${c.repo ?? 'code'} @ ${c.branch ?? 'detached'} ${c.commit} (${facts}) ← ${c.path}`;
}

function print(value: unknown, json: boolean): void {
  if (json) return console.log(JSON.stringify(value, null, 2));
  const edge = value as EdgeStatus;
  if ('running' in (value as object) && 'dashboard' in (value as object)) {
    console.log(edge.running ? `edge running on 127.0.0.1:${edge.port} — console ${edge.console}, Traefik dashboard ${edge.dashboard}` : 'edge stopped');
    return;
  }
  const projects = (Array.isArray(value) ? value : [value]) as (Project | ProjectStatus)[];
  for (const p of projects) {
    const labels = [p.group ? `[${p.group}]` : '', ...(p.tags ?? []).map((t) => `#${t}`)].filter(Boolean).join(' ');
    console.log(`${p.name}  ${p.root}${labels ? `  ${labels}` : ''}`);
    if (p.problem) console.log(`  ! ${p.problem}`);
    for (const [k, v] of Object.entries(p.labels ?? {})) console.log(`  ${k}: ${v}`);
    for (const r of p.routes) console.log(`  ${r.service} → ${r.url}`);
    for (const s of (p as ProjectStatus).services ?? []) {
      console.log(`  [${s.state}${s.health ? `, ${s.health}` : ''}] ${s.service}`);
      for (const g of s.programs ?? []) console.log(`      ${g.program}: ${g.state.toLowerCase()}`);
      for (const c of s.code ?? []) console.log(`      ${codeLine(c)}`);
    }
    for (const s of (p as ProjectStatus).shared ?? []) {
      const where = [...new Set([s.url, s.link].filter(Boolean))].join(', ');
      console.log(`  [${s.state}${s.health ? `, ${s.health}` : ''}] ${s.service} — group ${p.group ?? 'default'}'s ${s.server}${where ? ` · ${where}` : ''}`);
    }
    const status = p as ProjectStatus;
    if (status.variant) console.log(`  variant ${status.variant} (octopod up --variant - goes back)`);
    for (const b of status.beside ?? []) {
      console.log(`  beside: variant ${b.variant} (${b.project}) — octopod down --variant ${b.variant} stops it`);
      for (const r of b.routes) console.log(`    ${r.service} → ${r.url}`);
      for (const [k, v] of Object.entries(b.labels ?? {})) if (p.labels?.[k] !== v) console.log(`    ${k}: ${v}`);
      for (const s of b.services) {
        console.log(`    [${s.state}${s.health ? `, ${s.health}` : ''}] ${s.service}`);
        for (const c of s.code ?? []) console.log(`        ${codeLine(c)}`);
      }
    }
    for (const w of status.warnings ?? []) console.log(`  ! ${w}`);
  }
}

const VALUED = new Set(['--service', '--tail', '--socket', '--timeout', '--instance', '--group', '--tag', '--claims', '--password', '--issuers', '--attr', '--description', '--url', '--cookie-jar', '--issuer', '--client', '--scope', '--variant']);

/** Every value of a flag given more than once (`--group a --group b`). */
function flags(args: string[], name: string): string[] {
  return args.flatMap((a, i) => (a === name && args[i + 1] !== undefined ? [args[i + 1]!] : []));
}

/** `--instance N`: instance N of the project (`<project>-N`); 1, the project itself, by default. */
function instanceOf(args: string[]): number {
  const raw = flag(args, '--instance');
  const n = raw === undefined ? 1 : Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--instance takes a number from 1, not ${raw}`);
  return n;
}

/** Arguments that are neither flags nor a flag's value. */
function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUED.has(args[i])) i++;
    else if (!args[i].startsWith('--')) out.push(args[i]);
  }
  return out;
}

/** The project named on the command line, or the one declared in the current folder. */
/** A yes or no from the terminal — never from stdin, which may be the dump being loaded. */
async function ask(question: string): Promise<boolean> {
  let tty: number;
  try {
    tty = openSync('/dev/tty', 'r');
  } catch {
    return false;
  }
  process.stderr.write(question);
  const buffer = Buffer.alloc(64);
  const read = await new Promise<number>((done) => readFs(tty, buffer, 0, 64, null, (e, n) => done(e ? 0 : n)));
  closeSync(tty);
  return /^y(es)?$/i.test(buffer.subarray(0, read).toString().trim());
}

async function projectName(args: string[]): Promise<string> {
  return positional(args)[0] ?? (await loadDeclaration(process.cwd())).project;
}

async function main(argv: string[]): Promise<void> {
  const json = argv.includes('--json');
  const [command, ...rest] = argv.filter((a) => a !== '--json');
  if (command === 'help' || command === '--help' || command === '-h' || rest.includes('--help')) {
    console.log(helpText(command === 'help' || command === '--help' || command === '-h' ? rest[0] : command));
    return;
  }
  // The socket `serve` listens on is the one the edge's console relays to.
  const socket = flag(rest, '--socket');
  const octopod = new Octopod(socket ? { socket: resolve(socket) } : {});
  switch (command) {
    case 'version':
    case '--version': {
      const v = await version();
      return json ? print(v, true) : console.log(`octopod ${v.version} (contract ${v.contract})`);
    }
    case 'shell': {
      // octopod shell [project] [service] [--instance N] [--root] [--oneshot] [-- command…]
      const dash = rest.indexOf('--');
      const before = dash < 0 ? rest : rest.slice(0, dash);
      const words = positional(before);
      // One word: a registered project, or a service of the project declared here.
      let project: string;
      let service: string | undefined;
      if (words.length >= 2) [project, service] = words;
      else if (words.length === 1 && !(await octopod.names()).includes(words[0])) [project, service] = [await projectName([]), words[0]];
      else project = await projectName(words);
      const argv = await octopod.shellCommand(project, {
        service,
        instance: instanceOf(before),
        root: before.includes('--root'),
        oneshot: before.includes('--oneshot'),
        command: dash < 0 ? undefined : rest.slice(dash + 1),
        tty: Boolean(process.stdin.isTTY),
      });
      // The terminal is handed to docker; its exit code becomes this command's.
      const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', env: { ...dockerEnv(), ...(process.env.TERM ? { TERM: process.env.TERM } : {}) } });
      process.exitCode = await new Promise<number>((done, fail) => {
        child.once('error', fail);
        child.once('exit', (code, signal) => done(code ?? (signal ? 128 : 1)));
      });
      return;
    }
    case 'run': {
      // octopod run [project] <service> [<action> [file]] [--yes]: a named action of a service
      // (db shell, dump, load); without an action, the service's actions.
      const words = positional(rest);
      const named = words.length >= 2 && (await octopod.names()).includes(words[0]) && words[0] !== words[1];
      const project = named ? words[0] : await projectName([]);
      const [service, action, file] = named ? words.slice(1) : words;
      if (!service) throw new Error('usage: octopod run [project] <service> [<action> [file]] [--yes]');
      if (!action) {
        const actions = (await octopod.actions(project, instanceOf(rest))).filter((a) => a.service === service);
        if (json) return print(actions, true);
        if (actions.length === 0) return console.log(`${service} has no action`);
        for (const a of actions) console.log(`${a.action.padEnd(12)} ${a.summary ?? ''}${a.confirm ? `  (${a.confirm})` : ''}`);
        return;
      }
      const { argv, spec, env } = await octopod.actionCommand(project, service, action, { instance: instanceOf(rest), tty: Boolean(process.stdin.isTTY && process.stdout.isTTY) });
      if (file && !spec.input) throw new Error(`${service}/${action} reads no input: redirect its output instead (> file)`);
      if (spec.input && !file && process.stdin.isTTY) throw new Error(`${service}/${action} reads its input: give a file, or pipe it`);
      if (spec.confirm && !rest.includes('--yes')) {
        if (!process.stderr.isTTY || !(await ask(`${project}/${service}: ${action} ${spec.confirm}. Go on? [y/N] `))) {
          throw new Error(`${service}/${action} ${spec.confirm}: not done (--yes answers)`);
        }
      }
      const input = file ? openSync(resolve(file), 'r') : 'inherit';
      const child = spawn(argv[0], argv.slice(1), { stdio: [input, 'inherit', 'inherit'], env: { ...dockerEnv(), ...(process.env.TERM ? { TERM: process.env.TERM } : {}), ...env } });
      process.exitCode = await new Promise<number>((done, fail) => {
        child.once('error', fail);
        child.once('exit', (code, signal) => done(code ?? (signal ? 128 : 1)));
      });
      return;
    }
    case 'oidc': {
      // octopod oidc users|user|remove [project] [<sub>] [--claims JSON] [--password p | --no-password] [--issuers a,b | --all-issuers]
      const [sub, ...names] = positional(rest);
      const instance = instanceOf(rest);
      if (sub === 'users') {
        const project = names[0] ?? (await loadDeclaration(process.cwd())).project;
        const answer = (await octopod.oidcUsers(project, 'GET', undefined, undefined, instance)) as { users: { sub: string; claims: unknown; groups?: string[]; password: boolean; issuers?: string[] }[] };
        if (json) return print(answer, true);
        for (const u of answer.users) console.log(`${u.sub}${u.password ? ' (password)' : ''}${u.groups?.length ? ` in ${u.groups.join(', ')}` : ''}${u.issuers ? ` [${u.issuers.join(', ')}]` : ''}  ${JSON.stringify(u.claims)}`);
        if (answer.users.length === 0) console.log('no user yet: octopod oidc user <name> --claims \'{"groups":["staff"]}\'');
        return;
      }
      if (sub === 'user' || sub === 'remove') {
        if (names.length === 0 || names.length > 2) throw new Error(`usage: octopod oidc ${sub} [project] <user>`);
        const project = names.length === 2 ? names[0] : (await loadDeclaration(process.cwd())).project;
        const user = names[names.length - 1];
        if (sub === 'remove') {
          const answer = await octopod.oidcUsers(project, 'DELETE', user, undefined, instance);
          return json ? print(answer, true) : console.log(`${user} removed`);
        }
        const claims = flag(rest, '--claims');
        const password = flag(rest, '--password');
        const issuers = flag(rest, '--issuers');
        const groups = flags(rest, '--group');
        // --attr name=value: the user's attributes, over the ones it has; a value that parses as JSON is that.
        const attrs = flags(rest, '--attr').map((a) => {
          const at = a.indexOf('=');
          if (at < 1) throw new Error(`--attr ${a}: name=value`);
          const raw = a.slice(at + 1);
          const value = (() => {
            try {
              return JSON.parse(raw) as unknown;
            } catch {
              return raw;
            }
          })();
          return [a.slice(0, at), value] as const;
        });
        let merged: Record<string, unknown> | undefined = claims !== undefined ? (JSON.parse(claims) as Record<string, unknown>) : undefined;
        if (attrs.length > 0) {
          const had = merged ?? ((await octopod.oidcUsers(project, 'GET', user, undefined, instance).catch(() => ({ claims: {} }))) as { claims: Record<string, unknown> }).claims;
          merged = { ...had, ...Object.fromEntries(attrs) };
        }
        const body = {
          ...(merged !== undefined ? { claims: merged } : {}),
          ...(groups.length > 0 ? { groups } : rest.includes('--no-groups') ? { groups: null } : {}),
          ...(password !== undefined ? { password } : rest.includes('--no-password') ? { password: null } : {}),
          ...(issuers !== undefined ? { issuers: issuers.split(',').filter(Boolean) } : rest.includes('--all-issuers') ? { issuers: null } : {}),
        };
        const answer = await octopod.oidcUsers(project, 'PUT', user, body, instance);
        return json ? print(answer, true) : console.log(`${user}: ${JSON.stringify(answer)}`);
      }
      if (sub === 'session' || sub === 'link' || sub === 'token') {
        // [project] [user]: a user of the provider, or --claims for a passing identity.
        if (names.length > 2) throw new Error(`usage: octopod oidc ${sub} [project] [<user>] [--claims JSON]`);
        const project = names.length === 2 ? names[0]! : (await loadDeclaration(process.cwd())).project;
        const user = names.length >= 1 ? names[names.length - 1] : undefined;
        const claims = flag(rest, '--claims');
        if (!user && claims === undefined) throw new Error(`octopod oidc ${sub}: name a user, or give --claims for a passing identity`);
        const who = { ...(user ? { sub: user } : {}), ...(claims !== undefined ? { claims: JSON.parse(claims) as Record<string, unknown> } : {}), ...(flag(rest, '--issuer') ? { issuer: flag(rest, '--issuer') } : {}) };
        if (sub === 'token') {
          const tokens = await octopod.oidcToken(project, who, { issuer: flag(rest, '--issuer'), client: flag(rest, '--client'), scope: flag(rest, '--scope') }, instance);
          return json ? print(tokens, true) : console.log(`id_token ${String(tokens.id_token)}\naccess_token ${String(tokens.access_token)}`);
        }
        const start = flag(rest, '--url');
        if (!start) throw new Error(`octopod oidc ${sub}: --url, the address that starts the app's sign-in (http://app.….octopod.localhost/oidc/authenticate/)`);
        if (sub === 'link') {
          const link = await octopod.oidcLink(project, who, start, instance);
          return json ? print(link, true) : console.log(link.url);
        }
        const session = await octopod.oidcSession(project, who, start, instance);
        const jarFile = flag(rest, '--cookie-jar');
        if (jarFile) {
          await writeFile(resolve(jarFile), session.jar, { mode: 0o600 });
          console.error(`cookies written to ${resolve(jarFile)} (curl -b, Playwright)`);
        }
        if (json) return print({ cookies: session.cookies, landed: session.landed }, true);
        return console.log(`Cookie: ${session.header}`);
      }
      if (sub === 'groups') {
        const project = names[0] ?? (await loadDeclaration(process.cwd())).project;
        const answer = (await octopod.oidcGroups(project, 'GET', undefined, undefined, instance)) as { groups: { name: string; description?: string; claims?: unknown; members: string[] }[] };
        if (json) return print(answer, true);
        for (const g of answer.groups) console.log(`${g.name}${g.description ? ` — ${g.description}` : ''}: ${g.members.join(', ') || 'nobody'}${g.claims ? `  ${JSON.stringify(g.claims)}` : ''}`);
        if (answer.groups.length === 0) console.log('no group yet: octopod oidc group add <name>');
        return;
      }
      if (sub === 'group') {
        const [verb, ...more] = names;
        if ((verb !== 'add' && verb !== 'remove') || more.length === 0 || more.length > 2) throw new Error('usage: octopod oidc group add|remove [project] <group> [--description text] [--claims JSON]');
        const project = more.length === 2 ? more[0]! : (await loadDeclaration(process.cwd())).project;
        const group = more[more.length - 1]!;
        if (verb === 'remove') {
          const answer = await octopod.oidcGroups(project, 'DELETE', group, undefined, instance);
          return json ? print(answer, true) : console.log(`${group} removed`);
        }
        const claims = flag(rest, '--claims');
        const description = flag(rest, '--description');
        const answer = await octopod.oidcGroups(project, 'PUT', group, { ...(claims !== undefined ? { claims: JSON.parse(claims) as unknown } : {}), ...(description !== undefined ? { description } : {}) }, instance);
        return json ? print(answer, true) : console.log(`${group}: ${JSON.stringify(answer)}`);
      }
      throw new Error('usage: octopod oidc users|groups [project] | user [project] <user> [--group g]… [--attr k=v]… [--claims JSON] [--password p | --no-password] [--issuers a,b] | remove [project] <user> | group add|remove [project] <group> [--claims JSON]');
    }
    case 'secrets': {
      // octopod secrets <project> [--instance N]: the names; with --json, the values, for a
      // client to mask them. Never the values on a screen.
      const name = await projectName(rest);
      const raw = flag(rest, '--instance');
      const secrets = await octopod.secrets(name, raw === undefined ? undefined : instanceOf(rest));
      if (json) return print({ values: [...new Set(secrets.map((s) => s.value))] }, true);
      for (const s of secrets) console.log(`${s.project} ${s.service}.${s.name}`);
      if (secrets.length === 0) console.log(`no secret generated for ${name}`);
      return;
    }
    case 'share': {
      // What every project shares with its group, unless its octopod.yaml says otherwise:
      // `true` (the databases), a list of recipes, or nothing (--off).
      const args = positional(rest);
      let share: ShareList | null;
      if (rest.includes('--off')) share = (await octopod.setShareDefault(null)).share;
      else if (args.length === 0) share = (await octopod.shareDefault()) ?? null;
      else if (args.length === 1 && args[0] === 'true') share = (await octopod.setShareDefault(true)).share;
      else {
        const known = new Set((await octopod.recipes()).recipes.map((r) => r.id));
        const unknown = args.filter((a) => !known.has(a));
        if (unknown.length > 0) throw new Error(`no recipe ${unknown.join(', ')} (octopod recipes lists them)`);
        share = (await octopod.setShareDefault(args)).share;
      }
      if (json) return print({ share }, true);
      console.log(share === null ? 'each project keeps its own servers, unless its octopod.yaml shares them' : `every project shares with its group: ${recipesOf(share).join(', ')}${share === true ? ' (the databases)' : ''}`);
      return;
    }
    case 'doctor': {
      // What is wrong on this machine, and the command that puts each thing right; exit 1 on a problem.
      const out = await octopod.doctor();
      if (out.checks.some((c) => !c.ok)) process.exitCode = 1;
      if (json) return print(out, true);
      for (const c of out.checks) console.log(`${c.ok ? '✓' : '!'} ${c.name.padEnd(9)} ${c.detail}${c.fix ? `\n    → ${c.fix}` : ''}`);
      return;
    }
    case 'uninstall':
      return uninstall(octopod, { purge: rest.includes('--purge'), log: (l) => console.log(l) });
    case 'setup':
      return setup(octopod, {
        service: !rest.includes('--no-service'),
        edge: !rest.includes('--no-edge'),
        gnomeExtension: rest.includes('--gnome-extension'),
        mcp: rest.includes('--mcp'),
        log: (l) => console.log(l),
      });
    case 'edge': {
      const sub = positional(rest)[0] ?? 'status';
      if (sub === 'up') return print(await octopod.edgeUp(), json);
      if (sub === 'down') return print(await octopod.edgeDown(), json);
      return print(await octopod.edgeStatus(), json);
    }
    case 'register':
      return print(await octopod.register(resolve(positional(rest)[0] ?? '.')), json);
    case 'list':
      return print(await octopod.list({ group: flag(rest, '--group'), tag: flag(rest, '--tag') }), json);
    case 'up': {
      // No name: the project declared here, registered first if it is not yet (a fresh clone).
      let name = positional(rest)[0];
      if (!name) {
        const found = await octopod.ensureRegistered(process.cwd());
        if (found.registered) console.error(`registered ${found.name} from ${process.cwd()}`);
        name = found.name;
      }
      // --variant <name> switches, --variant - goes back to the declaration; without it, the last one chosen stays.
      const variant = flag(rest, '--variant');
      return print(await octopod.up(name, instanceOf(rest), variant === undefined ? {} : { variant: variant === '-' ? null : variant }), json);
    }
    case 'down':
      return print(await octopod.down(await projectName(rest), { volumes: rest.includes('--volumes'), instance: instanceOf(rest), ...(flag(rest, '--variant') ? { variant: flag(rest, '--variant') } : {}) }), json);
    case 'status':
      return print(await octopod.status(await projectName(rest), instanceOf(rest)), json);
    case 'logs': {
      const lines = await octopod.logs(await projectName(rest), flag(rest, '--service'), Number(flag(rest, '--tail') ?? 200), instanceOf(rest));
      return json ? print({ lines }, true) : console.log(lines.join('\n'));
    }
    case 'ps': {
      // octopod ps [project]: the programs of its supervised services.
      const programs = await octopod.programs(await projectName(rest), instanceOf(rest));
      if (json) return print(programs, true);
      if (programs.length === 0) return console.log('no supervised service running');
      for (const p of programs) console.log(`${`${p.service}/${p.program}`.padEnd(28)} ${p.state.padEnd(9)} ${p.detail}`);
      return;
    }
    case 'program': {
      // octopod program start|stop|restart [project] <service>/<program>
      // octopod program reload [project] <service>: its supervisor_d read again.
      const [what, ...names] = positional(rest);
      if (what === 'reload') {
        if (names.length < 1 || names.length > 2) throw new Error('usage: octopod program reload [project] <service>');
        const project = names.length === 2 ? names[0] : (await loadDeclaration(process.cwd())).project;
        const programs = await octopod.reload(project, names.at(-1)!, instanceOf(rest));
        if (json) return print(programs, true);
        for (const p of programs) console.log(`${`${p.service}/${p.program}`.padEnd(28)} ${p.state.padEnd(9)} ${p.detail}`);
        return;
      }
      const target = names.at(-1) ?? '';
      const slash = target.indexOf('/');
      if (!['start', 'stop', 'restart'].includes(what) || slash < 1 || names.length > 2) {
        throw new Error('usage: octopod program start|stop|restart [project] <service>/<program>');
      }
      const project = names.length === 2 ? names[0] : (await loadDeclaration(process.cwd())).project;
      const programs = await octopod.program(project, target.slice(0, slash), target.slice(slash + 1), what as 'start' | 'stop' | 'restart', instanceOf(rest));
      if (json) return print(programs, true);
      for (const p of programs) console.log(`${`${p.service}/${p.program}`.padEnd(28)} ${p.state.padEnd(9)} ${p.detail}`);
      return;
    }
    case 'restart':
      return print(await octopod.restart(await projectName(rest), flag(rest, '--service'), instanceOf(rest)), json);
    case 'exec': {
      // octopod exec <project> <service> [--timeout ms] [--variant name] -- <command...>
      const dash = rest.indexOf('--');
      if (dash < 0) throw new Error('usage: octopod exec <project> <service> [--timeout ms] -- <command...>');
      const [project, service] = positional(rest.slice(0, dash));
      if (!project || !service) throw new Error('usage: octopod exec <project> <service> [--timeout ms] -- <command...>');
      const variant = flag(rest.slice(0, dash), '--variant');
      const result = await octopod.exec(project, service, rest.slice(dash + 1), { timeoutMs: Number(flag(rest.slice(0, dash), '--timeout') ?? 60_000), instance: instanceOf(rest.slice(0, dash)), ...(variant ? { variant } : {}) });
      if (json) return print(result, true);
      process.stdout.write(result.output);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case 'recipes': {
      // octopod recipes [dir]: the recipes a project in that folder (or any) can name.
      // --check: each built recipe's Dockerfile against octopod's rules; exit 1 on a problem.
      const dir = positional(rest)[0];
      // A recipes folder, or a recipe's, is not a project's: its recipes would go unseen, silently.
      if (dir && !existsSync(join(resolve(dir), DECLARATION_FILE))) {
        console.error(`${dir} is not a project's folder (no ${DECLARATION_FILE}): only the built-in recipes and those of OCTOPOD_RECIPES are seen`);
      }
      if (rest.includes('--check')) {
        const checked = await octopod.checkRecipes(dir ? resolve(dir) : undefined);
        if (checked.recipes.some((r) => r.problems.length > 0)) process.exitCode = 1;
        if (json) return print(checked, true);
        for (const r of checked.recipes) {
          console.log(`${r.problems.length ? '!' : '✓'} ${r.id}  (${r.dir})`);
          for (const p of r.problems) console.log(`  ${p}`);
        }
        return;
      }
      const out = await octopod.recipes(dir ? resolve(dir) : undefined);
      if (json) return print(out, true);
      for (const r of out.recipes) console.log(`${r.id.padEnd(16)} ${r.title}  (${r.dir}, ${r.digest})`);
      for (const h of out.shadowed) console.log(`! ${h.id} in ${h.dir} is hidden by ${h.by}`);
      return;
    }
    case 'plan': {
      // octopod plan [dir]: what up would run for that folder's octopod.yaml. Writes nothing.
      const out = await octopod.plan(resolve(positional(rest)[0] ?? '.'), instanceOf(rest), flag(rest, '--variant'));
      return json ? print(out, true) : console.log(out.text);
    }
    case 'console': {
      // The console's login: a code to paste there, or every browser signed out.
      const what = positional(rest)[0];
      if (what === 'code') {
        const out = await octopod.access.code();
        const edge = await octopod.edgeStatus();
        if (json) return print(out, true);
        return console.log(`${out.code}\n\nPaste it in the console's login${edge.console ? `, ${edge.console}` : ''}: valid 10 minutes, once.`);
      }
      if (what === 'revoke') {
        const closed = await octopod.access.revoke();
        return json ? print({ closed }, true) : console.log(`${closed} session${closed === 1 ? '' : 's'} closed: each browser enrolls again`);
      }
      throw new Error('usage: octopod console code|revoke');
    }
    case 'disk': {
      // octopod disk [project] [--all]: what each project takes, by what may be lost or not.
      const words = positional(rest);
      const here = await loadDeclaration(process.cwd()).then(() => true, () => false);
      const out = await octopod.disk(rest.includes('--all') || (!words[0] && !here) ? undefined : await projectName(rest));
      if (json) return print(out, true);
      const cols = ['data', 'home', 'cache', 'temp', 'images', 'leftovers'] as const;
      const width = Math.max(7, ...out.projects.map((p) => p.name.length));
      console.log(`${'project'.padEnd(width)}  ${cols.map((c) => c.padStart(9)).join(' ')}`);
      for (const p of out.projects) console.log(`${p.name.padEnd(width)}  ${cols.map((c) => humanSize(p[c]).padStart(9)).join(' ')}`);
      if (out.buildCache !== undefined) console.log(`\nbuild cache (the machine's, every build's): ${humanSize(out.buildCache)}`);
      console.log('octopod prune empties cache, temp and leftovers; the data stays. octopod destroy removes the data.');
      return;
    }
    case 'prune': {
      // octopod prune [project] [service] [--all] [--build-cache]: what may be lost, emptied.
      const words = positional(rest);
      const here = await loadDeclaration(process.cwd()).then((d) => d.project, () => undefined);
      const named = words[0] !== undefined && (await octopod.names()).includes(words[0]);
      let projects: string[] = [];
      let service: string | undefined;
      if (rest.includes('--all')) projects = await octopod.names();
      else if (named) [projects, service] = [[words[0]!], words[1]];
      else if (here) [projects, service] = [[here], words[0]];
      else if (!rest.includes('--build-cache')) throw new Error('usage: octopod prune [project] [service] [--all] [--build-cache]');
      const results: Record<string, unknown> = {};
      let freed = 0;
      for (const project of projects) {
        const pruned = await octopod.prune(project, { service });
        results[project] = pruned;
        freed += pruned.freed;
        if (!json) console.log(`${project}: ${humanSize(pruned.freed)} (${pruned.emptied.length} folders emptied, ${humanSize(pruned.images)} of leftover images)`);
      }
      if (rest.includes('--build-cache')) {
        const cache = await octopod.pruneBuildCache();
        results.buildCache = cache;
        freed += cache;
        if (!json) console.log(`build cache: ${humanSize(cache)}`);
      }
      return json ? print({ freed, ...results }, true) : console.log(`freed ${humanSize(freed)}`);
    }
    case 'destroy': {
      // octopod destroy <project> [service] [--yes] [--keep-secrets]: the data, for good.
      const [project, service] = positional(rest);
      if (!project) throw new Error('usage: octopod destroy <project> [service] [--yes] [--keep-secrets]');
      const options = { service, keepSecrets: rest.includes('--keep-secrets') };
      const plan = await octopod.destroy(project, options);
      const list = (r: typeof plan) => r.removed.map((x) => `  - ${x.what}${x.path ? ` ${x.path}` : ''}${x.bytes !== undefined ? ` (${humanSize(x.bytes)})` : ''}`).join('\n');
      let confirmed = rest.includes('--yes');
      if (!confirmed && !json && process.stderr.isTTY) {
        console.log(`octopod destroy ${project}${service ? ` ${service}` : ''} removes, for good:\n${list(plan)}`);
        confirmed = await ask(`Destroy ${humanSize(plan.freed)}? There is no undo. [y/N] `);
      }
      if (!confirmed) {
        if (json) return print(plan, true);
        if (!process.stderr.isTTY) console.log(`would remove:\n${list(plan)}`);
        return console.log('nothing removed (--yes answers)');
      }
      const done = await octopod.destroy(project, { ...options, confirm: true });
      return json ? print(done, true) : console.log(`destroyed: ${humanSize(done.freed)}\n${list(done)}`);
    }
    case 'unregister':
      if (!positional(rest)[0]) throw new Error('usage: octopod unregister <project>');
      await octopod.unregister(positional(rest)[0]);
      return json ? print({}, true) : console.log(`${positional(rest)[0]} unregistered`);
    case 'mcp': {
      // stdout is the protocol's: nothing else is written to it.
      const { mcpServer } = await import('./mcp.js');
      const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
      await mcpServer(octopod, { cwd: process.cwd() }).connect(new StdioServerTransport());
      return;
    }
    case 'serve': {
      const initial = await fingerprint();
      const server = await listen(octopod, octopod.socket);
      // Old code must not read new recipes: when octopod changes on disk, the supervisor
      // (systemd, the Windows tray) brings the service back onto the new code.
      const watch = selfWatch({
        initial,
        supervised: supervised(),
        log: (l) => console.log(l),
        restart: () => {
          server.close(() => process.exit(RESTART_EXIT));
          server.closeIdleConnections();
          setTimeout(() => process.exit(RESTART_EXIT), 10_000).unref();
        },
      });
      octopod.stale = () => watch.changed();
      // After a reboot the relay could not start before the API's folder existed.
      await octopod.ensureConsole();
      setInterval(() => void watch.tick(), 5000).unref();
      const edge = await octopod.edgeStatus();
      const where = octopod.tcp ? `http://127.0.0.1:${(await octopod.apiTcp()).port} (its token in ${join(octopod.stateDir, 'api.json')})` : octopod.socket;
      console.log(`octopod API on ${where}${edge.console ? ` — console ${edge.console}` : ''}`);
      return;
    }
    default:
      console.log(helpText(command));
      if (command) process.exitCode = 2;
  }
}

main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(`octopod: ${(e as Error).message}`);
  process.exit(1);
});
