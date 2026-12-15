/**
 * Abstract Backend interface for Codex CLI execution.
 * V1 uses ExecBackend (`codex exec / resume / fork / review`).
 * V2 reserves AppServerBackend (`codex app-server` JSON-RPC).
 */
export class CodexBackend {
  startRun(_spec, _callbacks) {
    throw new Error('startRun() not implemented');
  }

  startContinue(_spec, _callbacks) {
    throw new Error('startContinue() not implemented');
  }

  startFork(_spec, _callbacks) {
    throw new Error('startFork() not implemented');
  }

  startReview(_spec, _callbacks) {
    throw new Error('startReview() not implemented');
  }
}
