# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.15.0] - 2026-12-05

### Added

- `group_data: true` in a project's `octopod.yaml`: its group's shared services keep their
  files, data included, in that project's `.octopod/group/` instead of octopod's state
  directory, so they travel with the project. The next `up` moves an existing group's
  folder there (and back when the project stops saying it); it refuses when both places
  hold data. The feature is named `group-data` in `/v1/version`.
- `plan --json` gives the group a project shares services with, and where it keeps them
  (`group`: its folder, data, copy of its secrets, and the project that keeps them);
  `disk --json` gives each project's `root` and the same `group`.
- A warning at `up` when a group starts empty while the project already has a password for
  one of its shared services: the group's data is likely on another machine.

## [0.14.0] - 2026-12-03

### Added

- `GET /v1/projects` gives each project its `activity`: how many containers it has, how many
  run, and when one last ran, read in two Docker calls for every project together. The
  feature is named `activity` in `/v1/version`.

- `labels:` in `octopod.yaml`, on the project and on a variant: free labels put on every
  container of the project as Docker labels, shown by the console (as tags) and `status`.
- The code each service serves, read when its status is asked: for each folder its
  containers mount that is in a git work tree, the repository, branch, commit, uncommitted
  changes and how far behind its upstream it is. The console shows it under each app, one
  line per site (the project's, then each variant beside it); a tree with uncommitted
  changes, behind its upstream, or on another branch than the declared `branch:` is yellow
  and a warning. octopod never fetches. The feature is named `code` in `/v1/version`.

### Changed

- The GNOME extension's menu lists the projects that run, that ran in the last 7 days, or
  that cannot be read; a line says how many others the console has. Each project's name
  follows a dot of its state: green when everything runs, yellow when part of it does, grey
  when stopped, red when it cannot be read.

## [0.13.0] - 2026-11-11

### Changed

- The console lists a variant run beside the project in the Route column of each service it
  copies: its address, the variant's name and the copy's state, under the project's own
  address. Only a tag in the page's head named it before.
- In a project's summary (its tile, its page, its group's page), an app's address is a globe
  that links to it, its address in its title, instead of the address written out. A variant
  run beside the project adds a globe of another colour; one that does not run is grey.

## [0.12.0] - 2026-11-11

### Changed

- The built-in recipes that build (`php-app`, `php-cli`, `python-app`, `node-app`) declare
  each build argument just before its first use. Their heavy layer (system packages, PHP
  extensions) no longer depends on the project's name, folder or uid, so the projects that
  ask for the same PHP or Python and extensions share it instead of each building it.
  Each image is built again once, at the first `up` after upgrading.

### Added

- `octopod recipes --check` says when a build argument is declared above a `RUN` that does
  not use it: that layer is built again whenever the argument changes.

## [0.11.0] - 2026-11-11

### Added

