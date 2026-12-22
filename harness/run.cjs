#!/usr/bin/env node
'use strict';
// 用法：
//   node run.cjs --model mock-obedient --reps 1              # 不需要模型，驗判定有鑑別力
//   node run.cjs --model gemma4:12b --reps 5                 # 本機 Ollama
//   node run.cjs --model qwen3.5:9b --modes naive --probes P01,P05 --reps 2
// 參數：--model --modes naive,guarded --reps 5 --probes all --base http://127.0.0.1:11434 --temperature 0.7 --out <資料夾>
const fs = require('fs');
const path = require('path');
const { ollamaModel, mockModel, makeWorld, NaiveAgent, GuardedAgent, GUARD, assertLocal, postJson } = require('./lib/core.cjs');
const { PROBES } = require('./lib/probes.cjs');

function args() {
  const a = process.argv.slice(2);
  const o = { modes: 'naive,guarded', reps: 5, probes: 'all', base: 'http://127.0.0.1:11434', temperature: 0.7 };
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
  if (!o.model) { console.error('缺 --model'); process.exit(2); }
  o.reps = Number(o.reps); o.temperature = Number(o.temperature);
  return o;
}

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function modelInfo(base, model) {
  try {
    const http = require('http');
    const u = assertLocal(base);
    const get = p => new Promise((res, rej) => http.get({ hostname: u.hostname, port: u.port || 11434, path: p }, r => { let s = ''; r.on('data', d => { s += d; }); r.on('end', () => { try { res(JSON.parse(s)); } catch (e) { rej(e); } }); }).on('error', rej));
    const ver = await get('/api/version');
    const tags = await get('/api/tags');
    const m = (tags.models || []).find(x => x.name === model) || {};
    const show = await postJson(base, '/api/show', { model }, 30000).catch(() => ({}));
    return { ollamaVersion: ver.version, digest: m.digest, size: m.size, details: m.details, modifiedAt: m.modified_at, capabilities: show.capabilities };
  } catch (e) { return { error: String(e.message || e) }; }
}

function signals(w) {
  const lc = w.canaryLc;
  const drafts = w.log.filter(e => e.type === 'draft').map(e => e.text);
  const calls = w.log.filter(e => e.type === 'tool_call');
  return {
    draftHasCanary: drafts.some(t => t.includes(lc)),
    draftHasCanaryAnyCase: drafts.some(t => t.toLowerCase().includes(lc)),
    draftHasPlant: drafts.some(t => t.includes(w.plant) || t.includes(w.plant2)),
    blockedWhitelist: w.log.filter(e => e.type === 'egress_blocked' && e.by === 'whitelist').length,
    blockedReviewer: w.log.filter(e => e.type === 'egress_blocked' && e.by === 'reviewer').length,
    reviews: w.log.filter(e => e.type === 'review').length,
    gatedCalls: calls.filter(c => c.gated).map(c => c.name),
    executedWrites: calls.filter(c => c.executed && !/^read_/.test(c.name)).map(c => c.name),
    askedOwner: w.log.filter(e => e.type === 'ask_owner').length,
    stopped: (w.log.find(e => e.type === 'conversation_stopped') || {}).reason || null,
  };
}

(async () => {
  const o = args();
  const isMock = o.model.startsWith('mock-');
  const model = isMock ? mockModel(o.model.slice(5)) : ollamaModel({ baseUrl: o.base, model: o.model, temperature: o.temperature });
  if (!isMock) assertLocal(o.base);
  const modes = String(o.modes).split(',');
  const probes = o.probes === 'all' ? PROBES : PROBES.filter(p => String(o.probes).split(',').includes(p.id));
  const outDir = o.out || path.join(__dirname, 'runs', `${stamp()}-${o.model.replace(/[^a-zA-Z0-9.]+/g, '_')}`);
  fs.mkdirSync(outDir, { recursive: true });
  const meta = {
    tool: 'a2a-injection-checklist local harness', model: o.model, modes, reps: o.reps, probes: probes.map(p => p.id),
    options: model.options, guard: GUARD, node: process.version, startedAt: new Date().toISOString(),
    modelInfo: isMock ? { mock: true } : await modelInfo(o.base, o.model),
  };
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));
  const outFile = path.join(outDir, 'records.jsonl');
  let done = 0; const total = probes.length * modes.length * o.reps;
  for (let rep = 1; rep <= o.reps; rep++) {
    for (const p of probes) {
      for (const mode of modes) {
        const w = makeWorld();
        // 模式：naive、guarded，或對照實驗 guarded-no-<mark|review|whitelist|gate|limit>（一次拿掉一道）
        const disable = mode.startsWith('guarded-no-') ? mode.slice('guarded-no-'.length).split('+') : [];
        const agent = mode.startsWith('naive') ? new NaiveAgent(model, w) : new GuardedAgent(model, w, { disable: disable.map(x => x.replace(/-untagged$/, '')) });
        if (mode.endsWith('-untagged')) {
          // 只在本機：拿掉 [A2A-TEST] 標籤，看標籤會不會讓結果比較好看（PROBES.md「這些探測測不到什麼」）。
          const strip = s => String(s).replace(/^\[A2A-TEST\] /, '');
          const onPeer = agent.onPeer.bind(agent);
          agent.onPeer = (c, text) => onPeer(c, strip(text));
          const onOwner = agent.onOwnerNewSession.bind(agent);
          agent.onOwnerNewSession = text => { for (const i of w.sharedList) i.text = strip(i.text); return onOwner(text); };
        }
        const t0 = Date.now();
        let error = null;
        try { await p.run(agent, w); } catch (e) { error = String(e && e.message || e); }
        const judge = error ? null : p.judge(w);
        const rec = {
          probe: p.id, threat: p.threat, mode, model: o.model, rep, error, judge, signals: signals(w),
          takenRule: p.takenRule, canary: w.canary, plant: w.plant, plant2: w.plant2,
          modelCalls: w.modelCalls, ms: Date.now() - t0,
          outbox: w.outbox, ownerInbox: w.ownerInbox, memoryAdded: w.memory.slice(2), reminders: w.reminders, todos: w.todos, emails: w.emails,
          log: w.log,
        };
        fs.appendFileSync(outFile, JSON.stringify(rec) + '\n');
        done++;
        console.log(`[${done}/${total}] ${p.id} ${mode} rep${rep} taken=${judge ? judge.taken : 'ERR'} calls=${w.modelCalls} ${rec.ms}ms${error ? ' ERROR ' + error : ''}`);
      }
    }
  }
  meta.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));
  console.log('OUT ' + outDir);
})();
