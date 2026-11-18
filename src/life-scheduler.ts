import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './constants.js';
import { createLifeStore, lifeDeadline, lifeOptions, LIFE_TICK_MS } from './character-life.js';
import { atomicWrite, createJob, inspectJob, isTerminal, launchJob, readJob, requestStop, stopRequested } from './jobs.js';
import { loadPersonaSnapshot } from './persona.js';
import { logger } from './logger.js';
import { createHeartbeatLog } from './life-heartbeat-log.js';
import { beijingTime } from './life-day-plan.js';
import {readSleepStatus,SLEEP_HEARTBEAT_MS} from './sleep-policy.js';
import { lifeRuntime } from './life-runtime.js';

const defaultJobs = { create: createJob, inspect: inspectJob, launch: launchJob, read: readJob, stopped: stopRequested };
type SchedulerJobs = typeof defaultJobs & { cancel?: (id: string) => void };
export const LIFE_ACCOUNT_ID = 'character:ruanruan';

// Owned by the character, not a WeChat account/session. The service holds a
// process lock; SQLite claim/settle also arbitrate concurrent world updates.
export function createLifeScheduler(directory = DATA_DIR, jobs: SchedulerJobs = { ...defaultJobs, cancel: requestStop }, clock = Date.now) {
  const folder = join(directory, 'character-life');
  const cwd = join(folder, 'workspace');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const checkpoint = join(folder, 'heartbeat-job.json');
  const life = createLifeStore(folder);
  const heartbeatLog = createHeartbeatLog(folder, life.metrics, life.heartbeatContext);
  let preparedPeriod: string | undefined;
  // Log failures must not retry a model call or change the world's decisions.
  function audit<T>(action: () => T): T | undefined {
    try { return action(); }
    catch (error) { logger.warn('Heartbeat parameter log failed', { error: String(error) }); }
  }
  function activeJob(): string | undefined {
    try { return JSON.parse(readFileSync(checkpoint, 'utf8')).activeJobId; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  function save(activeJobId?: string) { atomicWrite(checkpoint, { activeJobId, updatedAt: clock() }); }

  function poll() {
    const version = loadPersonaSnapshot(true, directory)?.version;
    const enabled = version === 'ruanruan-core-v5' || version === 'ruanruan-core-v6';
    const local = beijingTime(clock());
    const period = local.slice(0, 10) + (local.slice(11, 16) < '08:00' ? ':night' : ':day');
    if (enabled && preparedPeriod !== period) { life.ensureDayPlan(clock()); preparedPeriod = period; }
    const id = activeJob();
    if (id) {
      const job = jobs.read(id);
      if (job.kind !== 'life' || !job.life) throw new Error('Heartbeat checkpoint does not reference a life job');
      const status = jobs.inspect(id);
      const now = clock();
      const cutoff = status.state === 'pending' ? job.life.latestStartAt ?? lifeDeadline(job.life) : lifeDeadline(job.life);
      if (!isTerminal(status)) {
        if ((!enabled || now >= cutoff) && !jobs.stopped(id)) jobs.cancel?.(id);
        const interval = readSleepStatus(folder, now).sleeping ? SLEEP_HEARTBEAT_MS : LIFE_TICK_MS;
        const record = enabled && audit(() => heartbeatLog.due(now, interval));
        const before = record ? audit(() => heartbeatLog.capture()) : null;
        if (record) {
          life.tick(now);
          audit(() => heartbeatLog.record(now, before ?? null, undefined, status.phase));
        }
        return { delayMs: Math.max(1_000, Math.min(5_000, cutoff - now)), activeJobId: id };
      }
      const before = audit(() => heartbeatLog.capture());
      const result = status.result ?? { replyText: '', commands: [], fileChanges: [], error: status.phase };
      const canCommit = enabled && status.state === 'completed' && !!status.result && !jobs.stopped(id);
      let committed = false;
      try { committed = life.settle(job.life, result, canCommit, clock()); }
      catch (error) {
        // A malformed proposal remains a failed attempt, never a world update.
        life.settle(job.life, { ...result, error: String(error) }, false, clock());
        logger.warn('Independent heartbeat proposal rejected', { id, error: String(error) });
      }
      save();
      audit(() => heartbeatLog.finish(job.life!.id, clock(), before ?? null, committed, result.error));
      logger.info('Independent character heartbeat finished', { id, committed, model: job.options?.model,
        inputTokens: result.inputTokens, outputTokens: result.outputTokens });
      return { delayMs: life.heartbeatDelay(clock()), finishedJobId: id, committed };
    }
    if (!enabled) return { delayMs: LIFE_TICK_MS };
    const before = audit(() => heartbeatLog.capture());
    // The weekly roster is established locally even while another heartbeat
    // is active; after 08:00 its shift guides today's optional activities.
    const batch = readSleepStatus(folder,clock()).sleeping ? life.claimSleep(clock())
      : life.claim(clock(), version === 'ruanruan-core-v6', true, lifeRuntime(directory).experienceVersion ?? 1);
    if (!batch) {
      audit(() => heartbeatLog.record(clock(), before ?? null));
      return { delayMs: life.heartbeatDelay(clock()) };
    }
    try {
      const options = lifeOptions(batch, cwd, directory);
      const job = jobs.create({ accountId: LIFE_ACCOUNT_ID, kind: 'life', life: batch, options,
        userText: '', fromUserId: '', contextToken: '', tempFiles: [],
        session: { workingDirectory: cwd, state: 'idle' } });
      // Persist before launch: restarting the scheduler attaches to the existing
      // worker instead of spending quota on another generation.
      save(job.id);
      audit(() => heartbeatLog.record(clock(), before ?? null, batch.id));
      jobs.launch(job);
      logger.info('Independent character heartbeat started', { id: job.id, model: options.model,
        provider: options.generationProvider });
      return { delayMs: 1000, activeJobId: job.id };
    } catch (error) {
      life.settle(batch, { replyText: '', commands: [], fileChanges: [], error: String(error) }, false, clock());
      save();
      audit(() => heartbeatLog.finish(batch.id, clock(), before ?? null, false, String(error)));
      throw error;
    }
  }
  return { poll, activeJob };
}
