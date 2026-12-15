import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const PLUGIN_ITEMS = [
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'hooks.json',
  'README.md',
  'hooks',
  'schemas',
  'skills',
  'server',
  'ui',
];

function parseArgs(argv) {
  let mode = 'copy';
  let dryRun = false;
  let uninstall = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--uninstall') uninstall = true;
    else if (arg === '--mode' && argv[i + 1]) mode = argv[++i];
    else if (arg.startsWith('--mode=')) mode = arg.slice(7);
  }
  if (mode !== 'copy' && mode !== 'link') {
    throw new Error(`Invalid --mode "${mode}". Expected "copy" or "link".`);
  }
  return { mode, dryRun, uninstall };
}

function collectFiles(srcPath, baseRel = '') {
  const results = [];
  const stat = fs.statSync(srcPath);
  if (stat.isFile()) {
    results.push(baseRel || path.basename(srcPath));
    return results;
  }
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(srcPath)) {
      const childAbs = path.join(srcPath, entry);
      const childRel = path.join(baseRel, entry);
      results.push(...collectFiles(childAbs, childRel));
    }
  }
  return results;
}

function main() {
  const { mode, dryRun, uninstall } = parseArgs(process.argv.slice(2));
  const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-orchestrator');

  if (uninstall) {
    if (dryRun) {
      console.log(`[dry-run] Would remove plugin directory: ${targetDir}`);
      return;
    }
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      console.log(`Removed plugin directory: ${targetDir}`);
    } else {
      console.log(`Plugin directory not found (nothing to remove): ${targetDir}`);
    }
    return;
  }

  const fileList = [];
  for (const item of PLUGIN_ITEMS) {
    const abs = path.join(PROJECT_ROOT, item);
    if (fs.existsSync(abs)) {
      fileList.push(...collectFiles(abs, item));
    }
  }

  if (dryRun) {
    console.log(`[dry-run] Mode: ${mode}`);
    console.log(`[dry-run] Target: ${targetDir}`);
    console.log(`[dry-run] Files (${fileList.length}):`);
    for (const rel of fileList) {
      console.log(`  - ${rel}`);
    }
    return;
  }

  if (mode === 'link') {
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(PROJECT_ROOT, targetDir, linkType);
    console.log(`Linked (${linkType}) ${PROJECT_ROOT} -> ${targetDir}`);
  } else {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const item of PLUGIN_ITEMS) {
      const src = path.join(PROJECT_ROOT, item);
      const dst = path.join(targetDir, item);
      if (fs.existsSync(src)) {
        fs.cpSync(src, dst, { recursive: true, force: true });
      }
    }
    console.log(`Copied ${fileList.length} files to ${targetDir}`);
  }

  console.log('\nNext steps in Antigravity:');
  console.log('1. Open Customizations -> Plugins and verify "Codex Orchestrator" is enabled.');
  console.log('2. Invoke explicitly in chat with /codex-orchestrator.');
}

main();
