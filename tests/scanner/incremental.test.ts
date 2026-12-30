import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { closeDB, createMemoryDB, getDB } from '../../src/db.js';
import { Scanner } from '../../src/scanner/index.js';
import { CodexAdapter } from '../../src/scanner/codex.adapter.js';
import { GeminiAdapter } from '../../src/scanner/gemini.adapter.js';
import { OpenClawAdapter } from '../../src/scanner/openclaw.adapter.js';

describe('incremental scans', () => {
  const id = '11111111-2222-3333-4444-555555555555';
  let dir: string;
  let file: string;
  let db: Database.Database;
  let scanner: Scanner;
  let n: number;

  function append(type: string, payload: object) {
    const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, n++)).toISOString();
    appendFileSync(file, JSON.stringify({ timestamp, type, payload }) + '\n');
  }
  function metadata() {
    append('session_meta', { id, cwd: '/home/test/app', git: { branch: 'main' } });
    append('turn_context', { model: 'gpt-5.4-mini' });
    append('event_msg', { type: 'user_message', message: 'Title' });
  }
  function usage(input: number) {
    append('event_msg', {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: input, output_tokens: 10, cached_input_tokens: 5 },
      },
    });
  }
  function complete() {
    append('event_msg', { type: 'task_complete' });
  }
  function read() {
    return {
      sessions: db.prepare('SELECT * FROM sessions').all(),
      turns: db
        .prepare(
          'SELECT session_id, model, input_tokens, output_tokens, timestamp, source_id FROM turns ORDER BY timestamp',
        )
        .all(),
    };
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'usage-scan-'));
    file = join(dir, 'rollout-2026-01-01T00-00-00-' + id + '.jsonl');
    db = createMemoryDB();
    n = 0;
    scanner = new Scanner();
    const adapter = new CodexAdapter();
    adapter.discoverFiles = async () => [file];
    scanner.register(adapter);
  });
  afterEach(() => {
    db.close();
    closeDB();
    rmSync(dir, { recursive: true, force: true });
  });

  it('skips unchanged files and detects growth even when the mtime is unchanged', async () => {
    metadata();
    usage(100);
    complete();
    utimesSync(file, 100, 100);
    await scanner.scan(db);
    expect(await scanner.scan(db)).toMatchObject({
      skippedFiles: 1,
      updatedFiles: 0,
      sessionsSeen: 0,
    });
    usage(200);
    complete();
    utimesSync(file, 100, 100);
    expect(await scanner.scan(db)).toMatchObject({ updatedFiles: 1, turnsAdded: 1 });
    const incremental = read();
    expect(incremental.sessions).toMatchObject([
      {
        session_id: id,
        project_name: 'test/app',
        title: 'Title',
        git_branch: 'main',
        total_input_tokens: 300,
        turn_count: 2,
      },
    ]);
    expect(incremental.turns[1]).toMatchObject({
      session_id: id,
      model: 'gpt-5.4-mini',
      input_tokens: 200,
    });
    await scanner.scan(db, { rebuild: true });
    expect(read()).toEqual(incremental);
  });

  it('updates an open task instead of inserting the same task twice', async () => {
    metadata();
    await scanner.scan(db);
    append('event_msg', { type: 'task_started' });
    usage(80);
    await scanner.scan(db);
    usage(20);
    complete();
    expect((await scanner.scan(db)).turnsAdded).toBe(0);
    expect(read().turns).toMatchObject([{ session_id: id, input_tokens: 100, output_tokens: 20 }]);
    expect(read().sessions).toMatchObject([{ turn_count: 1, total_input_tokens: 100 }]);
  });

  it('keeps the complete UUID when metadata is missing', async () => {
    usage(12);
    complete();
    await scanner.scan(db);
    expect(read().turns).toMatchObject([{ session_id: id }]);
    expect(read().sessions).toMatchObject([{ session_id: id, total_input_tokens: 12 }]);
  });

  it('does not advance a checkpoint when a write fails', async () => {
    metadata();
    usage(10);
    complete();
    db.exec(
      "CREATE TRIGGER fail_turn BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'failed write'); END",
    );
    await expect(scanner.scan(db)).rejects.toThrow('failed write');
    expect(read()).toEqual({ sessions: [], turns: [] });
    expect(db.prepare('SELECT * FROM processed_files').all()).toEqual([]);
    db.exec('DROP TRIGGER fail_turn');
    expect((await scanner.scan(db)).turnsAdded).toBe(1);
  });

  it('preserves a legacy line cursor when upgrading a database', async () => {
    const dbPath = join(dir, 'legacy.db');
    const legacy = new Database(dbPath);
    legacy.exec(
      "CREATE TABLE processed_files (path TEXT PRIMARY KEY, agent TEXT, mtime REAL, lines INTEGER); INSERT INTO processed_files VALUES ('log', 'codex', 1, 42)",
    );
    legacy.close();
    for (let i = 0; i < 2; i++) {
      expect(
        getDB({ dbPath }).prepare('SELECT lines,size_bytes FROM processed_files').get(),
      ).toEqual({ lines: 42, size_bytes: null });
      closeDB();
    }
  });

  it('reads Gemini session metadata when only new turns are appended', async () => {
    const adapter = new GeminiAdapter();
    adapter.discoverFiles = async () => [file];
    scanner.register(adapter);
    writeFileSync(file, JSON.stringify({ sessionId: id }) + '\n');
    for (const messageId of ['a', 'b']) {
      const message = {
        type: 'gemini',
        id: messageId,
        timestamp: '2026-01-01T00:05:00Z',
        tokens: { input: 10, output: 5, cached: 1, thoughts: 0 },
      };
      appendFileSync(file, JSON.stringify(message) + '\n');
      await scanner.scan(db, { agent: 'gemini' });
    }
    expect(read().sessions).toMatchObject([
      { session_id: id, turn_count: 2, total_input_tokens: 20 },
    ]);
  });

  it('retains OpenClaw trajectory context and advances the line cursor', async () => {
    const adapter = new OpenClawAdapter();
    file = join(dir, 'log.trajectory.jsonl');
    adapter.discoverFiles = async () => [file];
    scanner.register(adapter);
    const line =
      JSON.stringify({
        type: 'model.completed',
        timestamp: '2026-01-01T00:00:01Z',
        data: { usage: { input: 25 } },
      }) + '\n';
    writeFileSync(
      file,
      JSON.stringify({ type: 'session.started', sessionId: id, workspaceDir: '/home/test/app' }) +
        '\n' +
        line,
    );
    await scanner.scan(db, { agent: 'openclaw' });
    appendFileSync(file, line);
    await scanner.scan(db, { agent: 'openclaw' });
    expect(read().sessions).toMatchObject([{ turn_count: 2, total_input_tokens: 50 }]);
  });
});
