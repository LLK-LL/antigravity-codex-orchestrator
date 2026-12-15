/**
 * Dual-pool (total + write) FIFO scheduler with DAG dependency checks,
 * cascading dependency skip, and staggered process launch support.
 */
export class JobScheduler {
  constructor({
    maxConcurrency = 8,
    maxWriteConcurrency = 4,
    maxQueueSize = 32,
    spawnStaggerMs = 200,
  } = {}) {
    this.maxConcurrency = maxConcurrency > 0 ? maxConcurrency : 8;
    this.maxWriteConcurrency = maxWriteConcurrency > 0 ? maxWriteConcurrency : 4;
    this.maxQueueSize = maxQueueSize > 0 ? maxQueueSize : 32;
    this.spawnStaggerMs = spawnStaggerMs >= 0 ? spawnStaggerMs : 200;

    this.activeTotal = 0;
    this.activeWrite = 0;
    this.queue = [];
    this.lastSpawnAtMs = 0;
    this._drainTimer = null;
    this._drainScheduled = false;
  }

  getStats() {
    return {
      active_total: this.activeTotal,
      active_write: this.activeWrite,
      active_read: Math.max(0, this.activeTotal - this.activeWrite),
      queued_count: this.queue.length,
      max_concurrency: this.maxConcurrency,
      max_write_concurrency: this.maxWriteConcurrency,
      max_queue_size: this.maxQueueSize,
    };
  }

  canAccept(count = 1) {
    return this.activeTotal + this.queue.length + count <= this.maxQueueSize;
  }

  canStartImmediately({ isWrite = true } = {}) {
    if (this.activeTotal >= this.maxConcurrency) return false;
    if (isWrite && this.activeWrite >= this.maxWriteConcurrency) return false;
    return true;
  }

  enqueue(entry) {
    if (!this.canAccept(1)) {
      throw new Error(
        `Queue capacity (${this.maxQueueSize}) exceeded (active=${this.activeTotal}, queued=${this.queue.length}). Wait or cancel running jobs first.`,
      );
    }
    this.queue.push({
      enqueuedAtMs: Date.now(),
      ...entry,
    });
    this.scheduleDrain();
  }

  removeQueued(jobId) {
    const idx = this.queue.findIndex((item) => item.jobId === jobId);
    if (idx === -1) return null;
    const [removed] = this.queue.splice(idx, 1);
    return removed;
  }

  scheduleDrain(delayMs = 0) {
    if (delayMs > 0) {
      if (this._drainTimer) return;
      this._drainTimer = setTimeout(() => {
        this._drainTimer = null;
        this.drain();
      }, delayMs);
      this._drainTimer.unref();
      return;
    }

    if (this._drainScheduled) return;
    this._drainScheduled = true;
    queueMicrotask(() => {
      this._drainScheduled = false;
      this.drain();
    });
  }

  _cascadeDependencySkips() {
    let skippedAny = true;
    while (skippedAny) {
      skippedAny = false;
      for (let i = 0; i < this.queue.length; i += 1) {
        const entry = this.queue[i];
        const depState = typeof entry.checkDependencies === 'function' ? entry.checkDependencies() : 'ready';
        if (depState && depState.status === 'failed') {
          this.queue.splice(i, 1);
          skippedAny = true;
          try {
            entry.skipCallback?.(depState.reason || 'Upstream dependency failed.');
          } catch {
            // ignore callback errors
          }
          break;
        }
      }
    }
  }

  drain() {
    this._cascadeDependencySkips();

    if (this.queue.length === 0) return;

    const readyIdx = this.queue.findIndex((entry) => {
      if (this.activeTotal >= this.maxConcurrency) return false;
      if (entry.isWrite && this.activeWrite >= this.maxWriteConcurrency) return false;
      const depState = typeof entry.checkDependencies === 'function' ? entry.checkDependencies() : 'ready';
      const status = typeof depState === 'string' ? depState : depState?.status;
      return status === 'ready';
    });

    if (readyIdx === -1) return;

    if (this.spawnStaggerMs > 0 && this.lastSpawnAtMs > 0) {
      const elapsed = Date.now() - this.lastSpawnAtMs;
      if (elapsed < this.spawnStaggerMs) {
        this.scheduleDrain(this.spawnStaggerMs - elapsed);
        return;
      }
    }

    const [entry] = this.queue.splice(readyIdx, 1);
    this.activeTotal += 1;
    if (entry.isWrite) {
      this.activeWrite += 1;
    }
    this.lastSpawnAtMs = Date.now();

    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      this.activeTotal = Math.max(0, this.activeTotal - 1);
      if (entry.isWrite) {
        this.activeWrite = Math.max(0, this.activeWrite - 1);
      }
      this.scheduleDrain();
    };

    Promise.resolve()
      .then(() => entry.startCallback(releaseSlot))
      .catch(() => {
        // Job completion/error handling is managed inside startCallback
      })
      .finally(() => {
        releaseSlot();
      });

    if (this.queue.length > 0 && this.activeTotal < this.maxConcurrency) {
      this.scheduleDrain(this.spawnStaggerMs > 0 ? this.spawnStaggerMs : 0);
    }
  }
}
