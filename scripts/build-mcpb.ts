/**
 * Builds the one-click Claude Desktop extension: build/saga-mcp-<version>.mcpb
 *
 *   npm run build:mcpb
 *
 * The bundle holds the compiled server, its production dependencies (pure JavaScript, so a bundle built on any
 * OS runs on Windows), a manifest with the settings form Claude Desktop shows on install, and the docs.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'build');
const stage = path.join(out, 'mcpb');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const run = (cmd: string, args: string[], cwd = root) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });

async function toolList() {
  // Listing tools needs no database; the values below are placeholders.
  const cfg = loadConfig({ SAGA_FB_PASSWORD: 'x', SAGA_DB: 'C:\\SAGA C.3.0\\0001\\cont_baza.fdb', SAGA_MCP_ENABLE_WRITES: '1' } as any, []);
  const server = buildServer(cfg);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'build', version: '0' });
  await client.connect(ct);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => {
    const desc = t.description ?? '';
    const write = t.annotations?.readOnlyHint === false || /^EXPERIMENTAL/.test(desc);
    const first = desc.replace(/^EXPERIMENTAL\.\s*/, '').split(/(?<=\.)\s(?=[A-Z])/)[0];
    return { name: t.name, description: write ? `[Only when writing is enabled] ${first}` : first };
  });
}

async function main() {
  run('npm', ['run', 'build']);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.join(stage, 'server'), { recursive: true });
  fs.cpSync(path.join(root, 'dist'), path.join(stage, 'server'), { recursive: true });
  for (const f of ['LICENSE', 'NOTICE', 'README.md', 'README.ro.md', 'package-lock.json']) fs.copyFileSync(path.join(root, f), path.join(stage, f));
  fs.copyFileSync(path.join(root, 'mcpb', 'icon.png'), path.join(stage, 'icon.png'));
  const { devDependencies, scripts, files, ...runtimePkg } = pkg;
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n');
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);

  const manifest = {
    $schema: 'https://raw.githubusercontent.com/anthropics/mcpb/main/schemas/mcpb-manifest-latest.schema.json',
    manifest_version: '0.3',
    name: 'saga-mcp',
    display_name: 'SAGA C. (contabilitate)',
    version: pkg.version,
    description: 'Read your SAGA C. accounting firms from Claude: balances, ledgers, partners, invoices, stock, VAT. Read-only unless you enable writing.',
    long_description:
      'Unofficial, free and open-source. Connects Claude to the Firebird databases of SAGA C. (Romanian accounting software) on this ' +
      'computer or your network. Read-only by default. Optional EXPERIMENTAL writing (partners, invoices, payments) runs a preview ' +
      'first, refuses while SAGA is open, and takes a full backup before every save. Not affiliated with SAGA Software S.R.L. ' +
      'Neoficial, gratuit și open-source: Claude citește firmele din SAGA C.; scrierea este opțională și experimentală.',
    author: { name: 'saga-mcp contributors', url: pkg.homepage },
    repository: { type: 'git', url: pkg.repository.url.replace(/^git\+/, '') },
    homepage: pkg.homepage,
    support: pkg.bugs.url,
    icon: 'icon.png',
    license: 'Apache-2.0',
    keywords: ['saga', 'contabilitate', 'accounting', 'romania', 'firebird', 'tva', 'saft'],
    server: {
      type: 'node',
      entry_point: 'server/index.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/index.js'],
        env: {
          SAGA_ROOT: '${user_config.saga_root}',
          SAGA_FB_PASSWORD: '${user_config.fb_password}',
          SAGA_FB_USER: '${user_config.fb_user}',
          SAGA_FB_HOST: '${user_config.fb_host}',
          SAGA_FB_PORT: '${user_config.fb_port}',
          SAGA_MCP_ENABLE_WRITES: '${user_config.enable_writes}',
        },
      },
    },
    tools: await toolList(),
    compatibility: { platforms: ['win32', 'darwin', 'linux'], runtimes: { node: '>=20.0.0' } },
    user_config: {
      saga_root: {
        type: 'directory',
        title: 'Folderul SAGA / SAGA folder',
        description: 'Folderul în care e instalat SAGA, cu câte un subfolder pe firmă (de ex. C:\\SAGA C.3.0). / The SAGA install folder.',
        required: true,
        default: 'C:\\SAGA C.3.0',
      },
      fb_password: {
        type: 'string',
        title: 'Parola Firebird / Firebird password',
        description: 'Parola utilizatorului de mai jos, setată la instalarea SAGA (implicit Firebird: masterkey). / Password of the user below.',
        required: true,
        sensitive: true,
      },
      fb_user: {
        type: 'string',
        title: 'Utilizator Firebird / Firebird user',
        description: 'SYSDBA, sau un utilizator doar-citire creat cu scripts/readonly-user.sql. / SYSDBA or a read-only user.',
        required: false,
        default: 'SYSDBA',
      },
      fb_host: {
        type: 'string',
        title: 'Calculatorul cu baza SAGA / Database computer',
        description: '127.0.0.1 dacă SAGA e pe acest calculator; altfel numele sau IP-ul serverului. / 127.0.0.1 if SAGA runs here.',
        required: false,
        default: '127.0.0.1',
      },
      fb_port: {
        type: 'number',
        title: 'Port Firebird',
        description: 'De obicei 3050. / Usually 3050.',
        required: false,
        default: 3050,
        min: 1,
        max: 65535,
      },
      enable_writes: {
        type: 'boolean',
        title: 'Permite scrierea (EXPERIMENTAL) / Allow writing',
        description:
          'Oprit = doar citire. Pornit = Claude poate crea parteneri, facturi și plăți, întâi ca previzualizare, cu backup înainte de salvare. ' +
          '/ Off = read-only. On = experimental writes with preview and backup.',
        required: false,
        default: false,
      },
    },
  };
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(stage, '.mcpbignore'), 'package-lock.json\n');

  const file = path.join(out, `saga-mcp-${pkg.version}.mcpb`);
  run('npx', ['-y', '@anthropic-ai/mcpb@2', 'validate', path.join(stage, 'manifest.json')]);
  run('npx', ['-y', '@anthropic-ai/mcpb@2', 'pack', stage, file]);
  console.log(`\nBuilt ${path.relative(root, file)}`);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
