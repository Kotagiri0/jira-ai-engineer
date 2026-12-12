import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendJsonLine, atomicWriteFile, atomicWriteJson, ensureDir, readJson } from "../util/fsx.js";
import { redact } from "../util/secrets.js";

/**
 * Persistent run store. run.json is authoritative; state.json is a small index.
 * Every mutation is an atomic rename, and events are append-only JSONL.
 */
export class RunStore {
    /**
     * @param {any} config resolved configuration
     */
    constructor(config) {
        this.config = config;
        this.root = config.runsRoot;
        this.statePath = path.join(config.varRoot, "state.json");
        ensureDir(this.root);
        ensureDir(config.tmpRoot);
    }

    /**
     * @returns {{version:number, updated_at:string, runs:Record<string,any>}} index
     */
    loadIndex() {
        return readJson(this.statePath, { version: 1, updated_at: new Date().toISOString(), runs: {} });
    }

    /**
     * @param {Record<string, any>} index index
     * @returns {void}
     */
    saveIndex(index) {
        index.updated_at = new Date().toISOString();
        atomicWriteJson(this.statePath, index);
    }

    /**
     * Create a run directory and its initial run.json.
     * @param {{scenario_id:string, ticket:{key:string,title:string}, mode:string, run_id?:string}} input run metadata
     * @returns {any} run record
     */
    createRun(input) {
        const timestamp = new Date();
        const slug = String(input.scenario_id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32);
        const runId = input.run_id ?? `${timestamp.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}-${slug}-${crypto.randomBytes(2).toString("hex")}`;
        const dir = path.join(this.root, runId);
        if (fs.existsSync(dir)) {
            throw new Error(`Run already exists: ${runId}`);
        }
        ensureDir(path.join(dir, "artifacts"));
        ensureDir(path.join(dir, "checks"));
        ensureDir(path.join(dir, "logs"));

        const run = {
            schema_version: 1,
            run_id: runId,
            scenario_id: input.scenario_id,
            ticket: input.ticket,
            mode: input.mode,
            stage: "received",
            outcome: "in_progress",
            created_at: timestamp.toISOString(),
            updated_at: timestamp.toISOString(),
            finished_at: null,
            elapsed_ms: null,
            attempts: 0,
            candidates: [],
            sie: { status: "not_started" },
            checks: {},
            patch: null,
            pr: null,
            approval: { required: true, status: "not_requested" },
            paths: {
                run_dir: dir,
                artifacts: path.join(dir, "artifacts"),
                checks: path.join(dir, "checks"),
                logs: path.join(dir, "logs"),
                events: path.join(dir, "events.jsonl"),
                workspace: path.join(this.config.workspace.root, runId, "repo")
            }
        };
        atomicWriteJson(path.join(dir, "run.json"), run);

        const index = this.loadIndex();
        index.runs[runId] = {
            run_id: runId,
            scenario_id: run.scenario_id,
            ticket: run.ticket,
            stage: run.stage,
            outcome: run.outcome,
            mode: run.mode,
            created_at: run.created_at,
            updated_at: run.updated_at
        };
        this.saveIndex(index);
        return run;
    }

    /**
     * @param {string} runId run id
     * @returns {any} run record
     */
    getRun(runId) {
        if (!/^[A-Za-z0-9_-]+$/.test(runId)) {
            throw new Error(`Invalid run id: ${runId}`);
        }
        const file = path.join(this.root, runId, "run.json");
        if (!fs.existsSync(file)) {
            throw new Error(`Unknown run: ${runId}`);
        }
        return readJson(file);
    }

    /**
     * Merge a patch into run.json and the index.
     * @param {string} runId run id
     * @param {Record<string, any>} patch fields to merge
     * @returns {any} updated run
     */
    updateRun(runId, patch) {
        const run = this.getRun(runId);
        const updated = { ...run, ...patch, updated_at: new Date().toISOString() };
        atomicWriteJson(path.join(this.root, runId, "run.json"), updated);

        const index = this.loadIndex();
        index.runs[runId] = {
            run_id: runId,
            scenario_id: updated.scenario_id,
            ticket: updated.ticket,
            stage: updated.stage,
            outcome: updated.outcome,
            summary:{adapter:updated.adapter,elapsed_ms:updated.elapsed_ms,sie:updated.sie?.status},
            mode: updated.mode,
            created_at: updated.created_at,
            updated_at: updated.updated_at
        };
        this.saveIndex(index);
        return updated;
    }

    /**
     * Mark a run finished.
     * @param {string} runId run id
     * @param {{outcome:string, stage:string, reason?:string}} result terminal result
     * @returns {any} updated run
     */
    finishRun(runId, result) {
        const run = this.getRun(runId);
        const now = new Date();
        return this.updateRun(runId, {
            stage: result.stage,
            outcome: result.outcome,
            blocked_reason: result.reason ?? run.blocked_reason ?? null,
            finished_at: now.toISOString(),
            elapsed_ms: now.getTime() - new Date(run.created_at).getTime()
        });
    }

    /**
     * Append a structured event. Distinguishes model, integration and
     * environment facts through `actor`.
     * @param {string} runId run id
     * @param {{stage:string,outcome:string,actor:"agent"|"model"|"integration"|"environment"|"policy",summary?:string,action_id?:string,exit_code?:number|null,artifact?:string,elapsed_ms?:number,data?:any}} event event data
     * @returns {any} written event
     */
    event(runId, event) {
        const run = this.getRun(runId);
        const record = {
            run_id: runId,
            ticket: run.ticket?.key ?? null,
            stage: event.stage,
            timestamp: new Date().toISOString(),
            elapsed_ms: event.elapsed_ms ?? 0,
            outcome: event.outcome,
            actor: event.actor ?? "agent",
            action_id: event.action_id ?? null,
            summary: redact(event.summary ?? ""),
            exit_code: event.exit_code ?? null,
            artifact: event.artifact ?? null,
            ...(event.data !== undefined ? { data: JSON.parse(redact(JSON.stringify(event.data))) } : {})
        };
        appendJsonLine(run.paths.events, record);
        return record;
    }

    /**
     * Read all events for a run.
     * @param {string} runId run id
     * @returns {any[]} events
     */
    events(runId) {
        const run = this.getRun(runId);
        if (!fs.existsSync(run.paths.events)) return [];
        return fs.readFileSync(run.paths.events, "utf8")
            .split("\n")
            .filter(Boolean)
            .map(line => JSON.parse(line));
    }

    /**
     * Write a redacted artifact inside the run directory.
     * @param {string} runId run id
     * @param {string} relative path below the run directory
     * @param {string|Buffer} content content
     * @returns {string} absolute artifact path
     */
    writeArtifact(runId, relative, content) {
        const run = this.getRun(runId);
        const target = path.resolve(run.paths.run_dir, relative);
        const relativeToRun = path.relative(run.paths.run_dir, target);
        if (relativeToRun.startsWith("..") || path.isAbsolute(relativeToRun)) {
            throw new Error(`Artifact path escapes run directory: ${relative}`);
        }
        const data = Buffer.isBuffer(content) ? content : redact(String(content));
        atomicWriteFile(target, data);
        return target;
    }

    /**
     * List runs, newest first.
     * @returns {any[]} run summaries
     */
    listRuns() {
        const index = this.loadIndex();
        return Object.values(index.runs).sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
}
