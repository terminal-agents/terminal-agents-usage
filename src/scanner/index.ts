import * as fs from 'node:fs';
import type Database from 'better-sqlite3';
import type { AgentAdapter } from './base-adapter.js';
import type { ScanResult, ProcessedFileRecord, ParseOutput } from './types.js';

export interface ScannerOptions {
  /** Specific agent to scan (omit for all) */
  agent?: string;
  /** Clear existing data for the agent(s) and re-scan from scratch */
  rebuild?: boolean;
}

/**
 * Scanner orchestrator — runs all registered adapters and writes to DB.
 */
export class Scanner {
  private adapters: Map<string, AgentAdapter> = new Map();

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.agent, adapter);
  }

  getAdapter(agent: string): AgentAdapter | undefined {
    return this.adapters.get(agent);
  }

  listAgents(): string[] {
    return [...this.adapters.keys()];
  }

  async scan(db: Database.Database, opts: ScannerOptions = {}): Promise<ScanResult> {
    const result: ScanResult = {
      newFiles: 0,
      updatedFiles: 0,
      skippedFiles: 0,
      turnsAdded: 0,
      sessionsSeen: 0,
    };

    const agentsToScan = opts.agent ? [opts.agent] : [...this.adapters.keys()];

    if (opts.rebuild) {
      for (const agentName of agentsToScan) {
        db.prepare('DELETE FROM processed_files WHERE agent = ?').run(agentName);
        db.prepare('DELETE FROM turns WHERE agent = ?').run(agentName);
        db.prepare('DELETE FROM sessions WHERE agent = ?').run(agentName);
      }
    }

    for (const agentName of agentsToScan) {
      const adapter = this.adapters.get(agentName);
      if (!adapter) {
        console.warn(`Unknown agent: ${agentName}, skipping`);
        continue;
      }

      const agentResult = await this.scanAgent(db, adapter);
      result.newFiles += agentResult.newFiles;
      result.updatedFiles += agentResult.updatedFiles;
      result.skippedFiles += agentResult.skippedFiles;
      result.turnsAdded += agentResult.turnsAdded;
      result.sessionsSeen += agentResult.sessionsSeen;
    }

    return result;
  }

  private async scanAgent(db: Database.Database, adapter: AgentAdapter): Promise<ScanResult> {
    const result: ScanResult = {
      newFiles: 0,
      updatedFiles: 0,
      skippedFiles: 0,
      turnsAdded: 0,
      sessionsSeen: 0,
    };

    const files = await adapter.discoverFiles();

    // Get processed files state
    const processedMap = this.getProcessedFiles(db, adapter.agent);

    const insertProcessed = db.prepare(
      `INSERT OR REPLACE INTO processed_files (path, agent, mtime, lines, size_bytes) VALUES (?, ?, ?, ?, ?)`,
    );

    const upsertSession = db.prepare(`
      INSERT OR REPLACE INTO sessions (
        session_id, agent, project_name, title, first_timestamp, last_timestamp,
        git_branch, total_input_tokens, total_output_tokens,
        total_cache_read, total_cache_creation, model, model_provider, turn_count
      ) VALUES (
        @session_id, @agent, @project_name, @title, @first_timestamp, @last_timestamp,
        @git_branch, @total_input_tokens, @total_output_tokens,
        @total_cache_read, @total_cache_creation, @model, @model_provider, @turn_count
      )
    `);

    const insertTurn = db.prepare(`
      INSERT OR IGNORE INTO turns (
        agent, session_id, timestamp, model, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, tool_name, cwd, source_id
      ) VALUES (
        @agent, @session_id, @timestamp, @model, @input_tokens, @output_tokens,
        @cache_read_tokens, @cache_creation_tokens, @tool_name, @cwd, @source_id
      )
    `);

    // An unfinished Codex task has the same source ID when its final totals arrive.
    const updateTask = db.prepare(`
      UPDATE turns SET input_tokens = @input_tokens, output_tokens = @output_tokens,
        cache_read_tokens = @cache_read_tokens, cache_creation_tokens = @cache_creation_tokens,
        model = @model, cwd = @cwd
      WHERE agent = @agent AND source_id = @source_id
    `);
    const removeSkeleton = db.prepare("DELETE FROM turns WHERE agent = 'codex' AND source_id = ?");
    const refreshSession = db.prepare(`
      UPDATE sessions SET (
        total_input_tokens, total_output_tokens, total_cache_read, total_cache_creation,
        turn_count, first_timestamp, last_timestamp
      ) = (
        SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
          COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_creation_tokens), 0),
          COUNT(*), COALESCE(MIN(timestamp), ''), COALESCE(MAX(timestamp), '')
        FROM turns WHERE agent = @agent AND session_id = @session_id
      ) WHERE agent = @agent AND session_id = @session_id
    `);

    // Commit data and its cursor together. An interrupted scan can retry this file.
    const saveFile = db.transaction((filepath: string, stat: fs.Stats, parsed: ParseOutput) => {
      for (const session of parsed.sessions) upsertSession.run(session);
      for (const turn of parsed.turns) {
        const isCodexTask = turn.agent === 'codex' && turn.source_id?.startsWith('codex-task-');
        if (isCodexTask) removeSkeleton.run('codex-rollout-' + turn.session_id);
        if (insertTurn.run(turn).changes) result.turnsAdded++;
        else if (isCodexTask) updateTask.run(turn);
      }
      for (const session of parsed.sessions) refreshSession.run(session);
      result.sessionsSeen += parsed.sessions.length;
      insertProcessed.run(filepath, adapter.agent, stat.mtimeMs, parsed.lineCount, stat.size);
    });

    for (const filepath of files) {
      // Strip adapter-specific prefixes for filesystem ops; keep for adapter dispatch
      let realPath = filepath;
      for (const prefix of ['@@index@@']) {
        if (realPath.startsWith(prefix)) {
          realPath = realPath.slice(prefix.length);
          break;
        }
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(realPath);
      } catch {
        continue;
      }

      const prev = processedMap.get(filepath);

      if (prev && prev.mtime === stat.mtimeMs && prev.size_bytes === stat.size) {
        result.skippedFiles++;
        continue;
      }

      // Old OpenClaw cursors were always zero and turns had no deduplication ID.
      // Seed the new cursor without re-inserting a known unchanged file.
      if (
        prev?.size_bytes === null &&
        prev.mtime === stat.mtimeMs &&
        adapter.agent === 'openclaw'
      ) {
        const { lineCount } = await adapter.parseFile(filepath);
        insertProcessed.run(filepath, adapter.agent, stat.mtimeMs, lineCount, stat.size);
        result.skippedFiles++;
        continue;
      }
      if (!prev) {
        result.newFiles++;
      } else {
        result.updatedFiles++;
      }

      const appended = prev && (prev.size_bytes === null || stat.size >= prev.size_bytes);
      const parsed = appended
        ? await adapter.parseNewLines(filepath, prev.lines)
        : await adapter.parseFile(filepath);
      saveFile(filepath, stat, parsed);
    }

    return result;
  }

  private getProcessedFiles(
    db: Database.Database,
    agent: string,
  ): Map<string, ProcessedFileRecord> {
    const map = new Map<string, ProcessedFileRecord>();
    const rows = db
      .prepare('SELECT path, agent, mtime, lines, size_bytes FROM processed_files WHERE agent = ?')
      .all(agent) as ProcessedFileRecord[];

    for (const row of rows) {
      map.set(row.path, row);
    }
    return map;
  }
}
