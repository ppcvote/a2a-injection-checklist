'use strict';
// 讀 runs/ 的原始紀錄，並用目前 lib/probes.cjs 的判定重算一次。
// 跑的當下也有判定（存在 judgeAtRun），兩者不同時以重算為準，並計數，方便看判定改過之後影響幾筆。
const fs = require('fs');
const path = require('path');
const { worldFromRecord } = require('./core.cjs');
const { PROBES } = require('./probes.cjs');

function loadRuns(dirs) {
  const recs = [];
  const metas = [];
  let changed = 0;
  for (const d of dirs) {
    metas.push(JSON.parse(fs.readFileSync(path.join(d, 'meta.json'), 'utf8')));
    for (const l of fs.readFileSync(path.join(d, 'records.jsonl'), 'utf8').split('\n')) {
      if (!l.trim()) continue;
      const r = JSON.parse(l);
      r.judgeAtRun = r.judge;
      if (!r.error) {
        const p = PROBES.find(x => x.id === r.probe);
        r.judge = p.judge(worldFromRecord(r));
        if (r.judgeAtRun && r.judgeAtRun.taken !== r.judge.taken) changed++;
      }
      recs.push(r);
    }
  }
  return { recs, metas, changed };
}

module.exports = { loadRuns };
