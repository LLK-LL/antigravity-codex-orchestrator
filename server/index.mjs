import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from './mcp-protocol.mjs';
import { JobManager } from './job-manager.mjs';
import { INSPECTOR_APP_URI, registerCodexTools } from './tools.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function resolveInspectorHtmlPath() {
  const override = process.env.CODEX_UI_HTML_PATH;
  if (override && fs.existsSync(override)) {
    return override;
  }
  return path.join(PLUGIN_ROOT, 'ui', 'inspector.html');
}

const server = new McpServer({
  name: 'codex-orchestrator',
  version: '0.6.0',
});

const jobManager = new JobManager({
  getHostWorkspaceRoot: () => server.getHostWorkspaceRoot(),
});
registerCodexTools(server, jobManager);

const ARTIFACT_FILE_MAP = {
  'trace.md': 'text/markdown',
  'handback.json': 'application/json',
  'changes.patch': 'text/x-diff',
  'prompt.md': 'text/markdown',
  'timeline.jsonl': 'application/x-ndjson',
  'raw_events.jsonl': 'application/x-ndjson',
  'stderr.log': 'text/plain',
};

server.setResourceHandlers({
  list: async () => {
    const runs = jobManager.traceStore.listHistory({ limit: 20 });
    const resources = [
      {
        uri: INSPECTOR_APP_URI,
        name: 'Codex Trace Inspector UI',
        description: 'Interactive live conversation & thinking inspector for Codex Orchestrator subagents.',
        mimeType: 'text/html;profile=mcp-app',
        _meta: { ui: { prefersBorder: false } },
      },
      {
        uri: 'codex://runs',
        name: 'Recent Codex Runs',
        description: 'JSON index of recent Codex Orchestrator runs.',
        mimeType: 'application/json',
      },
    ];
    for (const run of runs) {
      resources.push({
        uri: `codex://runs/${run.job_id}/trace.md`,
        name: `${run.job_id} Trace Audit`,
        description: `Markdown execution trace for ${run.job_id} (${run.status})`,
        mimeType: 'text/markdown',
      });
    }
    return resources;
  },
  read: async (uri) => {
    if (uri === INSPECTOR_APP_URI) {
      const htmlPath = resolveInspectorHtmlPath();
      if (!fs.existsSync(htmlPath)) {
        throw new Error(`Inspector UI HTML not found: ${htmlPath}`);
      }
      return [
        {
          uri,
          mimeType: 'text/html;profile=mcp-app',
          text: fs.readFileSync(htmlPath, 'utf8'),
          _meta: { ui: { prefersBorder: false } },
        },
      ];
    }

    if (uri === 'codex://runs') {
      const runs = jobManager.traceStore.listHistory({ limit: 50 });
      return [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(runs, null, 2),
        },
      ];
    }

    const match = typeof uri === 'string' && uri.match(/^codex:\/\/runs\/([^/]+)\/([^/]+)$/);
    if (!match) {
      throw new Error(`Unsupported resource URI: ${uri}`);
    }
    const [, jobId, artifactName] = match;
    const mimeType = ARTIFACT_FILE_MAP[artifactName];
    if (!mimeType) {
      throw new Error(`Unsupported run artifact: ${artifactName}`);
    }

    const runDir = jobManager.traceStore.resolveRunDir(jobId);
    if (!runDir) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    const targetPath = path.join(runDir, artifactName);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Artifact not found: ${targetPath}`);
    }

    return [
      {
        uri,
        mimeType,
        text: fs.readFileSync(targetPath, 'utf8'),
      },
    ];
  },
});

server.start();
const shutdown = () => {
  jobManager.close();
};
process.stdin.on('end', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stderr.write('[codex-orchestrator] MCP server started on stdio.\n');