- `{{variant}}` in a recipe's `env`, `exports`, `command` and health: the variant the
  service runs for, beside the project or in its place, empty for the project as declared.
  A recipe keeps two variants apart on a shared service (a queue's prefix) without a
  parameter every variant must repeat.

## [0.10.0] - 2026-11-11

### Added

- A variant with a `url:` runs beside the project instead of switching it: `octopod up
  --variant php71` starts it at `php71.<project's domain>`, on the project's data and
  services, while the project keeps running as it is — two versions side by side, no
  switching back and forth. It runs only what it changes, and the routed services in front
  of it; the others are the project's, under their usual names. The project's `up` and
  `down` take it along; `down --variant php71` stops it for good. `exec --variant` runs a
  command in it, and `status` lists it (`beside` in its JSON). A variant that runs beside the
  project says what it changes in `services:` (no `compose:`, no `on-switch`), and a
  service of its own may not keep data.

### Fixed

- A project registered under a name its `octopod.yaml` no longer says (renamed with
  `project:`, then registered again) was listed twice under its new name, and
  `octopod unregister <old name>` would have stopped the renamed project and removed its
  images. That entry is now a project octopod cannot read, which says so, and the console
  offers to unregister it; unregistering it removes only the entry. `octopod doctor` lists
  such entries.

## [0.9.0] - 2026-11-10

After upgrading, run `octopod edge up`: the console's relay passes *Unregister*.

### Added

- Variants: `variants:` in `octopod.yaml` declares sets of changes over the declaration (a
  workspace, compose files added, services merged key by key, actions to run on a switch),
  and `octopod up --variant <name>` runs one without editing the versioned file;
  `--variant -` goes back. The choice is kept in octopod's state, per instance. Images
  octopod builds are tagged per variant, so switching back and forth builds nothing again.
  `status`, the console and the API say which variant runs; `plan --variant` shows one.

- A service reaches a service of another project with `reach: { <project>: [<service>] }`
  in `octopod.yaml`: over a network of the two projects alone, under the name
  `<project>-<service>`, its URL in `<PROJECT>_<SERVICE>_URL` when its recipe exports one.
  The bare names (`db`) stay each project's own: joining another project's network by hand
  made `db` answer for two databases. `octopod doctor` says when a container sees one name
  answer for two services on two of its networks.

- The console unregisters a project it cannot read (its folder gone, its `octopod.yaml`
  broken): *Unregister* on its card, two clicks, in place of the disk line and *Destroy…*
  such a project cannot show. The API takes `POST /v1/projects/:name/unregister` for it,
  the same as `DELETE /v1/projects/:name`, and the console's relay passes it.

## [0.8.0] - 2026-10-25

After upgrading, run `octopod edge up` (the edge's page for a name no route takes, and the console's relay for Prune and Destroy), then `octopod up` in each project (its caches move to `.octopod/cache/`, its OIDC provider gets the banner).

### Added

- A project's tests run on the group's shared database: it owns, as many as it makes, the databases named `<project>_…` (`shop_test`, `shop_jobs`) and `test_<project>`, `test_<project>_…` (Django's, parallel runs included), made, used and dropped there, and no other project's. On postgres, its role may create databases, and `<project>_test` is made. Run `octopod up` on the project once to get the grants.

- `octopod disk` says what each project takes: its data, homes, caches, temporary files, images, and the images its rebuilds left nameless; and the machine's build cache. `doctor` warns when a project keeps more than 5 GB it could lose. The console's project page shows each instance's, in all and by service beside its logs (image, data, temporary files, code), with *Prune* (two clicks) and *Destroy…*.
- `octopod prune [project] [service]` empties what may be lost, never the data: the caches and temporary folders, and the leftover images (`--all` for every project, `--build-cache` for the machine's build cache). Recipes and services declare these folders with `caches:` and `temp:`, mounted from `.octopod/cache/` and `.octopod/temp/`: `node-app` keeps npm's cache there, `python-app` uv's and pip's, `php-app` and `php-cli` composer's. The MCP server offers `octopod_prune`.
- `octopod destroy <project> [service]` removes a project's data for good, or one service's: `.octopod/data`, its homes, caches, temporary files, images, volumes and secrets (`--keep-secrets` keeps them); on the group's server, its database is reset. It lists what it would remove and the sizes, and asks; `--yes` answers. The console offers it on a project's page, acting once the project's name is typed; the MCP server does not.

### Changed

- `php-cli` keeps its cache in `.octopod/cache/<service>/cache` instead of `.octopod/data/<service>-cache`: move it, or let it fill again. `up` also removes the images a project's own compose files rebuilt, now nameless, not only a recipe's.
- A name the edge routes nowhere gets octopod's page, not Traefik's bare `404 page not found`: still a 404, saying no route answers it; and for an address of before 0.7.0 (`box.testbox.localhost`) that a registered project had, where it is now (`box.testbox.group-admi.octopod.localhost`). Run `octopod edge up` to get it. docs/PATTERNS.md says what long names ask of an nginx behind the edge (`server_names_hash_bucket_size 128;`).
- The OIDC provider's sign-in and signed-out pages carry a hazard-tape banner, "Development sign-in — not a real identity provider": nobody who lands on them, or sees a screenshot, takes them for a real login. Run `octopod up` on a project to rebuild its provider.

## [0.7.0] - 2026-10-24

After upgrading, every address is under `octopod.localhost` (see **Breaking** below): run `octopod edge up`, then `octopod up` in each project, and update what an app keeps of its own address (`ALLOWED_HOSTS`, CSRF origins, OIDC redirect URIs). `octopod up` once also rebuilds an `oidc` provider (its open admin, its groups) and adds Redis Commander beside a project's redis.

### Changed

- docs/OIDC.md says how an app goes from octopod's provider to the real one in production with no code change: three settings (issuer, client id, secret), endpoints by discovery, the claims the real provider sends — Entra, Google, Keycloak, Authentik and Okta side by side, with what to register before the first deployment.
- **Breaking:** every address is under `octopod.localhost`. A project is at `<project>.octopod.localhost` (`shop.localhost` before), its other services under it (`pma.shop.octopod.localhost`); a grouped project at `<project>.group-<group>.octopod.localhost`; a group's shared services at `<service>.group-<group>.octopod.localhost` (`pma.admi-shared.localhost` before); the machine's pool at `<service>.octopod.localhost`; Traefik's dashboard at `traefik.octopod.localhost`. The old addresses are gone: update what an app keeps of its own (`ALLOWED_HOSTS`, CSRF origins, OIDC redirect URIs; tokens issued before carry the old issuer), then `octopod up` each project. A project without a group may no longer be named `api`, `console`, `group-…` or like a shared service's address (`pma`, `mail`, `id`, `mongo`, `redis`). The console reads every session cookie a request carries: a project, now on its site, cannot lock it out with one of its own.
- The console lists a group's servers on the group's page, in a table of their own with their state, address and logs, no longer in each project's table of containers.
- The OIDC provider's admin opens with no token, and its login form, when shown, comes filled in (`admin` and the admin token): its page goes straight to the users, and its API (`/admin/api/users`) answers without one — a development provider behind the edge, which answers the machine and the project alone. `admin-login: true` on the service asks for the token again. Run `octopod up` on a project with an `oidc` service to rebuild it.

### Added

- `octopod oidc session <user> --url <app sign-in>`: an app signed in as a user of its OIDC provider (or a passing identity, `--claims`), its password never asked — the app's own sign-in followed through the edge, its cookies returned (`--json`, `--cookie-jar` for curl and Playwright); `octopod oidc link` for a browser (single use, 2 minutes); `octopod oidc token` for an API's bearer, without the password grant. The same on `octopod mcp` (`octopod_oidc_session`, `octopod_oidc_token`). The provider takes them with its admin token only, and logs each.
- The OIDC provider keeps groups: a page of the admin and `/admin/api/groups`, each with what it is for, its members and the claims it gives them. A user picks its groups and has its attributes as fields (`email`, `name`…) and rows, no JSON to write; it signs its groups' claims, its attributes, and its groups' names in `groups` (`groups-claim` on the service for another claim). `octopod oidc groups`, `group add|remove`, `user --group g --attr k=v`. A provider's existing users keep their claims; the groups they typed become their groups.
- octopod describes a project for an agent: `octopod help [command]` (and `--help`), one entry per command, held to the commands the CLI answers; `plan` says the names of the variables each service gets and from which service (`DATABASE_URL ← db`), and that a shared service is the group's server and the project's tenancy in it; `status` gives the group's servers their addresses, and its JSON each service's `env` names and each shared one's `url`.
- `octopod oidc users|user|remove [project]`: the users of a project's OIDC provider, its own or its group's, from the command line (`--claims`, `--password`/`--no-password`, `--issuers`, `--json`), for a person or an agent.
- A project's generated passwords are also kept beside its data, in `.octopod/secrets.<project>.json` (0600, git-ignored): a project whose octopod state was lost (another machine, `uninstall --purge`) gets them back instead of new ones its database would refuse. Where the state and the copy differ, the state's are used and `status` and `doctor` say so. A project folder you copy, zip or sync now carries its development passwords.
- A project's shared database keeps its actions: `octopod run db shell|dump|load|reset` in the project acts in the group's server as the project's own user, on its own database (`tenant.env` and `tenant.actions` in `recipe.yaml`), its password through docker's environment. `octopod_run` gets it too. `python-app` with `drivers: [mysql]` has the `mariadb` client, for `manage.py dbshell`.
- `octopod mcp`: an MCP server on stdio for coding agents, on the same operations as the CLI. Eight tools: `octopod_status`, `octopod_logs`, `octopod_plan`, `octopod_exec` (an argv, never a shell string), `octopod_run`, `octopod_up` (a long build answers "still running" and goes on), `octopod_down`, `octopod_restart`; the destructive ones ask for `confirm`, and secrets, shells and the edge are not offered. The project is the one declared in the agent's folder. `octopod setup --mcp` registers it with Claude Code; `version` lists the feature `mcp`.
- An app's icon in the console opens its info page, a phpinfo of what runs in it: for `python-app` its Python, venv, `sys.path`, packages, environment and programs; for `php-app` the real `php -i`; for `node-app` its versions and `npm ls`. It is the recipe's `info` action (`octopod run app info`, `GET /v1/projects/:name/info`), the project's secrets masked. `link:` on a service in `octopod.yaml` leads its icon elsewhere: a path on its route (`/__debug__/`), or a URL.
- A recipe can name an admin octopod runs beside its service when the project names none (`admin:` in `recipe.yaml`): `redis` and `valkey` come with Redis Commander (`<service>-admin`, at `http://redis.<project>.localhost`), so the console's icon of every cache opens its keys. A group's shared Redis gets its own, in the group's stack. Run `octopod up` on a project to add it.

### Fixed

- A project's secrets were written again at each read of it (every `status`, every refresh of the console), racing with an `up` that read them: they are now written only when one is new, and a secret kept is never replaced. The compose file octopod renders, which holds them, is the operator's alone (0600) and written only when it changes.
- The console's table of a project's containers now has the Logs of the group's servers it uses (read in `<group>-shared`); `status` gives each of them its `stack`.
- A database could be locked out by new passwords: a service out of the declaration for one `up` lost its secrets, and a secrets file octopod could not read was taken for none; either way the next `up` made new ones while the data kept the old. A service's secrets are now kept while it is away, a secrets file that cannot be read stops the `up` instead, and octopod's state files are written whole or not at all.

## [0.6.1] - 2026-10-24

### Added

- The `redis-commander` recipe: Redis Commander at `http://redis.<project>.localhost`, a viewer of the project's Redis or Valkey (keys by prefix, their values, a command line); in the console, the cache's icon leads to it.
- The console draws a project as it is made: its apps, each with its address and the icons of its own services it uses. A group is one tile: the servers its projects share in its head, then each project's apps; it opens on a page of the group (`#/g/<group>`), whose Up and Down act on all its projects. A group's shared services (`<group>-shared`) are no longer a tile of their own. A project's page shows its apps, then every container in a table, the group's servers it uses included. `status` gives an app the services it `uses`, an admin the service it is the `admin` of, and the project the group's servers it uses (`shared`, also in `octopod status`); `list` marks a group's shared services with `sharedOf`.

- The console draws a project's known services as small icons of their software (an envelope for mailpit), in their colours (greyed when stopped, a dot when in trouble), on its tile, its instances and its page; a click opens what each serves: the OIDC admin, the mail inbox, and for a database, the admin wired to it (phpMyAdmin, mongo-express), which its icon stands for: the admin has none of its own. Their URLs are no longer listed beside the app's; a tooltip on each says which service, its recipe, its state and what it opens. A recipe names its picture (`icon:`, an SVG of its folder) and where it leads (`link:`); `status` gives each service its `recipe`, `link` and `app`; `GET /v1/recipes/:id/icon` serves the picture.

### Fixed

- The console's page of a project run once no longer shows a stray "null" above it.
- The OIDC provider's admin (`/admin/`) opened on a blank page: the built app failed as it started. Run `octopod up` on a project with an `oidc` service to rebuild it.

## [0.6.0] - 2026-10-24

After upgrading, run `octopod up` once in each project: its routes then answer only your machine and its own containers (until then they keep their old labels), and its containers reach its own hosts. `octopod setup` once too: the user service now retries without limit.

### Added

- The `oidc` recipe: a local OpenID Connect provider, octopod's own (`src/oidc`, no dependency). Any path is an issuer (`http://id.<project>.localhost/<name>`); its login page takes a user name and the claims to sign (`groups`, `email`…); discovery, JWKS, the code flow with PKCE, tokens and userinfo. Apps get `OIDC_ISSUER_BASE`, the same URL for the browser and the app.
- The OIDC provider keeps users: their claims, a password (scrypt) or none, the issuers they may use. An admin at `http://id.<project>.localhost/admin` and its API (`/admin/api/users`) manage them with the service's `admin-token` (`octopod secrets`). The admin is a qdadm app (`oidc-admin/`, built in the recipe's image), signed in with the token. The login page lists them. `password-grant: true` lets a CI trade a user's password for tokens with no browser; `client_credentials` is served too; `open-login: false` keeps the login to the admin's users.
- `{{url}}` in a recipe: a routed service's address at the edge.
- `octopod doctor`: Docker and compose, the platform, the edge, the console, the API, the modes of the state's secret files, and projects whose folder is gone; each problem with the command that puts it right (exit 1 when there is one).
- `octopod uninstall [--purge]`: the user service, every project (its data left in its folder), the edge and the console, the GNOME extension, each said as it goes; the state directory stays unless `--purge`.
- A group's shared services: `shared: true` on a service of a grouped project runs it once for the whole group (`<group>-shared`, up with the first project that uses it, down after the last). `mariadb` and `postgres` give each project its own database and user, walled off; mailpit, phpMyAdmin and the OIDC provider are shared as they are. A recipe says how it is shared in `tenant:`. Each project reaches the shared services over a network of its own, never the group's other projects.
- `shared:` at the top of `octopod.yaml` lists the recipes a project shares with its group (`true`: the databases), and `octopod share` sets it for the whole machine: every project shares them unless it says otherwise (`shared: false` on a service). One shared server per recipe and version (`mariadb-11-4`, `mariadb-10-11`), known in each project by its own name for it; projects without a group share the machine's pool, `default`.
- JSON Schemas of `octopod.yaml` and `recipe.yaml` (`schema/`, in the package too), for an editor's completion: `# yaml-language-server: $schema=…`. A key octopod does not know is refused, as before, and the message now says a newer octopod may know it.
- A project's exposed containers reach the project's own hosts at the URLs a browser uses: `http://api.demo.localhost` (or `:8480`) from inside the project goes through the edge, as it does from the host. The edge is now an alias for each of the project's hosts on its edge network, and listens inside on the port it is published on. Useful for an identity provider's issuer, or an app that calls its own API by its public address.

### Changed

- The README is short now; the documentation is in `docs/`, one subject a file: your project, recipes, sharing servers, OpenID Connect, the console, the commands.
- `recipes --check` holds its rule against installing a project's dependencies to the final stage: an earlier stage builds a tool of the recipe from the Dockerfile's own files, and passes on only its result.
- **Breaking:** a project's routes answer only the host and the project's own containers. A container of another project that sends this project's host to the edge now gets a 403; before, it was served. Run `octopod up` on each project once after upgrading: until then its routes keep answering everyone. Projects that must talk to each other share a network in their compose files (docs/PATTERNS.md), or a group's shared services.
- The console shows a project run more than once as one stacked tile, a dot per instance with its state and `×N`; its page opens on a strip of its instances (state, address, Up/Down), the one shown below marked, instead of cards nested under the first.

### Fixed

- `up` takes away the container of a service the project no longer declares (one made shared, one removed from its files); before, it kept running. Its data stays.
- The user service retries without limit, every 5 seconds: octopod living on a disk mounted after the session starts (an encrypted home folder) no longer leaves it failed after five quick tries. Run `octopod setup` once to rewrite the unit.

## [0.5.1] - 2026-10-23

### Added

- `python-app` takes `drivers: [mysql]`: the image gets a compiler and the MariaDB client's headers, so `uv sync` builds mysqlclient (Django's MariaDB/MySQL driver, which has no Linux wheel). Nothing is added without it.

### Fixed

- `unregister` no longer drops the secrets generated for a project's recipes while its data stays in `.octopod/data`: registered again (a moved folder, for one), the project's database opens with the password it was made with, instead of answering *Access denied*. Without the data folder the secrets go, as before.
- `octopod recipes <dir>` says when the folder is not a project's (no `octopod.yaml`): only the built-in recipes and those of `OCTOPOD_RECIPES` are listed or checked then, not the folder's.

## [0.5.0] - 2026-10-23

After upgrading, run `octopod edge up` once: the console's relay gets its new configuration. Each browser then enrolls once in the console, with `octopod console code`.

### Added

- The console brings a project up or down: a button on each tile, and both on a project's page, for every instance. Down asks for a second click. Its relay lets through these two requests only, from the console's own page (the `X-Octopod-Console` header, which another site cannot send); the console never removes volumes. Run `octopod edge up` once after upgrading, for the relay's new configuration.
- The console shows nothing to a browser that is not enrolled: it opens on a login page, where the code of `octopod console code` (valid 10 minutes, once) is pasted. The browser stays enrolled 30 days, or until *Sign out*; `octopod console revoke` signs every browser out. *Console code* in the Windows tray's and the GNOME extension's menus copies a code to the clipboard. API: `POST /v1/console/code`, `DELETE /v1/console/sessions` on the socket, `POST /v1/console/enroll` and `/signout` through the console.

## [0.4.0] - 2026-10-19

### Added

- The `python-app` recipe: supervisord running the project's programs (`programs:` in `octopod.yaml` — an ASGI/WSGI server on port 8000, workers, tasks) as the project's user, uv in the image, the project's dependencies in its `.venv` (`octopod shell -- uv sync`), first on the PATH. Python 3.13, 3.12 or 3.11; the same optional capabilities as `php-app`.
- The `valkey` recipe: Valkey 8.1, 8.0 or 7.2, providing `redis` like the `redis` recipe, so the apps get `REDIS_URL` from it unchanged.
- `route: false` on a service turns its recipe's route off: a worker that serves nothing over HTTP.

### Fixed

- After a reboot, octopod stayed down: Docker started the console's relay before octopod's service, and created the API's socket folder (`/run/user/<uid>/octopod`) as root; the service failed with EPERM, and so did every `octopod up`, until a `sudo chown`. The relay no longer lets Docker create that folder: it waits, and `octopod serve` starts it once it listens. A folder already made as root is reported with the command to take it back. Run `octopod edge up` (or any `octopod up`) once after upgrading, to apply it to a running edge.
- A folder of the project that its compose file mounts (`./dataset:/data`), missing at the first `octopod up`, was created by Docker as root: the app, running as you, could not write there, nor you remove it. octopod now creates the missing ones as you before `up`, and `status` warns about one root owns. A folder outside the project is left to Docker.
- A recipe whose Dockerfile or build arguments changed (a fix in the Dockerfile, an extension added) was not built again by `octopod up`: compose builds only a missing image, and the container kept the old one. Built images now carry what they were built from, and `up` builds again those that changed, then removes the images they replaced.
- `octopod up` and `octopod edge up` failed with `network … not found` once Docker had lost the edge's or a project's network (a `docker network prune`, a restart of Docker): compose made the network again but started the old containers, which pointed at the old one. They are now made again in that case, and start.

## [0.3.3] - 2026-09-23

### Added

- The API service restarts itself onto the new code when octopod changes on disk — a `git pull`, an upgrade — instead of reading new recipes with old code, which showed every project in error until someone restarted it. Under systemd and the Windows tray only; an `octopod serve` run by hand says to restart it.
- Windows: the `node-app` recipe has dev servers poll for file changes (`CHOKIDAR_USEPOLLING`, `WATCHPACK_POLLING`): Docker Desktop passes no file event from Windows into a container, so they did not reload after an edit. Elsewhere the variables are not set. Recipes can read the host in their `env` (`{{host.os}}`, `{{host.poll}}`), and an env entry rendered empty is left out.
- [docs/WINDOWS.md](docs/WINDOWS.md): octopod on Windows — WSL 2 and Docker Desktop, npm or a clone, the tray, and what differs from Linux: files changed on Windows raise no event in a container (a watcher must poll), `*.localhost` resolves in browsers and `curl` only, line endings, port 80.

## [0.3.2] - 2026-09-23

### Added

- Linux: a GNOME Shell extension, the Windows tray's counterpart — the tako in the top bar, red while the edge runs, grey and asleep when it does not, Docker does not answer or octopod's service does not. Its menu lists the projects with their state and URLs, starts and stops them (`octopod up`/`down`) and the edge, opens a project's folder, the console, Traefik's dashboard and GitHub. It reads the API on its socket and runs the CLI; it supervises nothing. `octopod setup --gnome-extension` installs it, and `setup.sh` does under GNOME (`--no-extension` skips it); it shows after you log out and in again. GNOME Shell 48 to 50.
- The console wears the tray's tako: as its tab's icon (`/favicon.svg`, and `/favicon.ico` for a browser that asks for it on its own) and before its name, grey and asleep when the edge is stopped or octopod does not answer.
- The console has an *Add a project* help, below the projects — the `octopod.yaml`, then `octopod up` — open by itself while there is no project, and a link to octopod's GitHub; its links carry the GitHub and Traefik logos.
- Windows: the tray's menu has *octopod on GitHub*, and its links carry the tako and the Traefik and GitHub logos.

### Changed

- The console says how fresh it is with a refresh icon that turns at each reading, grey when paused and red when octopod does not answer, the time in its tooltip, instead of "updated 4s ago".

### Fixed

- Windows: `setup.ps1` asks a running tray to quit instead of killing it, so no dead icon is left in the notification area.
- Windows: the tray kept its menu's pictures open, and a `git pull` or a new install could not replace them while it ran. It keeps copies and lets the files go.

## [0.3.1] - 2026-09-23

### Added

- Windows: a tray icon — a tako with its hachimaki, red while the edge runs, grey and asleep when it does not or Docker Desktop is off. Its menu lists the projects with their URLs, starts and stops them (`octopod up`/`down`) and the edge, opens Traefik's dashboard and a project's folder, starts Docker Desktop, and can start with Windows. It goes through the CLI; the edge is Docker's, and keeps running when the tray quits. `setup.ps1` adds it to the Start menu and starts it (`-NoTray` does neither).
- Windows: the API and the console. With no unix sockets there, `octopod serve` listens on loopback, on a port kept in `api.json`, and answers only requests that carry the token of that file (`X-Octopod-Token`); the console relay reaches it through `host.docker.internal` and adds the token. The tray runs `octopod serve`, starts it again if it ends, and has an *octopod console* entry.

### Changed

- The console shows the projects as a gallery — each at a glance: its state, services running, warnings, routes, tags — and each opens on a page of its own (`#/p/<project>`, one per instance) with its services, programs, warnings and logs. The gallery takes the whole screen, in the colours of VS Code's Light and Dark Modern themes. The header gives octopod's version.

## [0.3.0] - 2026-09-23

### Added

- Windows: `setup.ps1` sets octopod up from a clone in PowerShell — the `octopod` command on the PATH, Docker checked, the edge started. There is no user service there: the API (`octopod serve`) and the console, which reads it through a unix socket, are not available on Windows yet.
- Projects can declare a `group` and `tags` in `octopod.yaml`. The console groups projects by group and filters on `group:x` or `tag:y`; `octopod list --group x --tag y` and `GET /v1/projects?group=&tag=` list them.
- The `php-app` recipe: PHP-FPM and nginx in one container run by supervisord, the project mounted at `/app` and its docroot (`public` by default) served at `http://<project>.localhost`. The PHP version (`8.4` by default, down to `8.1`; older PHP images sit on a Debian out of support, whose packages no longer install) and the extensions (`intl`, `pdo_mysql`, `redis`…) are parameters; composer is in the image; `DATABASE_URL` comes from a database recipe. A project that needs more copies it into `.octopod/recipes/` and adapts its Dockerfile.
- A shell like a machine's: in `node-app`, `php-app` and `php-cli`, the prompt says where you are (`<user>@<project>:<service>`, red as root), with a history that lasts and `ll`/`la`; your `~/.bashrc` comes after. `home: true` on a service keeps its user's home — history, caches, tools' settings — in `.octopod/home/<service>`, or `home: <folder>` in a folder of the project. `workdir: /my-app` mounts the project there instead of `/app`.
- Actions: `octopod run db dump > dump.sql`, `octopod run db load dump.sql`, `octopod run db shell`, `octopod run db reset` — what each Makefile's db-sh, db-dump and db-load repeat. `mariadb`, `postgres` and `mongodb` have them; a recipe declares its own (`actions:`), and a project adds some per service in `octopod.yaml`. Credentials are read in the container, never on the host's command line; `load` and `reset` ask first (`--yes`). The API runs them with files: `POST /v1/projects/:name/run`, `GET /v1/projects/:name/actions`.
- Service recipes: `redis`, `memcached`, `mongodb`, `mailpit`, `phpmyadmin` and `mongo-express`. Each is reached inside the project by its service name and hands its address to the apps that require it: `php-app` and `node-app` get `REDIS_URL`, `MEMCACHED_URL`, `MONGODB_URL` and `MAILER_DSN`/`SMTP_URL` when the project has such a service, as they get `DATABASE_URL`. The admins are routed under the project (`mail.`, `pma.`, `mongo.<project>.localhost`), phpMyAdmin logged in to the project's MariaDB, mongo-express connected to its MongoDB. None runs as root; what they keep in `.octopod/data` is the operator's.
- `mariadb`, `redis` and `mongodb` take a `version` among the releases they list (`mariadb`: 11.8, 11.4, 10.11, 10.6; `redis`: 8.0, 7.4, 7.2, 6.2; `mongodb`: 8.0, 7.0, 6.0, 5.0). MariaDB also provides `mysql`, with its address and credentials, for an admin.
- Tools: a recipe with `tool: true` makes a service run on demand only — built by `up`, never started, never routed; `octopod shell <project> <tool> -- <command…>` runs it in a one-off container, and `status` shows it as a `tool`. The `php-cli` recipe is one: PHP and composer for the project's tools (phpstan, php-cs-fixer…), as the project's user, its cache kept in `.octopod/data`.
- Programs: a service made of a recipe that runs supervisord (`php-app`) takes `programs:` in `octopod.yaml` — workers started with the container and started again whenever they end, or tasks (`autostart: false`) started by hand. `octopod ps` lists them with their state, `octopod program start|stop|restart <service>/<program>` acts on one; the API has `GET /v1/projects/:name/programs` and `POST /v1/projects/:name/program`. A recipe declares its supervisor with `supervisor: { config, programs }`.
- `supervisor_d:` on a supervised service mounts a folder of the project's own supervisord files, read-only; `octopod program reload <service>` applies a change to them without recreating the container.
- `octopod status` warns about each service whose main process runs as root, read from the running process itself: what it writes in the project would be root's.
- `octopod recipes --check [dir]` reads each recipe's Dockerfile against octopod's rules — `FROM ${BASE_IMAGE}`, nothing copied from the build context, no `VOLUME`, no project dependencies, not `USER root` — and exits 1 on a problem.
- Recipe images may install system packages and language extensions; never a project's dependencies (`npm install`, `composer install`…), which stay the project's.
- Recipes can take a version: their image may name an enum param (`php:{{params.php}}-fpm`), so a project picks among the versions the recipe lists. Recipes can also pass their params to the build (`buildArgs`), never their secrets. A `set` param takes several of the values a recipe lists (`extensions: [intl, gd]`).

### Fixed

- Windows: docker got too little of octopod's environment to find its plugins, so `docker compose` was missing and `octopod setup` refused to go on. Variables are now matched whatever their case (`Path`), and the few docker needs there (`ProgramFiles`, `USERPROFILE`…) are passed.
- Windows: the console relay restarted in a loop — without an operator's uid it ran as root, and nginx could not chown its temp folders with no capability. It now runs as the image's own nginx user there.
- Windows: the console and the dashboard stayed at 404 after the edge was first started. Docker Desktop passes no file events through a bind mount, so Traefik never saw the middleware that lets the host in; the edge is restarted when that middleware changes.
- A clone on Windows (git's `core.autocrlf`) got the recipes with CRLF line endings, which heredocs and configs would carry into Linux images, and `octopod recipes --check` found "no FROM" in them. `.gitattributes` now keeps LF; the check reads a CRLF Dockerfile, as written on Windows, as well.
- `octopod unregister` without `--json` failed once it had unregistered (`p.routes is not iterable`): it now says what it did.
- Installing from the repository (`npm install github:quazardous/octopod#<tag>`) gave an `octopod` that could not start: `dist/` was not built. It is now, by a `prepare` script. npm is still the way to install a release (`npm i -g @quazardous/octopod`; `octopod` alone, without the scope, is another package).
- `octopod exec` into a service restarting in a loop falls back to a one-off container with newer Docker versions too, which say `cannot exec in a stopped state`.
- A project that cannot be read (a broken `octopod.yaml`, a recipe that does not load) no longer breaks the whole list, nor the console: it is listed with its `problem`, and the others as usual.

## [0.2.0] - 2026-09-22

### Added

- `octopod secrets <project> --json` and `GET /v1/projects/:name/secrets`: the values of the secrets octopod generated for a project's recipes, of every running instance (or of one, with `--instance`), for a client to mask them — a chat bridge, for instance, before anything leaves the machine. Without `--json`, only their names. The console's relay refuses the route: the console never needs them.
- `octopod version --json` lists `features`: what this octopod adds to contract 1 (`secrets`). A client checks for the feature it needs, since an older octopod speaks contract 1 too without it.
- On the npm registry: `npm i -g @quazardous/octopod`. A version tag publishes it from CI through npm's trusted publishing — no token anywhere, and npm records where the package came from. The package ships built (`dist/`), and the command runs it.

### Changed

- `octopod up` in a folder whose `octopod.yaml` was never registered registers it first, and says so: a freshly cloned project starts with one command. A name already registered from another folder is still refused, and `octopod up <name>` still only starts a registered project.

## [0.1.0] - 2026-09-22

The first preview: tested on Linux with Docker.

### Added

- A shared Traefik for the machine, on loopback, that only routes containers octopod labelled — including when other projects run their own Traefik next to it.
- Projects declare what to expose in `octopod.yaml`; octopod generates the labels and networks, and serves each at `http://<project>.localhost` or a host under it.
- Each project on its own edge network: projects cannot reach each other.
- `octopod` CLI and a JSON API over a unix socket: register, up, down, status, logs, edge.
- Installable without a clone, from a release's source archive: `npm i -g https://github.com/quazardous/octopod/archive/refs/tags/v0.1.0.tar.gz`, then `octopod setup` — Docker checked, the API as a systemd user service, the edge started. `setup.sh` does the same from a clone. (`npm i -g github:…` fails: npm's global install from git does not complete.)
- `octopod shell [project] [service]`: a shell in a running service, as its own user in its working directory — or as root with `--root`, with no sudo in the image; `-- command…` runs a command instead; `--oneshot` opens a fresh container of a service that is not running.
- `octopod version` (`--json`: `{ version, contract }`) and `GET /v1/version`, so a client can require a minimum version; docs/CONTRACT.md lists what clients may rely on.
- A read-only web console at `http://octopod.localhost`: every project and instance, the state of its services, their URLs, warnings and logs, with a link to Traefik's dashboard. `setup.sh` runs the API as a systemd user service for it.

### Fixed

- A service made of recipes starts once the services that provide what it requires are ready: healthy when they have a health check, started otherwise (`depends_on`). An app no longer starts before its database and fails on a refused connection. `octopod plan` shows what each service waits for.

- octopod closes the input of every docker command it runs: a question from compose (recreate a volume, a network?) gets an end of input at once, instead of hanging the command until its timeout.

- Several octopod edges on one machine (the default one, a test run, another `OCTOPOD_INSTANCE`) no longer adopt each other's containers: each only considers `octopod.edge=<its instance>`. Before, their routers of the same name collided and Traefik dropped them — the dashboard answered 404. Projects brought up before this change need `octopod up` again, to carry the new label.
- After a restart, the edge reconnects to every instance of a project, not only the first.

### Security

- Traefik's dashboard and the console answer only from the host: a project's containers, which reach the edge over their edge network, get a 403.
- `octopod` and `traefik` can no longer be project names: they are the edge's own hosts.

[Unreleased]: https://github.com/quazardous/octopod/compare/v0.15.0...HEAD
[0.15.0]: https://github.com/quazardous/octopod/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/quazardous/octopod/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/quazardous/octopod/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/quazardous/octopod/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/quazardous/octopod/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/quazardous/octopod/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/quazardous/octopod/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/quazardous/octopod/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/quazardous/octopod/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/quazardous/octopod/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/quazardous/octopod/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/quazardous/octopod/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/quazardous/octopod/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/quazardous/octopod/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/quazardous/octopod/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/quazardous/octopod/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/quazardous/octopod/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/quazardous/octopod/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/quazardous/octopod/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/quazardous/octopod/releases/tag/v0.1.0
