import fs from 'node:fs';
import { NATIVE_QUALITY_ENABLED } from '../runtime/application-capabilities.js';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import requestContext from '../utils/context.js';
import { NativeQualityStore } from './native-quality-store.js';
import { ManualQuality, recentManual, recoverManual } from './native-quality-manual.js';
import { QualityBudget, qualityAbortError, qualityAwait } from './native-quality-budget.js';
import { NativeQualityTransport, discoverQualityIdentities, qualityLimits } from './native-quality-transport.js';
import { proxyRouteHash } from '../utils/proxy-pool-store.js';
import { compactQualityBusinessStamp } from '../runtime/native-quality-business-source.js';
import { QUALITY_WINDOW_MS, QUALITY_MODEL, QUALITY_RETRIES, QUALITY_RETRYABLE, QUALITY_ACCOUNT_FAILURES, QUALITY_CAPACITY_WAIT_MS, QUALITY_TRANSPORT_LIMITS, qualityWindow, qualityChallenges, qualityError, qualityHash, scoreQualitySamples, loadQualityBank, safeQualityDiagnostic, hasRepeatedQualityOutput } from './native-quality-policy.js';

let activeMonitor = null;
export const getNativeQualityMonitor = () => activeMonitor;
export const setNativeQualityMonitor = monitor => { activeMonitor = monitor; };

export function qualityFleetReady({ coordination, sync, fleet, now = Date.now() } = {}) {
    const expected = fleet?.expectedWorkers;
    if (!coordination?.ready || coordination.recovering || !coordination.bootId
        || (fleet?.safety !== undefined && (fleet.safety?.ready !== true || fleet.safety.epoch !== coordination.epoch
            || !Number.isFinite(fleet.safety.sampledAt) || now - fleet.safety.sampledAt > 15000))
        || !Number.isInteger(expected) || expected < 1 || expected > 32
        || !Number.isFinite(fleet.receivedAt) || now - fleet.receivedAt > 15000
        || !Array.isArray(fleet.sources) || fleet.sources.length !== expected
        || !Array.isArray(fleet.readyWorkers) || new Set(fleet.readyWorkers).size !== expected
        || sync?.pendingWorkerCount !== 0 || !Number.isSafeInteger(sync.currentRevision)
        || Object.keys(sync.workerRevisions || {}).length !== expected) return false;
    const seen = new Set();
    return fleet.sources.every(source => {
        if (seen.has(source.workerId)) return false;
        seen.add(source.workerId);
        return fleet.readyWorkers.includes(source.workerId) && /^[\w-]{1,128}$/.test(source.boot || '')
            && Number.isSafeInteger(source.sequence) && source.sequence >= 0
            && Number.isFinite(source.at) && now - source.at >= -1000 && now - source.at <= 15000
            && source.configRevision === sync.currentRevision
            && sync.workerRevisions[source.workerId] === sync.currentRevision;
    });
}

export function validateQualityFleetWatermarks(fleet, { epoch, now = Date.now() } = {}) {
    if (!epoch || !fleet?.safety?.ready || fleet.safety.epoch !== epoch || !Number.isFinite(fleet.safety.sampledAt)
        || fleet.safety.sampledAt > now + 1000 || now - fleet.safety.sampledAt > 15000
        || !Number.isSafeInteger(fleet.expectedWorkers) || fleet.expectedWorkers < 1
        || !Array.isArray(fleet.sources) || fleet.sources.length !== fleet.expectedWorkers
        || !Array.isArray(fleet.readyWorkers) || new Set(fleet.readyWorkers).size !== fleet.expectedWorkers) return false;
    const ids = new Set();
    return fleet.sources.every(source => {
        if (ids.has(source.workerId)) return false;
        ids.add(source.workerId);
        return fleet.readyWorkers.includes(source.workerId)
            && fleet.safety.rows?.some(row => row.id === source.workerId && row.role === 'execution')
            && /^[\w-]{1,128}$/.test(source.boot || '') && Number.isFinite(source.at) && source.at <= now + 1000
            && now - source.at <= 15000 && Number.isFinite(source.startedAt) && source.startedAt <= source.at
            && ['sequence','pending','inFlight','pendingHooks','spooled','dropped','pendingEvicted','pendingExpired']
                .every(key => Number.isSafeInteger(source[key]) && source[key] >= 0);
    });
}

export function qualityFormalTarget(env = process.env, hostname = os.hostname()) {
    let revision = null;
    try { revision = fs.readFileSync(new URL('../../REVISION', import.meta.url), 'utf8').trim(); } catch {}
    return env.RUNTIME_WORKER_ROLE === 'control' && env.RUNTIME_MULTI_WORKER_ENABLED === 'true'
        && env.NATIVE_QUALITY_MONITOR_TARGET === hostname
        && /^[a-f0-9]{40}$/.test(env.NATIVE_QUALITY_MONITOR_RELEASE || '')
        && env.NATIVE_QUALITY_MONITOR_RELEASE === revision
        && env.NATIVE_QUALITY_MONITOR_CANDIDATE !== 'true'
        && !/candidate|preflight|test/i.test(env.RUNTIME_DEPLOYMENT_EPOCH || '');
}

