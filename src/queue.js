import { logger } from "./logger.js";

export class JobQueue {
  constructor(concurrency = 2, handler) {
    this.concurrency = Math.max(1, concurrency);
    this.handler = handler;
    this.pending = [];
    this.activeCount = 0;
  }

  enqueue(job) {
    this.pending.push(job);
    this.drain();
  }

  stats() {
    return { active: this.activeCount, queued: this.pending.length };
  }

  drain() {
    while (this.activeCount < this.concurrency && this.pending.length > 0) {
      const job = this.pending.shift();
      this.activeCount += 1;
      Promise.resolve()
        .then(() => this.handler(job))
        .catch((err) => {
          logger.error("Unhandled job error", { jobId: job.jobId, error: err.message });
        })
        .finally(() => {
          this.activeCount -= 1;
          this.drain();
        });
    }
  }
}
