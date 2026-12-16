export const VALID_ROLES = ['explorer', 'auditor', 'worker', 'reviewer', 'verifier'];

export const ROLE_PRESETS = {
  explorer: {
    name: 'explorer',
    readOnly: true,
    autoWorktree: false,
    mutatesSource: false,
    defaultSandbox: 'read-only',
    forceInheritWorkspace: true,
    defaultEffortKey: 'explorerEffort',
    defaultEffort: 'medium',
    preferFastModel: true,
    defaultOwnedPaths: [],
    description: 'Read-only codebase reconnaissance, architecture mapping, and symbol tracing.',
  },
  auditor: {
    name: 'auditor',
    readOnly: true,
    autoWorktree: false,
    mutatesSource: false,
    defaultSandbox: 'read-only',
    forceInheritWorkspace: true,
    defaultEffortKey: null,
    defaultEffort: 'high',
    preferFastModel: false,
    defaultOwnedPaths: [],
    description: 'Read-only deep subsystem audit or competing-hypothesis root-cause investigation.',
  },
  worker: {
    name: 'worker',
    readOnly: false,
    autoWorktree: true,
    mutatesSource: true,
    defaultSandbox: 'workspace-write',
    forceInheritWorkspace: false,
    defaultEffortKey: null,
    defaultEffort: null,
    preferFastModel: false,
    defaultOwnedPaths: null,
    description: 'Scoped code implementer with owned_paths/readonly_paths enforcement.',
  },
  reviewer: {
    name: 'reviewer',
    readOnly: true,
    autoWorktree: false,
    mutatesSource: false,
    defaultSandbox: 'read-only',
    forceInheritWorkspace: true,
    defaultEffortKey: null,
    defaultEffort: 'high',
    preferFastModel: false,
    defaultOwnedPaths: [],
    description: 'Read-only adversarial code reviewer looking for regressions and edge cases.',
  },
  verifier: {
    name: 'verifier',
    readOnly: false,
    autoWorktree: false,
    mutatesSource: false,
    defaultSandbox: 'workspace-write',
    forceInheritWorkspace: false,
    defaultEffortKey: 'verifierEffort',
    defaultEffort: 'medium',
    preferFastModel: true,
    defaultOwnedPaths: [],
    description: 'Build/test/lint verifier that executes checks without modifying source files.',
  },
};

/**
 * Resolve effective sandbox, workspace_mode, reasoning_effort, model, provider,
 * owned_paths, and readonly_paths for a given role preset and explicit overrides.
 */
export function resolveRoleConfig(
  role,
  params = {},
  config = {},
  { isParallelWriteBatch = false, preferWorktree = false, isGitRepo = false } = {},
) {
  const rawRole = role === undefined || role === null || String(role).trim() === ''
    ? 'worker'
    : String(role).trim().toLowerCase();

  const preset = ROLE_PRESETS[rawRole];
  if (!preset) {
    throw new Error(`Invalid role "${role}". Expected one of: ${VALID_ROLES.join(', ')}.`);
  }

  const sandbox = params.sandbox || preset.defaultSandbox || config.defaultSandbox || 'workspace-write';
  const isReadOnlySandbox = sandbox === 'read-only';

  let workspace_mode;
  if (preset.forceInheritWorkspace || isReadOnlySandbox) {
    workspace_mode = 'inherit';
  } else if (params.workspace_mode) {
    workspace_mode = params.workspace_mode;
  } else if (preset.autoWorktree !== false && isGitRepo && (isParallelWriteBatch || preferWorktree)) {
    workspace_mode = 'worktree';
  } else {
    workspace_mode = 'inherit';
  }

  let reasoning_effort = params.reasoning_effort;
  if (!reasoning_effort) {
    if (preset.defaultEffortKey && config[preset.defaultEffortKey]) {
      reasoning_effort = config[preset.defaultEffortKey];
    } else if (preset.defaultEffort) {
      reasoning_effort = preset.defaultEffort;
    }
  }

  const model =
    params.model ||
    (preset.preferFastModel && config.fastModel ? config.fastModel : config.defaultModel) ||
    undefined;

  const provider =
    params.provider ||
    (preset.preferFastModel && config.fastProvider ? config.fastProvider : config.defaultProvider) ||
    undefined;

  const owned_paths = Array.isArray(params.owned_paths)
    ? [...params.owned_paths]
    : Array.isArray(preset.defaultOwnedPaths)
      ? [...preset.defaultOwnedPaths]
      : null;

  const readonly_paths = Array.isArray(params.readonly_paths) ? [...params.readonly_paths] : [];

  return {
    role: preset.name,
    preset,
    sandbox,
    workspace_mode,
    reasoning_effort: reasoning_effort || undefined,
    model,
    provider,
    owned_paths,
    readonly_paths,
  };
}
