import type Database from 'better-sqlite3';
import type { SessionRecord } from '../scanner/types.js';

type UsageRow = {
  day: string;
  agent: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_creation: number;
  turns: number;
};

export function getWebDashboardData(db: Database.Database) {
  // All models (for filter UI)
  const modelRows = db
    .prepare(
      `
      SELECT COALESCE(model, 'unknown') as model
      FROM turns
      GROUP BY model
      ORDER BY SUM(input_tokens + output_tokens) DESC
    `,
    )
    .all() as { model: string }[];
  const allModels = modelRows.map((r) => r.model);

  // All agents
  const agentRows = db.prepare(`SELECT agent FROM turns GROUP BY agent ORDER BY agent`).all() as {
    agent: string;
  }[];
  const allAgents = agentRows.map((r) => r.agent);

  // Daily per-model (all history, client filters)
  const dailyRows = db
    .prepare(
      `
      SELECT
        date(timestamp) as day,
        agent,
        COALESCE(model, 'unknown') as model,
        SUM(input_tokens) as input_tokens,
        SUM(output_tokens) as output_tokens,
        SUM(cache_read_tokens) as cache_read,
        SUM(cache_creation_tokens) as cache_creation,
        COUNT(*) as turns
      FROM turns
      WHERE date(timestamp) IS NOT NULL
      GROUP BY day, agent, model
      ORDER BY day, agent, model
    `,
    )
    .all() as UsageRow[];

  const dailyByModel = dailyRows.map((r) => ({
    day: r.day,
    agent: r.agent,
    model: r.model,
    input: r.input_tokens || 0,
    output: r.output_tokens || 0,
    cache_read: r.cache_read || 0,
    cache_creation: r.cache_creation || 0,
    turns: r.turns || 0,
  }));

  // Hourly per-day per-model
  const hourlyRows = db
    .prepare(
      `
      SELECT
        date(timestamp) as day,
        CAST(strftime('%H', timestamp) AS INTEGER) as hour,
        agent,
        COALESCE(model, 'unknown') as model,
        SUM(output_tokens) as output,
        COUNT(*) as turns
      FROM turns
      WHERE date(timestamp) IS NOT NULL
      GROUP BY day, hour, agent, model
      ORDER BY day, hour, agent, model
    `,
    )
    .all() as {
    day: string;
    hour: number;
    agent: string;
    model: string;
    output: number;
    turns: number;
  }[];

  const hourlyByModel = hourlyRows.map((r) => ({
    day: r.day,
    hour: r.hour ?? 0,
    agent: r.agent,
    model: r.model,
    output: r.output || 0,
    turns: r.turns || 0,
  }));

  // Keep day, model and session identity for filtering and distinct counts.
  // The numeric key is local to this response, so no full session IDs are exposed.
  const dailyBySession = db
    .prepare(
      `
      SELECT date(t.timestamp) AS day, t.agent, COALESCE(t.model, 'unknown') AS model,
        COALESCE(s.project_name, 'unknown') AS project,
        DENSE_RANK() OVER (ORDER BY t.agent, t.session_id) AS session_key,
        SUM(t.input_tokens) AS input, SUM(t.output_tokens) AS output,
        SUM(t.cache_read_tokens) AS cache_read, SUM(t.cache_creation_tokens) AS cache_creation,
        COUNT(*) AS turns
      FROM turns t LEFT JOIN sessions s ON t.session_id = s.session_id AND t.agent = s.agent
      WHERE date(t.timestamp) IS NOT NULL
      GROUP BY day, t.agent, t.session_id, t.model, project
      ORDER BY day, project
    `,
    )
    .all() as {
    day: string;
    agent: string;
    model: string;
    project: string;
    session_key: number;
    input: number;
    output: number;
    cache_read: number;
    cache_creation: number;
    turns: number;
  }[];

  // Keep the existing API's one row per project per day, including unique sessions.
  const projects = new Map<
    string,
    {
      day: string;
      project: string;
      input: number;
      output: number;
      cache_read: number;
      cache_creation: number;
      keys: Set<number>;
    }
  >();
  for (const row of dailyBySession) {
    const key = row.day + '/' + row.project;
    let totals = projects.get(key);
    if (!totals) {
      totals = {
        day: row.day,
        project: row.project,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_creation: 0,
        keys: new Set(),
      };
      projects.set(key, totals);
    }
    totals.input += row.input;
    totals.output += row.output;
    totals.cache_read += row.cache_read;
    totals.cache_creation += row.cache_creation;
    totals.keys.add(row.session_key);
  }
  const dailyByProject = Array.from(projects.values(), ({ keys, ...row }) => ({
    ...row,
    sessions: keys.size,
  }));

  // All sessions
  const sessionRows = db
    .prepare(
      `
      SELECT
        session_id, agent, project_name, title, first_timestamp, last_timestamp,
        total_input_tokens, total_output_tokens,
        total_cache_read, total_cache_creation, model, turn_count, git_branch
      FROM sessions
      ORDER BY last_timestamp DESC
    `,
    )
    .all() as SessionRecord[];

  const sessionsAll = sessionRows.map((r) => {
    let durationMin = 0;
    try {
      const t1 = new Date(r.first_timestamp.replace('Z', '+00:00'));
      const t2 = new Date(r.last_timestamp.replace('Z', '+00:00'));
      durationMin = Math.round(((t2.getTime() - t1.getTime()) / 60000) * 10) / 10;
    } catch {
      /* keep 0 */
    }

    return {
      session_id: r.session_id.slice(0, 8),
      agent: r.agent,
      project: r.project_name || 'unknown',
      branch: r.git_branch || '',
      title: r.title || '',
      last: (r.last_timestamp || '').slice(0, 16).replace('T', ' '),
      last_date: (r.last_timestamp || '').slice(0, 10),
      duration_min: durationMin,
      model: r.model || 'unknown',
      turns: r.turn_count || 0,
      input: r.total_input_tokens || 0,
      output: r.total_output_tokens || 0,
      cache_read: r.total_cache_read || 0,
      cache_creation: r.total_cache_creation || 0,
    };
  });

  return {
    all_models: allModels,
    all_agents: allAgents,
    daily_by_model: dailyByModel,
    daily_by_project: dailyByProject,
    daily_by_session: dailyBySession,
    hourly_by_model: hourlyByModel,
    sessions_all: sessionsAll,
    generated_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
}
