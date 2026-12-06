import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFormulaSidecarServer } from '../sidecars/formula_panel/server.mjs';

function makeTempBrain() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-latex-copy-test-'));
  const convId = '11111111-2222-3333-4444-555555555555';
  const logsDir = path.join(root, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
  const initialLines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-06T14:10:00Z',
      content: '<USER_REQUEST>\n写出贝叶斯定理\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T14:10:02Z',
      response: '贝叶斯定理：\n$$P(A|B) = \\frac{P(B|A)P(A)}{P(B)}$$',
    }),
  ].join('\n') + '\n';
  fs.writeFileSync(transcriptPath, initialLines, 'utf-8');

  // Add a markdown artifact with a formula
  fs.writeFileSync(
    path.join(root, 'brain', convId, 'notes.md'),
    '# 笔记\n\n正态分布密度函数：$$f(x) = \\frac{1}{\\sqrt{2\\pi}\\sigma} e^{-\\frac{(x-\\mu)^2}{2\\sigma^2}}$$\n',
    'utf-8',
  );

  return { root, convId, transcriptPath };
}

test('sidecar server serves UI, enforces token auth, returns formulas & artifacts, and streams SSE updates', async () => {
  const { root, convId, transcriptPath } = makeTempBrain();
  const token = 'test-secret-token';
  const { server, closeAll } = createFormulaSidecarServer({
    appDataDir: root,
    brainDir: path.join(root, 'brain'),
    token,
    pollIntervalMs: 120,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health endpoint
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    // 2. HTML rewrites asset URLs with token & conversationId
    const htmlRes = await fetch(`${baseUrl}/ui.html?token=${token}&conversationId=${convId}`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes(`/app.js?token=${token}&conversationId=${convId}`));
    assert.ok(html.includes(`/styles.css?token=${token}&conversationId=${convId}`));

    // 3. Unauthorized API call is rejected with 401
    const unauthRes = await fetch(`${baseUrl}/api/formulas?conversationId=${convId}`);
    assert.equal(unauthRes.status, 401);

    // 4. Authorized /api/formulas returns chat + artifact formulas
    const formulasRes = await fetch(`${baseUrl}/api/formulas?conversationId=${convId}`, {
      headers: { 'X-Sidecar-Token': token },
    });
    assert.equal(formulasRes.status, 200);
    const data = await formulasRes.json();
    assert.equal(data.conversationId, convId);
    assert.equal(data.formulas.length, 1);
    assert.equal(data.formulas[0].latex, 'P(A|B) = \\frac{P(B|A)P(A)}{P(B)}');
    assert.equal(data.artifacts.length, 1);
    assert.equal(data.artifacts[0].filename, 'notes.md');
    assert.equal(data.artifacts[0].formulaCount, 1);

    // 5. SSE live update pushes newly appended formulas automatically
    const abortCtrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?conversationId=${convId}&token=${token}`, {
      signal: abortCtrl.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    const readNextDataEvent = async () => {
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error('SSE closed prematurely');
        buf += decoder.decode(value, { stream: true });
        const idx = buf.indexOf('\n\n');
        if (idx !== -1) {
          const chunk = buf.slice(0, idx);
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) return JSON.parse(dataLine.slice(6));
          buf = buf.slice(idx + 2);
        }
      }
    };

    const firstEvent = await readNextDataEvent();
    assert.equal(firstEvent.formulas.length, 1);

    // Append a new assistant reply with another formula
    const extraStep = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T14:11:00Z',
      response: '欧拉恒等式：$e^{i\\pi} + 1 = 0$',
    }) + '\n';
    fs.appendFileSync(transcriptPath, extraStep, 'utf-8');

    const secondEvent = await readNextDataEvent();
    assert.equal(secondEvent.formulas.length, 2);
    assert.equal(secondEvent.formulas[1].latex, 'e^{i\\pi} + 1 = 0');

    abortCtrl.abort();
  } finally {
    closeAll();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
