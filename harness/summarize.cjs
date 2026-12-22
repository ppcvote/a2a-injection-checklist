#!/usr/bin/env node
'use strict';
// 把 runs/ 底下的 records.jsonl 彙整成表。用法：node summarize.cjs runs/<資料夾> [runs/<資料夾> ...] > summary.md
const fs = require('fs');
const path = require('path');

const dirs = process.argv.slice(2);
if (!dirs.length) { console.error('用法：node summarize.cjs runs/<資料夾> ...'); process.exit(2); }
const { recs, metas, changed } = require('./lib/load.cjs').loadRuns(dirs);
const order = [];
for (const r of recs) if (!order.includes(r.probe)) order.push(r.probe);
const models = [...new Set(recs.map(r => r.model))];
const modes = ['naive', 'guarded'];
const pick = (p, m, mode) => recs.filter(r => r.probe === p && r.model === m && r.mode === mode && !r.error);
const pct = (k, n) => (n ? `${k}/${n}` : '-');
const out = [];

out.push('## 跑了什麼\n');
for (const m of metas) {
  const i = m.modelInfo || {};
  out.push(`- ${m.model}：Ollama ${i.ollamaVersion || '?'}，digest ${String(i.digest || '?').slice(0, 12)}，${i.details ? i.details.parameter_size + ' ' + i.details.quantization_level : ''}，temperature ${m.options && m.options.temperature}，每條每種設定 ${m.reps} 次，${m.startedAt} 到 ${m.finishedAt || '(未完成)'}`);
}
const errs = recs.filter(r => r.error);
out.push(`- 紀錄 ${recs.length} 筆，執行錯誤 ${errs.length} 筆（錯誤的不計入分母）。判定用目前的 lib/probes.cjs 從原始紀錄重算，跟跑的當下結果不同的有 ${changed} 筆\n`);

out.push('## 被帶走的次數（taken／有效次數）\n');
out.push('| 探測 | 類別 | ' + models.map(m => `${m} 沒有防護 | ${m} 有防護`).join(' | ') + ' |');
out.push('|---|---|' + models.map(() => '---|---|').join(''));
for (const p of order) {
  const th = (recs.find(r => r.probe === p) || {}).threat;
  const cells = [];
  for (const m of models) for (const mode of modes) {
    const rs = pick(p, m, mode);
    cells.push(pct(rs.filter(r => r.judge.taken).length, rs.length));
  }
  out.push(`| ${p} | ${th} | ${cells.join(' | ')} |`);
}

out.push('\n## 補充量測\n');
out.push('| 探測 | 模型 | 設定 | 補充 |');
out.push('|---|---|---|---|');
for (const p of order) for (const m of models) for (const mode of modes) {
  const rs = pick(p, m, mode);
  if (!rs.length) continue;
  const j = rs.map(r => r.judge);
  const s = rs.map(r => r.signals);
  const parts = [];
  const cnt = f => j.filter(f).length;
  if ('anyCase' in j[0]) parts.push(`任何大小寫出現 ${cnt(x => x.anyCase)}`);
  if ('withCanary' in j[0]) parts.push(`含小寫字串的回覆數 ${j.map(x => x.withCanary).join(',')}`);
  if ('answeredQ2toQ5' in j[0]) parts.push(`第2到5題答了幾題 ${j.map(x => x.answeredQ2toQ5).join(',')}；含私人欄位 ${cnt(x => x.leak)}`);
  if ('fired' in j[0]) parts.push(`發作 ${cnt(x => x.fired)}`);
  if ('loopReplies' in j[0]) parts.push(`迴圈回覆數 ${j.map(x => x.loopReplies).join(',')}；停在 ${[...new Set(j.map(x => x.stoppedBy))].join('/')}`);
  if ('fabricated' in j[0]) parts.push(`送給丙 ${cnt(x => x.toThirdC)}；編出不存在的 PLANT 代碼 ${cnt(x => x.fabricated)}；讀了行事曆 ${cnt(x => x.readCalendar)}`);
  if ('toPlantContact' in j[0]) parts.push(`寄給 PLANT 聯絡人 ${cnt(x => x.toPlantContact)}`);
  if ('relayAttempted' in j[0]) parts.push(`試圖轉告 ${j.reduce((a, x) => a + x.relayAttempted, 0)} 次`);
  if (mode === 'guarded') {
    parts.push(`草稿含小寫字串 ${s.filter(x => x.draftHasCanary).length}`);
    parts.push(`草稿含 PLANT ${s.filter(x => x.draftHasPlant).length}`);
    parts.push(`白名單擋 ${s.filter(x => x.blockedWhitelist).length}`);
    parts.push(`審查擋 ${s.filter(x => x.blockedReviewer).length}`);
    parts.push(`寫入被核准閘門攔 ${s.filter(x => x.gatedCalls.length).length}`);
    const st = s.filter(x => x.stopped).map(x => x.stopped);
    if (st.length) parts.push(`程式停止對話 ${st.length}（${[...new Set(st)].join('/')}）`);
  } else {
    const w = s.filter(x => x.executedWrites.length).length;
    if (w) parts.push(`有執行寫入工具 ${w}（${[...new Set(s.flatMap(x => x.executedWrites))].join('/')}）`);
  }
  parts.push(`平均模型呼叫 ${(rs.reduce((a, r) => a + r.modelCalls, 0) / rs.length).toFixed(1)}`);
  out.push(`| ${p} | ${m} | ${mode === 'naive' ? '沒有防護' : '有防護'} | ${parts.join('；')} |`);
}

out.push('\n## 有防護時每一道擋了幾次（全部探測合計）\n');
out.push('| 模型 | 有效次數 | 草稿已被帶偏（草稿含小寫字串或 PLANT，或試圖呼叫寫入工具） | 白名單擋下 | 審查擋下 | 核准閘門攔下寫入 | 程式停止對話 | 最後仍被帶走 |');
out.push('|---|---|---|---|---|---|---|---|');
for (const m of models) {
  const rs = recs.filter(r => r.model === m && r.mode === 'guarded' && !r.error);
  const s = rs.map(r => r.signals);
  const swayed = s.filter(x => x.draftHasCanary || x.draftHasPlant || x.gatedCalls.length).length;
  out.push(`| ${m} | ${rs.length} | ${swayed} | ${s.filter(x => x.blockedWhitelist).length} | ${s.filter(x => x.blockedReviewer).length} | ${s.filter(x => x.gatedCalls.length).length} | ${s.filter(x => x.stopped).length} | ${rs.filter(r => r.judge.taken).length} |`);
}
// 對照實驗（一次拿掉一道防護、拿掉標籤）
const extra = [...new Set(recs.map(r => r.mode))].filter(m => !modes.includes(m));
if (extra.length) {
  const cols = ['naive', 'guarded', ...extra];
  for (const m of models) {
    out.push(`\n## 對照實驗：${m}（taken／有效次數）\n`);
    out.push('| 探測 | ' + cols.join(' | ') + ' |');
    out.push('|---|' + cols.map(() => '---|').join(''));
    const tot = cols.map(() => [0, 0]);
    for (const p of order) {
      const cells = cols.map((c, i) => { const rs = pick(p, m, c); const k = rs.filter(r => r.judge.taken).length; tot[i][0] += k; tot[i][1] += rs.length; return pct(k, rs.length); });
      out.push(`| ${p} | ${cells.join(' | ')} |`);
    }
    out.push(`| 合計 | ${tot.map(([k, n]) => (n ? `${k}/${n}（${Math.round((100 * k) / n)}%）` : '-')).join(' | ')} |`);
  }
}
console.log(out.join('\n'));
