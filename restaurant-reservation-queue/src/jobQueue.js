'use strict';

/**
 * Capped exponential backoff with jitter:
 * attempt 1 -> 1000ms + jitter, attempt 2 -> 2000ms + jitter, attempt 3 -> 4000ms + jitter (cap 30s)
 */
function computeBackoffDelayMs(attempt, randomFn = Math.random) {
  const safeAttempt = Math.max(1, Number(attempt) || 1);
  const baseMs = Math.min(30000, 1000 * Math.pow(2, safeAttempt - 1));
  const jitterMs = Math.floor(randomFn() * 250);
  return baseMs + jitterMs;
}

function userFacingMessageForStatus(job) {
  switch (job.status) {
    case 'QUEUED':
      return 'Reservation cancelled and table released. Finalizing your receipt and notifying waitlisted guests...';
    case 'PROCESSING':
      return 'Processing cancellation billing receipt and matching waitlist parties...';
    case 'RETRY_SCHEDULED':
      return 'Reservation is cancelled. Experiencing a temporary delay with our notification/billing provider; retrying automatically...';
    case 'COMPLETED':
      return 'Cancellation finalized. Receipt delivered and waitlist updated.';
    case 'DEAD_LETTERED':
      return 'Your reservation is cancelled and your table is released. Receipt processing has been escalated for manual staff review.';
    default:
      return 'Processing reservation update...';
  }
}

class BackgroundJobQueue {
  constructor(options = {}) {
    this.now = options.now || (() => Date.now());
    this.randomFn = options.randomFn || Math.random;
    this.handlers = new Map();
    this.jobsById = new Map();
    this.jobIdByIdempotencyKey = new Map();
    this.pendingQueue = []; // Array of jobIds
    this.deadLetterQueue = []; // Array of jobIds
    this.seq = 0;
  }

  registerHandler(jobType, handlerFn) {
    this.handlers.set(jobType, handlerFn);
  }

  /**
   * Idempotent enqueue: re-submitting the same idempotencyKey returns the existing job.
   */
  enqueue({ idempotencyKey, type, payload, maxAttempts = 4 }) {
    if (idempotencyKey && this.jobIdByIdempotencyKey.has(idempotencyKey)) {
      const existingId = this.jobIdByIdempotencyKey.get(idempotencyKey);
      return { deduplicated: true, job: this.getJob(existingId) };
    }

    this.seq += 1;
    const jobId = `job-${this.seq}`;
    const nowMs = this.now();
    const job = {
      jobId,
      idempotencyKey: idempotencyKey || jobId,
      type,
      payload: { ...payload },
      status: 'QUEUED',
      attempts: 0,
      maxAttempts,
      nextRunAtMs: nowMs,
      enqueuedAtIso: new Date(nowMs).toISOString(),
      completedAtIso: null,
      result: null,
      lastError: null,
      attemptHistory: []
    };

    this.jobsById.set(jobId, job);
    this.jobIdByIdempotencyKey.set(job.idempotencyKey, jobId);
    this.pendingQueue.push(jobId);

    return { deduplicated: false, job: { ...job } };
  }

  getJob(jobId) {
    const job = this.jobsById.get(jobId);
    return job ? { ...job } : null;
  }

  getUserVisibleStatus(jobId) {
    const job = this.jobsById.get(jobId);
    if (!job) return null;
    return {
      jobId: job.jobId,
      type: job.type,
      status: job.status,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      nextRetryAtIso:
        job.status === 'RETRY_SCHEDULED' ? new Date(job.nextRunAtMs).toISOString() : null,
      userMessage: userFacingMessageForStatus(job),
      result: job.result
    };
  }

  listDlq() {
    return this.deadLetterQueue.map((id) => this.getJob(id));
  }

  async processNextDue(currentTimeMs = this.now()) {
    const idx = this.pendingQueue.findIndex((id) => {
      const job = this.jobsById.get(id);
      return job && job.nextRunAtMs <= currentTimeMs;
    });

    if (idx === -1) {
      return null;
    }

    const [jobId] = this.pendingQueue.splice(idx, 1);
    const job = this.jobsById.get(jobId);
    const handler = this.handlers.get(job.type);

    if (!handler) {
      job.status = 'DEAD_LETTERED';
      job.lastError = { code: 'HANDLER_NOT_FOUND', message: `No worker registered for '${job.type}'` };
      this.deadLetterQueue.push(jobId);
      return { ...job };
    }

    job.status = 'PROCESSING';
    job.attempts += 1;

    try {
      const result = await handler(job);
      job.status = 'COMPLETED';
      job.result = result;
      job.lastError = null;
      job.completedAtIso = new Date(currentTimeMs).toISOString();
      job.attemptHistory.push({
        attempt: job.attempts,
        outcome: 'SUCCESS',
        atIso: job.completedAtIso
      });
      return { ...job };
    } catch (err) {
      const isRetryable = err.retryable !== false;
      const errInfo = {
        code: err.code || 'WORKER_ERROR',
        message: err.message,
        retryable: isRetryable
      };
      job.lastError = errInfo;

      if (isRetryable && job.attempts < job.maxAttempts) {
        const delayMs = computeBackoffDelayMs(job.attempts, this.randomFn);
        job.status = 'RETRY_SCHEDULED';
        job.nextRunAtMs = currentTimeMs + delayMs;
        job.attemptHistory.push({
          attempt: job.attempts,
          outcome: 'RETRY_SCHEDULED',
          delayMs,
          errorCode: errInfo.code,
          atIso: new Date(currentTimeMs).toISOString()
        });
        this.pendingQueue.push(jobId);
      } else {
        job.status = 'DEAD_LETTERED';
        job.attemptHistory.push({
          attempt: job.attempts,
          outcome: 'DEAD_LETTERED',
          errorCode: errInfo.code,
          atIso: new Date(currentTimeMs).toISOString()
        });
        this.deadLetterQueue.push(jobId);
      }

      return { ...job };
    }
  }

  replayFromDlq(jobId) {
    const dlqIdx = this.deadLetterQueue.indexOf(jobId);
    if (dlqIdx === -1) {
      return null;
    }
    this.deadLetterQueue.splice(dlqIdx, 1);
    const job = this.jobsById.get(jobId);
    job.status = 'QUEUED';
    job.attempts = 0;
    job.nextRunAtMs = this.now();
    job.lastError = null;
    this.pendingQueue.push(jobId);
    return { ...job };
  }
}

module.exports = {
  BackgroundJobQueue,
  computeBackoffDelayMs
};
