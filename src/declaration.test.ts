import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDeclaration } from './declaration.js';

let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'octopod-decl-'));
  root = join(base, 'My App');
  await mkdir(root);
  await writeFile(join(root, 'docker-compose.yml'), 'services: {}\n');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('loadDeclaration', () => {
  it('fills the defaults: project from the folder, compose file found, host from the project', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'expose:\n  - service: web\n    port: 3000\n');
    expect(await loadDeclaration(root)).toEqual({
      project: 'my-app',
      root,
      compose: [join(root, 'docker-compose.yml')],
      expose: [{ service: 'web', port: 3000, host: 'my-app.octopod.localhost' }],
    });
  });

  it('takes the project\'s own override after its main file, as compose would', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'expose:\n  - service: web\n    port: 3000\n');
    await writeFile(join(root, 'docker-compose.override.yml'), 'services: {}\n');
    expect((await loadDeclaration(root)).compose).toEqual([join(root, 'docker-compose.yml'), join(root, 'docker-compose.override.yml')]);
    // compose.yaml comes first, and brings its own override name.
    await writeFile(join(root, 'compose.yaml'), 'services: {}\n');
    await writeFile(join(root, 'compose.override.yaml'), 'services: {}\n');
    expect((await loadDeclaration(root)).compose).toEqual([join(root, 'compose.yaml'), join(root, 'compose.override.yaml')]);
  });

  it('takes exactly the declared files, adding no override', async () => {
    await writeFile(join(root, 'docker-compose.override.yml'), 'services: {}\n');
    await writeFile(join(root, 'octopod.yaml'), 'compose: [docker-compose.yml]\nexpose:\n  - service: web\n    port: 3000\n');
    expect((await loadDeclaration(root)).compose).toEqual([join(root, 'docker-compose.yml')]);
  });

  it('refuses a host outside the project, a duplicate host and an unknown key', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'project: demo\nexpose:\n  - {service: web, port: 1, host: "x y"}\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/not a DNS label/);
    await writeFile(join(root, 'octopod.yaml'), 'project: demo\nexpose:\n  - {service: web, port: 1}\n  - {service: api, port: 2}\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/demo.octopod.localhost is exposed twice/);
    await writeFile(join(root, 'octopod.yaml'), 'project: demo\nimage: evil\nexpose:\n  - {service: web, port: 1}\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/Unrecognized key/);
  });

  it("refuses, at the top of the domain, the edge's names and a group's", async () => {
    for (const name of ['octopod', 'traefik', 'api', 'console', 'group-shop']) {
      await writeFile(join(root, 'octopod.yaml'), `project: ${name}\nexpose:\n  - {service: web, port: 1}\n`);
      await expect(loadDeclaration(root)).rejects.toThrow(/taken at the top|a group's domain/);
    }
    // In a group, the name is under the group's domain: nothing to clash with.
    await writeFile(join(root, 'octopod.yaml'), 'project: api\ngroup: shop\nexpose:\n  - {service: web, port: 1}\n');
    expect((await loadDeclaration(root)).expose[0]!.host).toBe('api.group-shop.octopod.localhost');
  });

  it('takes a group and tags, as DNS labels, tags once each', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'group: m2m\ntags: [php, legacy, php]\nexpose:\n  - {service: web, port: 1}\n');
    const d = await loadDeclaration(root);
    expect(d.group).toBe('m2m');
    expect(d.tags).toEqual(['php', 'legacy']);
    await writeFile(join(root, 'octopod.yaml'), 'group: "M2M stack"\nexpose:\n  - {service: web, port: 1}\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/group: must be a DNS label/);
  });

  it('takes a service\'s programs apart from its params, one line each', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app:\n    recipe: php-app\n    php: "8.3"\n    programs:\n      worker: { command: php bin/console messenger:consume async }\n      seed: { command: php bin/seed, autostart: false }\n');
    const d = await loadDeclaration(root);
    expect(d.services?.app).toEqual({
      recipe: 'php-app',
      params: { php: '8.3' },
      programs: { worker: { command: 'php bin/console messenger:consume async', autostart: true }, seed: { command: 'php bin/seed', autostart: false } },
    });
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app:\n    recipe: php-app\n    programs:\n      w: { command: "a\\n[program:x]" }\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/one line/);
  });

  it('takes a supervisor_d folder that exists in the project, and nothing else', async () => {
    await mkdir(join(root, 'docker', 'supervisor'), { recursive: true });
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: php-app, supervisor_d: docker/supervisor }\n');
    expect((await loadDeclaration(root)).services?.app).toEqual({ recipe: 'php-app', params: {}, supervisorD: join(root, 'docker', 'supervisor') });
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: php-app, supervisor_d: missing }\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/is not a folder of the project/);
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: php-app, supervisor_d: ../elsewhere }\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/inside the project/);
  });

  it('takes a kept home, true or a folder of the project, and where to mount the project', async () => {
    await mkdir(join(root, 'docker', 'home'), { recursive: true });
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app, home: docker/home, workdir: /my-app }\n  cli: { recipe: php-cli, home: true }\n');
    const d = await loadDeclaration(root);
    expect(d.services?.app).toEqual({ recipe: 'node-app', params: {}, home: join(root, 'docker', 'home'), workdir: '/my-app' });
    expect(d.services?.cli).toEqual({ recipe: 'php-cli', params: {}, home: true });
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app, workdir: relative }\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/absolute path in the container/);
  });

  it('leaves the port to find when none is declared', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'expose:\n  - service: web\n');
    expect((await loadDeclaration(root)).expose).toEqual([{ service: 'web', host: 'my-app.octopod.localhost' }]);
  });

  it('takes a declared env file inside the project, and nothing outside it', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'env_file: docker-compose.env\nexpose:\n  - service: web\n');
    expect((await loadDeclaration(root)).envFile).toBe(join(root, 'docker-compose.env'));
    await writeFile(join(root, 'octopod.yaml'), 'env_file: ../elsewhere.env\nexpose:\n  - service: web\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/inside the project/);
    await writeFile(join(root, 'octopod.yaml'), 'env_file: /etc/environment\nexpose:\n  - service: web\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/inside the project/);
  });

  it('takes services made of recipes, their parameters, extra recipe folders and a workspace', async () => {
    await rm(join(root, 'docker-compose.yml'));
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app }\n  db: { recipe: postgres, persist: false, db: shop }\nrecipes: [../shared-recipes]\nworkspace: src\n');
    const d = await loadDeclaration(root);
    expect(d.services).toEqual({ app: { recipe: 'node-app', params: {} }, db: { recipe: 'postgres', params: { persist: false, db: 'shop' } } });
    expect(d.recipeDirs).toEqual([join(base, 'shared-recipes')]);
    expect(d.workspace).toBe(join(root, 'src'));
    expect(d.compose).toEqual([]);
    expect(d.expose).toEqual([]);
  });

  it("takes the services of other projects a service reaches, and refuses a name that is not a project's", async () => {
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app, reach: { legacy: [db, db, redis] } }\n');
    expect((await loadDeclaration(root)).services?.app).toEqual({ recipe: 'node-app', params: {}, reach: { legacy: ['db', 'redis'] } });
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app, reach: { Legacy_Shop: [db] } }\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/reach/);
  });

  it('takes free labels and the expected branch, a variant\'s over the project\'s; octopod\'s keys stay its own', async () => {
    await writeFile(
      join(root, 'octopod.yaml'),
      ['expose:', '  - service: web', 'labels:', '  org.admi.repo: admi-legacy', '  org.admi.role: shop', 'branch: main', 'variants:', '  next:', '    labels:', '      org.admi.role: preprod', '    branch: php7'].join('\n') + '\n',
    );
    const plain = await loadDeclaration(root);
    expect(plain.labels).toEqual({ 'org.admi.repo': 'admi-legacy', 'org.admi.role': 'shop' });
    expect(plain.branch).toBe('main');
    const next = await loadDeclaration(root, 'next');
    expect(next.labels).toEqual({ 'org.admi.repo': 'admi-legacy', 'org.admi.role': 'preprod' });
    expect(next.branch).toBe('php7');
    await writeFile(join(root, 'octopod.yaml'), 'expose:\n  - service: web\nlabels:\n  traefik.enable: "false"\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/keys are taken/);
  });

  it('lays a variant over the declaration only when asked: its workspace, its compose files, its services merged key by key', async () => {
    await mkdir(join(root, 'next'));
    await writeFile(
      join(root, 'octopod.yaml'),
      [
        'services:',
        '  app: { recipe: php-app, php: "5.6", workdir: /srv }',
        '  db: { recipe: mariadb }',
        'variants:',
        '  php71:',
        '    summary: PHP 7.1',
        '    workspace: next',
        '    compose: [compose.php71.yaml]',
        '    services:',
        '      app: { php: "7.1" }',
        '      cache: { recipe: valkey }',
        '    on-switch: [app/cache-clear]',
        '',
      ].join('\n'),
    );
    const plain = await loadDeclaration(root);
    expect(plain.variant).toBeUndefined();
    expect(plain.services?.app?.params).toEqual({ php: '5.6' });
    expect(plain.variants).toEqual([{ name: 'php71', summary: 'PHP 7.1', services: ['app', 'cache'], onSwitch: ['app/cache-clear'] }]);
    const next = await loadDeclaration(root, 'php71');
    expect(next.variant).toBe('php71');
    expect(next.services?.app).toEqual({ recipe: 'php-app', params: { php: '7.1' }, workdir: '/srv' });
    expect(next.services?.db).toEqual({ recipe: 'mariadb', params: {} });
    expect(next.services?.cache).toEqual({ recipe: 'valkey', params: {} });
    expect(next.workspace).toBe(join(root, 'next'));
    expect(next.compose.at(-1)).toBe(join(root, 'compose.php71.yaml'));
    await expect(loadDeclaration(root, 'php8')).rejects.toThrow(/no variant "php8"; declared: php71/);
  });

  it('takes a url on a variant that says what it changes in services:, never with compose files or on-switch', async () => {
    const write = (variant: string[]) => writeFile(join(root, 'octopod.yaml'), ['services:', '  app: { recipe: php-app }', 'variants:', ...variant, ''].join('\n'));
    await write(['  php71:', '    url: php71', '    services:', '      app: { php: "7.1" }']);
    expect((await loadDeclaration(root)).variants).toEqual([{ name: 'php71', url: 'php71', services: ['app'] }]);
    await write(['  php71:', '    url: php71', '    compose: [x.yaml]', '    services:', '      app: { php: "7.1" }']);
    await expect(loadDeclaration(root)).rejects.toThrow(/url and compose do not go together/);
    await write(['  php71:', '    url: php71', '    on-switch: [app/x]', '    services:', '      app: { php: "7.1" }']);
    await expect(loadDeclaration(root)).rejects.toThrow(/on-switch is for a variant that switches/);
    await write(['  php71:', '    url: php71', '    workspace: next']);
    await expect(loadDeclaration(root)).rejects.toThrow(/a url needs services/);
    await write(['  a:', '    url: next', '    services:', '      app: { php: "7.1" }', '  b:', '    url: next', '    services:', '      app: { php: "8.3" }']);
    await expect(loadDeclaration(root)).rejects.toThrow(/variants a and b both have the url next/);
    await write(['  php71:', '    url: Not_A_Label', '    services:', '      app: { php: "7.1" }']);
    await expect(loadDeclaration(root)).rejects.toThrow(/a DNS label/);
  });

  it("refuses a variant that makes the declaration wrong, saying which", async () => {
    await writeFile(join(root, 'octopod.yaml'), 'services:\n  app: { recipe: node-app }\nvariants:\n  broken:\n    services:\n      app: { recipe: "" }\n');
    await expect(loadDeclaration(root)).resolves.toBeDefined();
    await expect(loadDeclaration(root, 'broken')).rejects.toThrow(/variant broken: /);
  });

  it('refuses a declaration with nothing to serve', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'project: demo\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/nothing to serve/);
  });

  it('refuses a project name that is not a DNS label', async () => {
    await writeFile(join(root, 'octopod.yaml'), 'project: Not_OK\nexpose:\n  - {service: web, port: 1}\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/DNS label/);
  });

  it('keeps a group\'s data in the project only when it has a group', async () => {
    const root = await mkdtemp(join(tmpdir(), 'octopod-decl-'));
    await writeFile(join(root, 'octopod.yaml'), 'project: host\ngroup_data: true\n');
    await expect(loadDeclaration(root)).rejects.toThrow(/group_data: needs a group/);
    await writeFile(join(root, 'octopod.yaml'), 'project: host\ngroup: g\ngroup_data: true\nservices:\n  app: { recipe: node-app }\n');
    expect((await loadDeclaration(root)).groupData).toBe(true);
  });
});