export class NativeQualityMonitor {
    constructor({ store, manager, transport, discover, loadBank = loadQualityBank, score = scoreQualitySamples,
        now = Date.now, env = process.env, fleetReady = () => false, fleetBoot, clock } = {}) {
        Object.assign(this, { store, manager, now, env, fleetReady, fleetBoot, loadBank, score, clock });
        this.transport = transport || new NativeQualityTransport({ manager });
        this.discover = discover || (() => discoverQualityIdentities(manager));
        this.token = randomUUID();
        this.binding = { nonce: randomUUID(), pid: process.pid, hostname: os.hostname(), release: env.NATIVE_QUALITY_MONITOR_RELEASE || null,
            startedWindow: qualityWindow(this.now()), role: env.RUNTIME_WORKER_ROLE,
            multiWorker: env.RUNTIME_MULTI_WORKER_ENABLED === 'true', formalTarget: qualityFormalTarget(env) };
        this.running = null;
        this.stopped = false;
        this.lastError = null;
        this.timer = null;
        this.maxParallel = 4;
        this.accountRuns = new Set();
        this.cleanupTasks = new Set();
        this.manual = new ManualQuality(this);
    }
    start() {
        if (!NATIVE_QUALITY_ENABLED) throw qualityError('CAPABILITY_DISABLED');
        if (!this.store.bindOwner(this.token, this.now())) throw qualityError('OWNER_BUSY');
        recoverManual(this.store, this.now());
        this.store.set('cleanupPending', 0);
        this.store.db.prepare("UPDATE windows SET status='abandoned_unknown' WHERE status='running' AND owner<>?").run(this.token);
        // A runtime binding is regenerated for each control process. A copied
        // enabled settings file cannot enable a candidate or a new process.
        this.store.set('runtime', this.binding);
        this.fatalFailure = this.store.get('releaseUncertain', false) === true;
        if (this.fatalFailure) this.lastError = 'LEASE_RELEASE_UNKNOWN';
        this.store.set('coverageSession', { startedAt: this.now(), nonce: this.binding.nonce });
        this.store.set('control', { enabled: false, nonce: this.binding.nonce, effectiveFrom: qualityWindow(this.now()) + QUALITY_WINDOW_MS });
        fs.writeFileSync(path.join(this.store.directory, 'runtime.json'), JSON.stringify(this.binding), { mode: 0o600 });
        this.timer = setInterval(() => { this.tick().catch(() => { this.lastError = 'MONITOR_UNAVAILABLE'; }); }, 5000);
        this.timer.unref?.();
        return this;
    }
    enabled() {
        const marker = this.store.get('control', {});
        return NATIVE_QUALITY_ENABLED && !this.stopped && !this.fatalFailure && qualityFormalTarget(this.env) && marker.enabled === true && marker.nonce === this.binding.nonce
            && Number.isSafeInteger(marker.effectiveFrom) && marker.effectiveFrom % QUALITY_WINDOW_MS === 0
            && marker.effectiveFrom >= this.binding.startedWindow + QUALITY_WINDOW_MS;
    }
    async tick() {
        if (!NATIVE_QUALITY_ENABLED) return { outcome: 'disabled' };
        if (this.stopped) return { outcome: 'disabled' };
        if (!this.store.renewOwner(this.token, this.now())) { this.controller?.abort(); throw qualityError('OWNER_LOST'); }
        if (!this.enabled()) { this.controller?.abort(); return { outcome: 'disabled' }; }
        if (this.running || this.cleanupTasks?.size) return { outcome: 'overlap_rejected' };
        const slot = qualityWindow(this.now());
        if (slot < this.store.get('control').effectiveFrom) return { outcome: 'next_window' };
        if (!this.fleetReady()) return { outcome: 'coordination_unavailable' };
        if (!this.store.claimWindow(slot, this.token, this.now())) return { outcome: 'window_already_claimed' };
        this.controller = new AbortController();
        this.running = requestContext.run({}, () => this.runWindow(slot, this.controller.signal));
        try { const complete = await this.running; return { outcome: complete === false ? 'failed_unknown' : 'finished', manual: false, window: slot }; }
        finally { this.running = null; this.controller = null; }
    }
    async runWindow(slot, signal) {
        if (!NATIVE_QUALITY_ENABLED) throw qualityError('CAPABILITY_DISABLED');
        const controller = new AbortController();
        const cancel = () => controller.abort();
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
        let failed = false;
        const missingExisting = (result, at) => {
            for (const row of this.store.db.prepare('SELECT id FROM identities').all()) this.store.observation(row.id, slot, at, result);
        };
        try {
            // Headline scope is independent of historical cohort observations.
            // A failed discovery leaves eligibility unknown, never a fabricated zero.
            this.store.set('automatic-scope:' + slot, { version: 1, selectedIds: [], eligibilitySkipped: null });
            const bank = await this.loadBank();
            const discovered = await this.discover();
            this.store.assertOwner(this.token, this.now());
            this.discoveryStatus = { slot, eligible: discovered.identities.length, skipped: discovered.skipped || [], unavailable: discovered.failures.length,
                conflicts: discovered.conflicts?.length || 0, at: this.now() };
            this.store.set('discovery', this.discoveryStatus);
            const selectedUuids = new Set(discovered.identities.flatMap(identity => identity.uuids || [identity.uuid]));
            const skippedUuids = new Map((discovered.skipped || []).filter(row => row.reason !== 'DISABLED'
                && typeof row.uuid === 'string' && row.uuid && !selectedUuids.has(row.uuid)).map(row => [row.uuid, row.reason]));
            this.store.set('automatic-scope:' + slot, { version: 1,
                selectedIds: [...new Set(discovered.identities.map(identity => identity.id))], eligibilitySkipped: skippedUuids.size,
                eligibilitySkipReasons: [...skippedUuids.values()].reduce((counts, reason) => {
                    counts[reason] = (counts[reason] || 0) + 1; return counts;
                }, {}) });
            const ids = new Set();
            for (const identity of discovered.identities) {
                this.store.register(identity, this.now());
                ids.add(identity.id);
            }
            // Exited, disabled, conflicted and unavailable identities remain in
            // their cohort denominator, with an explicit missing observation.
            for (const row of this.store.db.prepare('SELECT id FROM identities').all()) {
                if (!ids.has(row.id)) this.store.observation(row.id, slot, this.now(), { kind: 'missing' });
            }
            let index = 0;
            const next = async () => {
                while (!controller.signal.aborted && index < discovered.identities.length) {
                    const identity = discovered.identities[index++];
                    try {
                        await this.runIdentity(identity, slot, bank, controller.signal);
                        // A cancelled worker still counts toward the four-account
                        // ceiling until its physical send/late acquire is reclaimed.
                        await Promise.allSettled([...this.cleanupTasks]);
                    }
                    catch (error) { failed = true; controller.abort(); throw error; }
                }
            };
            const parallel = this.store.get('maxParallel', this.maxParallel);
            if (!Number.isInteger(parallel) || parallel < 1 || parallel > 4) throw qualityError('INVALID_SCHEDULING_CONTROL');
            const settled = await Promise.allSettled(Array.from({ length: Math.min(parallel, discovered.identities.length) }, next));
            if (settled.some(result => result.status === 'rejected')) throw qualityError('PARALLEL_DRAIN_FAILED');
        } catch {
            failed = true;
            controller.abort();
            if (!this.fatalFailure) this.lastError = 'MONITOR_UNAVAILABLE';
            missingExisting({ kind: signal.aborted ? 'cancelled' : 'error' }, this.now());
        } finally {
            signal.removeEventListener('abort', cancel);
            if (failed) this.store.db.prepare("UPDATE windows SET status='failed_unknown' WHERE slot=? AND owner=?").run(slot, this.token);
            else this.store.finishWindow(slot, this.token);
        }
        return !failed;
    }
    // Never enter the business queue. Only an explicit Redis capacity denial
    // can wait, before a physical attempt. Never retry on an ambiguous result.
    async acquireIdle(identity, candidate, limits, slot, signal, budget, defer) {
        const admission = new QualityBudget({ signal, timeoutMs: Math.min(QUALITY_CAPACITY_WAIT_MS, budget.remaining()),
            timeoutCode: 'CAPACITY_UNAVAILABLE', clock: this.clock });
        const coordination = this.manager.coordination;
        const waitId = randomUUID();
        let waiting = false;
        const withdraw = async () => {
            try { await coordination.cancelNativeQualityWait?.(candidate, waitId); }
            catch { this.lastError = 'COORDINATION_UNAVAILABLE'; } // no lease, intent expires by itself
        };
        const stillValid = () => {
            budget.remaining(); admission.remaining();
            if (admission.signal.aborted || !this.enabled() || (slot !== null && qualityWindow(this.now()) !== slot)
                || !this.fleetReady() || this.fleetBoot?.() !== candidate.qualityBoot) throw qualityError('CANCELLED');
        };
        try { for (;;) {
            stillValid();
            const acquiring = Promise.resolve().then(() => {
                stillValid();
                return coordination.acquireNativeQuality(candidate, {
                    reportBusy: true, waitId, waitMs: () => {
                        stillValid();
                        return Math.min(budget.remaining(), admission.remaining());
                    }
                });
            });
            let result;
            try { result = await admission.wait(() => acquiring); }
            catch (error) {
                // The Redis call may have committed before its callback arrives.
                // Keep the account locked, and reclaim a late lease exactly once.
                // A late busy result may register after an earlier cancellation.
                // Withdraw again after it settles, fenced to this wait only.
                defer(acquiring.then(value => value?.leaseId ? this.releaseQualityLease(value.leaseId) : withdraw(), withdraw));
                throw error;
            }
            waiting = result?.busy === true;
            try { stillValid(); }
            catch (error) {
                if (result?.leaseId) defer(this.releaseQualityLease(result.leaseId));
                throw error;
            }
            if (result?.leaseId || result?.busy !== true) return result;
            await admission.wait(() => delay(200, undefined, { signal: admission.signal }));
            stillValid();
            const current = await admission.wait(() => this.transport.verify(identity));
            if (qualityLimits(current.fresh?.config || identity.config) !== limits) throw qualityError('CAPACITY_DRIFT');
        } } finally {
            admission.close();
            if (waiting) defer(withdraw());
        }
    }
    async waitForRetry(number, signal) {
        await delay(1000 * 2 ** (number - 1), undefined, { signal });
    }
    async runIdentity(identity, slot, bank, signal, progress) {
        if (!NATIVE_QUALITY_ENABLED) throw qualityError('CAPABILITY_DISABLED');
        const accountKey = identity.accountHash || identity.id;
        if (this.accountRuns.has(accountKey)) return { kind: 'capacity', reason: 'ACCOUNT_BUSY', stage: 'not_sent', dispatched: 0, completed: 0 };
        this.accountRuns.add(accountKey);
        const budget = new QualityBudget({ signal, clock: this.clock });
        const cleanup = [];
        try { return await this.runBudgetedIdentity(identity, slot, bank, budget.signal, progress, budget, task => cleanup.push(task)); }
        finally {
            budget.close();
            const unlock = () => this.accountRuns.delete(accountKey);
            if (!cleanup.length) unlock();
            else {
                const pending = Promise.allSettled(cleanup).then(unlock).finally(() => {
                    this.cleanupTasks.delete(pending);
                    this.store.set('cleanupPending', this.cleanupTasks.size);
                });
                this.cleanupTasks.add(pending);
                this.store.set('cleanupPending', this.cleanupTasks.size);
            }
        }
    }
    async releaseQualityLease(leaseId) {
        try {
            if (await this.manager.coordination.release(leaseId) === false) throw qualityError('LEASE_RELEASE_UNKNOWN');
        } catch {
            this.lastError = 'LEASE_RELEASE_UNKNOWN'; this.fatalFailure = true;
            this.controller?.abort();
            this.store.set('releaseUncertain', true);
            this.store.set('control', { enabled: false, nonce: this.binding.nonce, effectiveFrom: qualityWindow(this.now()) + QUALITY_WINDOW_MS });
            throw qualityError('LEASE_RELEASE_UNKNOWN');
        }
    }
    async runBudgetedIdentity(identity, slot, bank, signal, progress, budget, defer) {
        const challenges = qualityChallenges();
        // A retry stays inside the original live reservation. Crashed or
        // cancelled jobs never resume and cannot reclaim a window.
        const manual = slot === null;
        if (manual && (!progress || challenges.length !== 3 || new Set(challenges.map(c => c.id)).size !== 3)) throw qualityError('INVALID_BUDGET');
        if (!manual && !this.store.preclaim(identity.id, slot, challenges.map(c => c.id), this.token, this.now())) return;
        const expired = () => !manual && qualityWindow(this.now()) !== slot;
        const claim = (item, state, attempt) => {
            this.store.assertOwner(this.token, this.now());
            return manual ? progress(challenges.indexOf(item), state, attempt) : this.store.claimResult(identity.id, slot, item.id, state, attempt);
        };
        const samples = [];
        const diagnostics = [];
        let dispatched = 0;
        let outcome = null;
        let terminalFailure = null;
        const accountFailures = new Set(QUALITY_ACCOUNT_FAILURES);
        const closePending = index => {
            this.store.assertOwner(this.token, this.now());
            const pending = challenges.slice(index + 1);
            if (manual) { for (const item of pending) claim(item, 'missing', 0); }
            else this.store.closeUnsentClaims(identity.id, slot, pending.map(item => item.id), this.token, this.now());
        };
        for (let index = 0; index < challenges.length;) {
            const challenge = challenges[index];
            const previous = diagnostics[index];
            const priorSends = previous?.attempts || 0;
            const started = performance.now();
            let diagnostic = { challengeIndex: index + 1, expectedCount: challenge.expectedCount, stage: 'not_sent' };
            let sent = false;
            let lease = null, renewTimer = null;
            let guardFailure = null;
            let closeAfterRelease = false;
            let retry = false, stop = false;
            const guards = new Set();
            let physical = null, physicalEnded = false;
            const attemptController = new AbortController();
            const cancel = () => attemptController.abort(signal.reason);
            signal.addEventListener('abort', cancel, { once: true });
            try {
                if (priorSends) await budget.wait(() => this.waitForRetry(priorSends, signal));
                budget.remaining();
                if (signal.aborted) throw qualityAbortError(signal);
                if (!this.enabled() || expired()) throw qualityError('CANCELLED');
                if (!this.fleetReady()) throw qualityError('COORDINATION_UNAVAILABLE');
                const { proxy, fresh } = await budget.wait(() => this.transport.verify(identity));
                identity.proxyHash ??= proxyRouteHash(proxy);
                const c = fresh?.config || identity.config;
                const limits = qualityLimits(c);
                const qualityBoot = this.fleetBoot?.();
                if (!this.fleetReady() || this.fleetBoot && !qualityBoot) throw qualityError('COORDINATION_UNAVAILABLE');
                lease = await this.acquireIdle(identity, { qualityBoot, providerType: 'openai-codex-oauth', uuid: identity.uuid,
                    concurrencyLimit: c.concurrencyLimit, rpmLimit: c.rpmLimit || 0, groupConcurrencyLimit: c.nonLunaConcurrencyLimit || 0,
                    groupRpmLimit: c.nonLunaRpmLimit || 0, cooldownGeneration: identity.generation }, limits, slot, attemptController.signal, budget, defer);
                if (!lease?.leaseId) throw qualityError('CAPACITY_UNAVAILABLE');
                const guard = async () => {
                    budget.remaining();
                    if (guardFailure || attemptController.signal.aborted || signal.aborted || !this.enabled() || expired()) throw qualityError('CANCELLED');
                    if (!this.fleetReady() || this.fleetBoot?.() !== qualityBoot) throw qualityError('COORDINATION_UNAVAILABLE');
                    if (!this.store.renewOwner(this.token, this.now())) throw qualityError('OWNER_LOST');
                    if (!await budget.wait(() => this.manager.coordination.renewNativeQuality(lease.leaseId))) throw qualityError('COORDINATION_UNAVAILABLE');
                    const current = await budget.wait(() => this.transport.verify(identity));
                    if (qualityLimits(current.fresh?.config || identity.config) !== limits) throw qualityError('CAPACITY_DRIFT');
                    if (!this.enabled() || expired() || signal.aborted || guardFailure || attemptController.signal.aborted) throw qualityError('CANCELLED');
                    if (!this.fleetReady() || this.fleetBoot?.() !== qualityBoot) throw qualityError('COORDINATION_UNAVAILABLE');
                    this.store.assertOwner(this.token, this.now());
                };
                renewTimer = setInterval(() => {
                    const operation = guard(); guards.add(operation);
                    operation.catch(error => { guardFailure ||= error; cancel(); }).finally(() => guards.delete(operation));
                }, 1000);
                renewTimer.unref?.();
                physical = Promise.resolve().then(() => this.transport.execute(identity, challenge, attemptController.signal, guard, () => {
                    budget.remaining();
                    if (sent || signal.aborted || attemptController.signal.aborted || !this.enabled() || expired()) throw qualityError('CANCELLED');
                    this.store.assertOwner(this.token, this.now());
                    claim(challenge, 'dispatching', priorSends + 1);
                    sent = true;
                    dispatched++;
                }, { remainingMs: () => budget.remaining(), timeoutMs: Math.min(QUALITY_TRANSPORT_LIMITS.clientTimeoutMs, budget.remaining()) }))
                    .finally(() => { physicalEnded = true; });
                const sample = await qualityAwait(() => physical, attemptController.signal);
                await guard();
                if (hasRepeatedQualityOutput([...samples.map(s => s.text), sample.text])) {
                    throw Object.assign(qualityError('DUPLICATE_OUTPUTS'), { diagnostic: sample.diagnostic });
                }
                samples.push(sample);
                diagnostic = { ...diagnostic, ...safeQualityDiagnostic(sample.diagnostic), stage: 'complete' };
                claim(challenge, 'complete', priorSends + 1);
            } catch (error) {
                if (signal.aborted) error = qualityAbortError(signal);
                const kind = error.code === 'ACCOUNT_DEADLINE' ? 'missing'
                    : signal.aborted || attemptController.signal.aborted || error.code === 'CANCELLED' ? 'cancelled'
                    : ['CAPACITY_UNAVAILABLE', 'PROVIDER_RPM_LIMIT_EXCEEDED'].includes(error.code) ? 'capacity'
                        : ['INCOMPLETE_WIRE', 'INVALID_WIRE', 'INVALID_TERMINAL', 'INVALID_OUTPUT', 'EMPTY_OUTPUT', 'POST_TERMINAL_EVENT', 'DUPLICATE_OUTPUTS'].includes(error.code) ? 'invalid' : 'error';
                const stage = kind === 'invalid' ? 'invalid' : sent ? 'dispatch_failed' : 'not_sent';
                diagnostic = { ...diagnostic, ...safeQualityDiagnostic(error.diagnostic), reason: error.code, stage };
                claim(challenge, sent && kind !== 'invalid' ? 'dispatch_failed' : kind, priorSends + Number(sent));
                // continue runs finally first. Never retry admission failures,
                // authentication denials, lost leases or a cancelled request.
                retry = sent && !signal.aborted && kind !== 'cancelled' && priorSends < QUALITY_RETRIES
                    && QUALITY_RETRYABLE.includes(error.code) && this.enabled() && !expired();
                if (!retry) {
                    outcome = { kind, reason: error.code, stage };
                    if (['COORDINATION_UNAVAILABLE', 'OWNER_LOST', 'QUALITY_GUARD_DENIED'].includes(error.code)) terminalFailure = error;
                    closeAfterRelease = true;
                    stop = true;
                }
            } finally {
                clearInterval(renewTimer);
                // Every guard's await is also bounded by this account's signal.
                await Promise.allSettled([...guards]);
                // A failed readmission is not another physical retry. Keep the
                // preceding failed attempt's finite evidence in that case.
                diagnostics[index] = { ...(previous && !sent ? previous : diagnostic), attempts: priorSends + Number(sent),
                    retryReasons: previous ? [...previous.retryReasons, ...(sent ? [previous.reason] : [])] : [],
                    elapsedMs: (previous?.elapsedMs || 0) + Math.round(performance.now() - started) };
                signal.removeEventListener('abort', cancel);
                if (lease?.leaseId) {
                    const id = lease.leaseId;
                    // A physical worker must stop before its slot is returned.
                    // Reporting the deadline never waits on a late callback.
                    if (physical && !physicalEnded && sent) defer(physical.catch(() => {}).then(() => this.releaseQualityLease(id)));
                    else {
                        physical?.catch(() => {});
                        const release = this.releaseQualityLease(id);
                        release.catch(() => {});
                        try { await budget.wait(() => release); }
                        catch (error) {
                            if (this.fatalFailure) throw qualityError('LEASE_RELEASE_UNKNOWN');
                            if (!signal.aborted) throw error;
                            defer(release);
                            if (signal.reason?.code === 'ACCOUNT_DEADLINE') {
                                outcome = { kind: 'missing', reason: 'ACCOUNT_DEADLINE', stage: sent ? 'unknown' : 'not_sent' };
                                stop = true; closeAfterRelease = true;
                            }
                        }
                    }
                }
                // An overlapping renewal can settle after execute/catch. Its
                // failure must still stop this run before any following send.
                if (closeAfterRelease || guardFailure) closePending(index);
                if (guardFailure) {
                    outcome = { kind: guardFailure.code === 'ACCOUNT_DEADLINE' ? 'missing' : guardFailure.code === 'CANCELLED' ? 'cancelled' : 'error', reason: guardFailure.code || 'QUALITY_GUARD_DENIED', stage: 'not_sent' };
                    if (!accountFailures.has(guardFailure.code) && !['ACCOUNT_DEADLINE', 'CANCELLED'].includes(guardFailure.code)) terminalFailure = guardFailure;
                    // Override a previously chosen retry/success only after all
                    // guards settled and release succeeded. Keep this attempt.
                    stop = true;
                }
            }
            if (stop) break;
            if (retry) continue;
            index++;
        }
        if (!outcome) {
            try { budget.remaining(); }
            catch (error) { outcome = { kind: error.code === 'ACCOUNT_DEADLINE' ? 'missing' : 'cancelled', reason: error.code, stage: 'unknown' }; }
        }
        const tokens = samples.map(s => s.outputTokens).filter(Number.isSafeInteger);
        const result = { ...(outcome || this.score(samples, bank)), dispatched, completed: samples.length, diagnostics,
            ...(tokens.length ? { observedOutputTokens: tokens.reduce((a, b) => a + b, 0), maxObservedOutputTokens: Math.max(...tokens) } : {}) };
        result.stage ||= result.kind === 'invalid' ? 'invalid' : 'complete';
        if (!manual) this.store.observation(identity.id, slot, this.now(), result);
        if (terminalFailure) throw Object.assign(qualityError(terminalFailure.code || 'QUALITY_GUARD_DENIED'), { qualityResult: result });
        return result;
    }
    async pause() {
        this.manual.invalidate();
        this.store.set('control', { enabled: false, nonce: this.binding.nonce, effectiveFrom: qualityWindow(this.now()) + QUALITY_WINDOW_MS });
        this.controller?.abort();
        await this.running;
        await Promise.allSettled([...this.cleanupTasks]);
        return this.status();
    }
    async stop() {
        clearInterval(this.timer);
        this.stopped = true;
        await this.pause();
        this.store.releaseOwner(this.token);
        this.store.close();
        if (this.fatalFailure) throw qualityError('LEASE_RELEASE_UNKNOWN');
    }
    status() {
        const slot = qualityWindow(this.now());
        const latest = this.store.db.prepare('SELECT slot,status FROM windows ORDER BY slot DESC LIMIT 1').get();
        const nextAt = Math.max(this.store.get('control', {}).effectiveFrom || 0, latest?.slot === slot ? slot + QUALITY_WINDOW_MS : slot);
        const latestRows = latest ? this.store.db.prepare('SELECT identity,result FROM observations WHERE slot=?').all(latest.slot) : [];
        const scope = latest ? this.store.get('automatic-scope:' + latest.slot) : null;
        const selectedIds = scope?.version === 1 && Array.isArray(scope.selectedIds) ? new Set(scope.selectedIds) : null;
        const selectedRows = selectedIds ? latestRows.filter(row => selectedIds.has(row.identity)) : latestRows;
        const selectedResults = selectedRows.map(row => JSON.parse(row.result));
        const skippedKinds = new Set(['capacity', 'cancelled', 'missing', 'identity_conflict']);
        const latestResults = selectedIds ? selectedResults.filter(result => !skippedKinds.has(result.kind)) : selectedResults;
        const skipped = selectedIds && Number.isInteger(scope.eligibilitySkipped) && scope.eligibilitySkipped >= 0
            ? { skippedCount: scope.eligibilitySkipped + selectedResults.filter(result => skippedKinds.has(result.kind)).length
                + (latest.status === 'running' ? 0 : selectedIds.size - selectedRows.length) } : {};
        const skipReasons = { ...scope?.eligibilitySkipReasons };
        for (const result of selectedResults.filter(result => skippedKinds.has(result.kind))) {
            const reason = result.reason || result.kind;
            skipReasons[reason] = (skipReasons[reason] || 0) + 1;
        }
        const unfinished = latest?.status !== 'running' && selectedIds ? selectedIds.size - selectedRows.length : 0;
        if (unfinished > 0) skipReasons.UNCOMPLETED = unfinished;
        const manualActive = this.store.get('manualActive');
        let historyUnavailable = false;
        const manualJobs = recentManual(this.store, undefined, () => { historyUnavailable = true; });
        return { enabled: this.enabled(), running: Boolean(this.running), quiescent: !this.running && !this.cleanupTasks.size && !this.fatalFailure,
            cleanupPending: this.cleanupTasks.size,
            maxParallel: this.store.get('maxParallel', this.maxParallel),
            nextAt, latestAuto: latest ? { ...latest, ...skipped, counts: latestResults.reduce((counts, r) => {
                counts[r.kind] = (counts[r.kind] || 0) + 1;
                return counts;
            }, {}), selectedCount: Number.isInteger(scope?.eligibilitySkipped) ? selectedIds?.size ?? null : null,
                validCount: selectedResults.filter(result => ['matched', 'mismatch', 'low_confidence'].includes(result.kind)
                    && (result.completed === undefined || result.completed === 3)).length,
                skipReasons } : null,
            manualActive, manualJobs, ...(historyUnavailable ? {retainedManualUnavailable: true} : {}),
            releaseUncertain: this.fatalFailure === true, effectiveFrom: this.store.get('control', {}).effectiveFrom,
            formalTarget: qualityFormalTarget(this.env), error: this.lastError,
            discovery: this.store.get('discovery', { eligible: 0, unavailable: 0, conflicts: 0 }),
            ...this.store.summary(this.now()) };
    }
    // Check only existing local metadata, without refreshing OAuth, acquiring
    // capacity or sending a challenge. Never promote a previous UUID owner.
    async currentStatus() {
        const snapshot = this.status();
        const confirmed = Object.create(null);
        try {
            const current = await this.discover();
            snapshot.eligibility = { eligible: current.identities.map(({uuid,generation,segment}) => ({uuid,generation,segment})), skipped: current.skipped || [] };
            for (const item of current.identities) {
                const stored = snapshot.currentBindings[item.uuid];
                if (stored?.generation === item.generation && stored.segment === item.segment) confirmed[item.uuid] = stored;
            }
        } catch { /* An unreadable provider set has no confirmed current owner. */ }
        // A failed historical lookup must not conceal a confirmed live binding.
        if (snapshot.eligibility && this.manual) {
            try {
                snapshot.retainedManual = this.manual.retainedFor(snapshot.eligibility.eligible, snapshot.manualJobs || [], snapshot.retainedManualUnavailable);
            } catch {
                snapshot.retainedManualUnavailable = true;
            }
        }
        return { ...snapshot, currentBindings: confirmed };
    }
    // Only the existing durable control ingestion path calls this. No raw
    // context is stored, and no email-level cumulative subtraction is used.
    observeRuntimeMessage(message) {
        if (message.hookName !== 'onRequestCompleted') return;
        const unknown = (reason, identity = '', eventAt = null) => {
            const bounded = Number.isFinite(eventAt) && eventAt <= this.now();
            const at = bounded ? eventAt : this.now();
            this.store.inputGap(at, identity, bounded ? at : null);
            this.store.set('scopedGaps', true);
            this.store.set('lastUnsequencedBusinessAt', Math.max(this.now(), this.store.get('lastUnsequencedBusinessAt', 0)));
            this.store.set('businessInputFailure', { reason, at });
        };
        const context = message.args?.[0] || {};
        const attempts = Array.isArray(context.requestAttempts) ? context.requestAttempts : [];
        if (!attempts.some(attempt => attempt.providerType === 'openai-codex-oauth')) {
            if (context.qualityBusinessStamp) unknown('MISSING_NATIVE_ATTEMPT_SET');
            return;
        }
        const rows = this.store.db.prepare('SELECT id,generation,segment,uuids FROM identities').all();
        const events = [];
        const messageAt = Date.parse(message.createdAt);
        if (!message.eventId || !Number.isFinite(messageAt)) { unknown('INVALID_ENVELOPE'); return; }
        if (!/^[\w-]{1,128}$/.test(message.sourceWorkerId || '') || messageAt > this.now() + 1000) unknown('UNPROVED_ENVELOPE_SOURCE_OR_TIME');
        for (const attempt of attempts) {
            if (attempt.providerType !== 'openai-codex-oauth') continue;
            const row = rows.find(r => r.generation === attempt.qualityGeneration && r.segment === attempt.qualitySegment && JSON.parse(r.uuids).includes(attempt.providerUuid));
            const at = Date.parse(attempt.completedAt);
            const usage = attempt.qualityUsage || {};
            if (!row || typeof attempt.attemptId !== 'string' || !attempt.attemptId || attempt.attemptId.length > 256
                || attempt.status !== 'success' || !/^gpt-/.test(attempt.outboundModel || '')
                || !Number.isFinite(at) || at > messageAt + 1000
                || !['input', 'output', 'cached'].every(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
                || usage.cached > usage.input || !Number.isSafeInteger(usage.input + usage.output)) {
                unknown('UNATTRIBUTED_OR_INVALID_ATTEMPT',row?.id,at); continue;
            }
            const event = { id: attempt.attemptId, identity: row.id, at, input: usage.input, output: usage.output, cached: usage.cached };
            const existing = this.store.db.prepare('SELECT identity,atMs,input,output,cached FROM business WHERE id=?').get(qualityHash(event.id));
            const local = events.find(item => item.id === event.id);
            if ((existing && (existing.identity !== event.identity || existing.atMs !== event.at || ['input','output','cached'].some(key => existing[key] !== event[key])))
                || (local && JSON.stringify(local) !== JSON.stringify(event))) { unknown('CONFLICTING_ATTEMPT',row.id,at); if (existing) this.store.inputGap(existing.atMs,existing.identity); continue; }
            events.push(event);
        }
        const stamp = compactQualityBusinessStamp(context.qualityBusinessStamp);
        if (attempts.some(a => a.providerType === 'openai-codex-oauth') && (!stamp || stamp.workerId !== message.sourceWorkerId)) {
            unknown('MISSING_BUSINESS_SOURCE');
        }
        if (stamp && (stamp.at > this.now() + 1000 || stamp.at < stamp.startedAt)) { unknown('INVALID_BUSINESS_SOURCE_TIME'); return; }
        this.store.recordBusiness(events, { id: message.eventId, at: messageAt,
            stamp: stamp?.workerId === message.sourceWorkerId ? stamp : undefined });
    }
}

let ownerRetry = null;
export async function stopNativeQualityMonitor() {
    clearTimeout(ownerRetry);
    ownerRetry = null;
    const monitor = getNativeQualityMonitor();
    setNativeQualityMonitor(null);
    await monitor?.stop();
}

export function startNativeQualityMonitor(options = {}) {
    const { manager, env = process.env, fleetReady, fleetBoot } = options;
    if (getNativeQualityMonitor()) return getNativeQualityMonitor();
    clearTimeout(ownerRetry);
    ownerRetry = null;
    if (!NATIVE_QUALITY_ENABLED) return null;
    if (env.RUNTIME_WORKER_ROLE !== 'control' || !env.NATIVE_QUALITY_MONITOR_STORE) return null;
    let store;
    try {
        if (!path.isAbsolute(env.NATIVE_QUALITY_MONITOR_STORE)) throw qualityError('PRIVATE_STORE_REQUIRED');
        const storePath = path.resolve(env.NATIVE_QUALITY_MONITOR_STORE);
        const configPath = path.resolve('configs');
        if (storePath === configPath || storePath.startsWith(configPath + path.sep)) throw qualityError('PRIVATE_STORE_REQUIRED');
        store = new NativeQualityStore(storePath);
        const monitor = new NativeQualityMonitor({ store, manager, env, fleetReady, fleetBoot }).start();
        setNativeQualityMonitor(monitor);
        return monitor;
    } catch (error) {
        // After a control crash, wait for the previous lease instead of
        // disabling the monitor until another process restart. No takeover of
        // an unexpired owner, old activation marker or already-claimed window.
        if (error?.code === 'OWNER_BUSY') {
            const until = store.db.prepare('SELECT untilMs FROM owner WHERE id=1').get()?.untilMs;
            const delay = Math.max(100, Math.min(5000, (until || 0) - Date.now() + 10));
            ownerRetry = setTimeout(() => startNativeQualityMonitor(options), delay);
            ownerRetry.unref?.();
        }
        try { store?.close(); } catch {}
        return null;
    }
}
