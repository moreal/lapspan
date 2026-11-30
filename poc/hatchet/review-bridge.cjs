const assert = require('node:assert/strict');
const { Console } = require('node:console');
const { isAbsolute } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { withEmbeddedHatchet } = require('./embedded.cjs');

global.console = new Console(process.stderr);

function validateCommand(command, field) {
  assert.ok(
    Array.isArray(command) &&
      command.length > 0 &&
      command.every((arg) => typeof arg === 'string') &&
      isAbsolute(command[0]),
    `${field} must contain an absolute executable path followed by optional string arguments`,
  );
}

async function readRequest() {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) stdin += chunk;
  const request = JSON.parse(stdin);
  const { command, jobs } = request;
  if (Object.hasOwn(request, 'command')) validateCommand(command, 'command');
  assert.ok(Array.isArray(jobs) && jobs.length === 2, 'jobs must contain exactly two entries');
  for (const job of jobs) {
    assert.ok(job && typeof job.jobId === 'string' && job.jobId && Object.hasOwn(job, 'input'),
      'each job must have a jobId and input');
  }
  assert.notEqual(jobs[0].jobId, jobs[1].jobId, 'job IDs must be distinct');
  return jobs.map((job, index) => {
    if (Object.hasOwn(job, 'command')) {
      validateCommand(job.command, `jobs[${index}].command`);
    } else {
      assert.ok(command, `jobs[${index}] requires its own command or the top-level command`);
    }
    return { jobId: job.jobId, input: job.input, command: job.command ?? command };
  });
}

async function runReviews(jobs) {
  return withEmbeddedHatchet(async ({ client, startWorker, waitForMessage, signal }) => {
    const deviceId = 'device-a';
    const workers = jobs.map(({ jobId, input, command }, index) => {
      const workerId = `review-worker-${index + 1}`;
      const taskName = `bootstrap-review-${index + 1}`;
      const worker = startWorker('review-worker.cjs', workerId, [deviceId, workerId, taskName], {
        PIKA_HATCHET_REVIEW_COMMAND: JSON.stringify(command),
      }, 'SIGTERM');
      return { job: { jobId, input }, taskName, worker };
    });
    await Promise.all(workers.map(({ worker }) => waitForMessage(worker, (message) => message.type === 'ready')));

    const results = await Promise.all(workers.map(async ({ job, taskName, worker }) => {
      const ref = await client.task({ name: taskName }).runNoWait(job);
      const runId = await ref.getWorkflowRunId();
      let details;
      do {
        signal.throwIfAborted();
        try {
          details = await client.runs.getDetails(runId);
        } catch (error) {
          if (details || error.message !== '[not_found] workflow run not found') throw error;
        }
        if (!details?.done) await delay(200, undefined, { signal });
      } while (!details?.done);

      const taskRuns = Object.values(details.taskRuns);
      assert.equal(taskRuns.length, 1);
      const [taskRun] = taskRuns;
      assert.equal(taskRun.status, 'COMPLETED', taskRun.error ?? `Review ${job.jobId} failed`);
      const accepted = taskRun.output;
      assert.equal(accepted.jobId, job.jobId);
      assert.equal(accepted.deviceId, deviceId);
      assert.equal(accepted.workerId, worker.workerId);
      assert.equal(accepted.runId, runId);
      assert.equal(accepted.taskId, taskRun.externalId);
      assert.ok(accepted.attemptId);
      return accepted;
    }));
    return { results };
  }, 165_000);
}

readRequest().then(runReviews).then((response) => {
  process.stdout.write(JSON.stringify(response) + '\n');
}, (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
