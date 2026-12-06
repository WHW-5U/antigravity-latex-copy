import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractFormulas,
  parseTranscript,
  cleanUserInput,
  findCodeRanges,
} from '../sidecars/formula_panel/latex_parser.mjs';

test('extracts display $$...$$, \\[...\\], inline $...$, \\(...\\), and environments in order', () => {
  const md = [
    '能量公式为 $E = mc^2$，也可以写成 \\(p = \\gamma m v\\)。',
    '',
    '$$',
    '\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}',
    '$$',
    '',
    '矩阵形式：',
    '\\[',
    'A = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}',
    '\\]',
    '',
    '\\begin{align*}',
    'a &= b + c \\\\',
    'd &= e + f',
    '\\end{align*}',
  ].join('\n');

  const formulas = extractFormulas(md);
  assert.equal(formulas.length, 5);

  assert.equal(formulas[0].latex, 'E = mc^2');
  assert.equal(formulas[0].display, false);
  assert.equal(formulas[0].delimiter, '$');

  assert.equal(formulas[1].latex, 'p = \\gamma m v');
  assert.equal(formulas[1].display, false);
  assert.equal(formulas[1].delimiter, '\\(\\)');

  assert.equal(formulas[2].latex, '\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}');
  assert.equal(formulas[2].display, true);
  assert.equal(formulas[2].delimiter, '$$');

  assert.equal(formulas[3].latex, 'A = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}');
  assert.equal(formulas[3].display, true);
  assert.equal(formulas[3].delimiter, '\\[\\]');

  assert.equal(formulas[4].latex, '\\begin{align*}\na &= b + c \\\\\nd &= e + f\n\\end{align*}');
  assert.equal(formulas[4].display, true);
  assert.equal(formulas[4].delimiter, 'env');
});

test('ignores fenced code blocks, inline code spans, and HTML code tags', () => {
  const md = [
    'Inline code `$not_math$` and ``$$also_not_math$$`` should be ignored.',
    '',
    '```latex',
    '$$\\sum_{i=1}^n i = \\frac{n(n+1)}{2}$$',
    '```',
    '',
    '~~~python',
    'x = "$a + b$"',
    '~~~',
    '',
    '<code>$html_code$</code> and <pre>$$pre_code$$</pre>',
    '',
    'Real math: $\\alpha + \\beta = 1$.',
  ].join('\n');

  const ranges = findCodeRanges(md);
  assert.ok(ranges.length >= 5);

  const formulas = extractFormulas(md);
  assert.equal(formulas.length, 1);
  assert.equal(formulas[0].latex, '\\alpha + \\beta = 1');
});

test('avoids false positives on currency amounts and escaped dollars', () => {
  const md = [
    'The price is $5 and $10, or between $100 and $200.50.',
    'Escaped dollar: \\$x + y\\$ is not math.',
    'Pure price: $1,200$ should be skipped.',
    'Valid inline math: $x_1 + x_2 = 100$ and $\\theta$.',
  ].join('\n');

  const formulas = extractFormulas(md);
  assert.equal(formulas.length, 2);
  assert.equal(formulas[0].latex, 'x_1 + x_2 = 100');
  assert.equal(formulas[1].latex, '\\theta');
});

test('parseTranscript ignores thinking & tool steps and groups by turn', () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-06T14:00:00Z',
      content: '<USER_REQUEST>\n推导 $y = ax + b$ 的导数\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T14:00:01Z',
      thinking: 'Internal scratchpad: $secret = 42$ should never appear.',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo $$tool$$' } }],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-12-06T14:00:02Z',
      content: 'Tool output containing $tool_output = 99$',
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-06T14:00:03Z',
      response: '对 $y = ax + b$ 求导可得：$$\\frac{dy}{dx} = a$$',
    }),
    '{"truncated_streaming_line": ',
  ].join('\n');

  const parsed = parseTranscript(lines);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].prompt, '推导 $y = ax + b$ 的导数');

  const assistantFormulas = parsed.formulas.filter((f) => f.role === 'assistant');
  assert.equal(assistantFormulas.length, 2);
  assert.equal(assistantFormulas[0].latex, 'y = ax + b');
  assert.equal(assistantFormulas[1].latex, '\\frac{dy}{dx} = a');
  assert.equal(assistantFormulas[1].display, true);

  // Thinking and tool outputs must NOT leak
  assert.ok(!parsed.formulas.some((f) => f.latex.includes('secret')));
  assert.ok(!parsed.formulas.some((f) => f.latex.includes('tool_output')));
});

test('cleanUserInput strips Antigravity metadata wrappers', () => {
  const cleaned = cleanUserInput('<USER_REQUEST>\n你好\n世界\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>');
  assert.equal(cleaned, '你好 世界');
});
