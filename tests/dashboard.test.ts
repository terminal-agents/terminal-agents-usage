import { describe, expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { createMemoryDB } from '../src/db.js';
import { getWebDashboardData } from '../src/dashboard/data.js';
import { queryDashboard, queryWeek } from '../src/dashboard/queries.js';
import { getDashboardHTML } from '../src/web/dashboard-page.js';
import { calcCost, getPricing, BUILTIN_PRICING } from '../src/pricing/billing.js';

function dashboardScript() {
  return getDashboardHTML().split('<script>')[1].split('\nloadData();')[0];
}

describe('dashboard totals and pricing', () => {
  it('includes today and six prior UTC dates, excluding future rows', () => {
    const db = createMemoryDB();
    try {
      const add = db.prepare("INSERT INTO turns(timestamp,agent) VALUES(date('now',?),?)");
      for (let i = -7; i <= 1; i++) add.run(i + ' days', 'codex');
      add.run('0 days', 'claude');
      expect(queryWeek(db, 'codex')).toHaveLength(7);
      expect(queryDashboard(db).week).toHaveLength(8);
      expect(queryWeek(db, 'claude')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('uses exact calendar windows in the browser', () => {
    const ranges = runInNewContext(dashboardScript() + "\n['7d','30d','90d'].map(getRangeBounds)");
    expect(
      ranges.map(
        ({ start, end }: { start: string; end: string }) =>
          (Date.parse(end) - Date.parse(start)) / 86400000 + 1,
      ),
    ).toEqual([7, 30, 90]);
  });

  it('uses the longest pricing prefix in the module and the browser', () => {
    const model = 'gpt-5.4-mini-2026-03-17';
    expect(getPricing(model, {})).toEqual(BUILTIN_PRICING['gpt-5.4-mini']);
    const cost = calcCost(model, 1e6, 0, 0, 0, {});
    expect(cost).toBe(0.375);
    expect(runInNewContext(dashboardScript() + '\ncalcCost(model,1e6,0,0,0)', { model })).toBe(
      cost,
    );
  });

  it('attributes a session spanning UTC days to its actual dates without double counting sessions', () => {
    const db = createMemoryDB();
    try {
      db.exec(`
        INSERT INTO sessions (session_id,agent,project_name,first_timestamp,last_timestamp,total_input_tokens)
        VALUES ('s1','codex','project','2026-01-01T23:00:00Z','2026-01-02T00:05:00Z',300);
        INSERT INTO turns (timestamp,session_id,agent,model,input_tokens)
        VALUES ('2026-01-02T07:00:00+08:00','s1','codex','gpt-5.4',100),
               ('2026-01-02T00:05:00Z','s1','codex','gpt-5.4-mini',200);
      `);
      const data = getWebDashboardData(db);
      expect(data.daily_by_project).toMatchObject([
        { day: '2026-01-01', project: 'project', sessions: 1, input: 100 },
        { day: '2026-01-02', project: 'project', input: 200 },
      ]);
      const result = runInNewContext(
        dashboardScript() +
          `
        rawData=data;
        selectedModels=new Set(data.all_models);
        selectedAgents=new Set(data.all_agents);
        selectedRange='all';
        usageView='project';
        const result={};
        renderStats=t=>{result.totals=t};
        renderDailyChart=(days,series)=>{result.series=series};
        renderAgentChart=renderProjectPie=renderProjectUsageMatrix=()=>{};
        applyFilter();
        result;
      `,
        { data, document: { getElementById: () => ({}) } },
      );
      expect(result.totals).toMatchObject({ sessions: 1, turns: 2, input: 300 });
      expect(result.series).toMatchObject([{ label: 'project', tokens: [100, 200] }]);
    } finally {
      db.close();
    }
  });
});
