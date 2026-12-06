/**
 * Pure ESM LaTeX formula extractor & Antigravity transcript parser.
 * Zero external dependencies.
 */

const MATH_ENVIRONMENTS = new Set([
  'equation', 'equation*',
  'align', 'align*', 'aligned',
  'gather', 'gather*', 'gathered',
  'multline', 'multline*',
  'flalign', 'flalign*',
  'eqnarray', 'eqnarray*',
  'split',
  'cases', 'dcases',
  'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix',
]);

/**
 * Count consecutive backslashes immediately before `index`.
 */
function countPrecedingBackslashes(text, index) {
  let count = 0;
  let i = index - 1;
  while (i >= 0 && text[i] === '\\') {
    count++;
    i--;
  }
  return count;
}

function isEscaped(text, index) {
  return countPrecedingBackslashes(text, index) % 2 === 1;
}

/**
 * Compute excluded index ranges for fenced code blocks, inline code spans,
 * and HTML <pre>/<code> tags so code snippets are never misparsed as LaTeX.
 *
 * @param {string} text
 * @returns {Array<[number, number]>} sorted non-overlapping [start, end) ranges
 */
export function findCodeRanges(text) {
  const ranges = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    // 1. Check fenced code block at start of line (up to 3 leading spaces)
    const atLineStart = i === 0 || text[i - 1] === '\n';
    if (atLineStart) {
      let lead = i;
      while (lead < len && lead - i < 3 && text[lead] === ' ') lead++;
      const ch = text[lead];
      if (ch === '`' || ch === '~') {
        let fenceLen = 0;
        while (lead + fenceLen < len && text[lead + fenceLen] === ch) fenceLen++;
        if (fenceLen >= 3) {
          // Ensure info string for backtick fences does not contain backticks (CommonMark)
          const lineEnd = text.indexOf('\n', lead + fenceLen);
          const infoStr = lineEnd === -1 ? text.slice(lead + fenceLen) : text.slice(lead + fenceLen, lineEnd);
          if (ch === '~' || !infoStr.includes('`')) {
            const blockStart = i;
            let cursor = lineEnd === -1 ? len : lineEnd + 1;
            let blockEnd = len;
            while (cursor < len) {
              const nextNl = text.indexOf('\n', cursor);
              const rawLine = nextNl === -1 ? text.slice(cursor) : text.slice(cursor, nextNl);
              const trimmed = rawLine.replace(/\r$/, '');
              const closeMatch = trimmed.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
              if (closeMatch && closeMatch[1][0] === ch && closeMatch[1].length >= fenceLen) {
                blockEnd = nextNl === -1 ? len : nextNl + 1;
                break;
              }
              cursor = nextNl === -1 ? len : nextNl + 1;
            }
            ranges.push([blockStart, blockEnd]);
            i = blockEnd;
            continue;
          }
        }
      }
    }

    // 2. Inline code span (`...`)
    if (text[i] === '`' && !isEscaped(text, i)) {
      let ticks = 0;
      while (i + ticks < len && text[i + ticks] === '`') ticks++;
      const start = i;
      let j = i + ticks;
      let found = -1;
      while (j < len) {
        if (text[j] === '`') {
          let closeTicks = 0;
          while (j + closeTicks < len && text[j + closeTicks] === '`') closeTicks++;
          if (closeTicks === ticks) {
            found = j + closeTicks;
            break;
          }
          j += closeTicks;
          continue;
        }
        j++;
      }
      if (found !== -1) {
        ranges.push([start, found]);
        i = found;
        continue;
      }
      i += ticks;
      continue;
    }

    // 3. HTML <pre>...</pre> or <code>...</code>
    if (text[i] === '<') {
      const rest = text.slice(i, i + 12).toLowerCase();
      if (rest.startsWith('<pre>') || rest.startsWith('<pre ') || rest.startsWith('<code>') || rest.startsWith('<code ')) {
        const tag = rest.startsWith('<pre') ? 'pre' : 'code';
        const closeTag = `</${tag}>`;
        const closeIdx = text.toLowerCase().indexOf(closeTag, i + tag.length + 1);
        if (closeIdx !== -1) {
          const end = closeIdx + closeTag.length;
          ranges.push([i, end]);
          i = end;
          continue;
        }
      }
    }

    i++;
  }

  return ranges;
}

/**
 * Extract clean surrounding text snippet around [start, end).
 */
function extractContext(text, start, end) {
  const paraStart = Math.max(0, text.lastIndexOf('\n\n', start));
  const nextPara = text.indexOf('\n\n', end);
  const paraEnd = nextPara === -1 ? text.length : nextPara;

  const beforeRaw = text.slice(Math.max(paraStart, start - 60), start);
  const afterRaw = text.slice(end, Math.min(paraEnd, end + 60));

  const clean = (s) =>
    s
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const before = clean(beforeRaw);
  const after = clean(afterRaw);

  const beforeClip = before.length > 36 ? '…' + before.slice(-36) : before;
  const afterClip = after.length > 36 ? after.slice(0, 36) + '…' : after;

  if (!beforeClip && !afterClip) return '';
  return `${beforeClip} [公式] ${afterClip}`.trim();
}

/**
 * Decide whether an inline `$...$` candidate looks like real LaTeX math
 * rather than plain currency text (e.g., `$100` or `$5.99`).
 */
function isPlausibleInlineMath(body, charBeforeOpen, charAfterClose) {
  if (!body || !body.trim()) return false;
  // Standard Pandoc/KaTeX rule: no leading/trailing space right next to $
  if (/^\s/.test(body) || /\s$/.test(body)) return false;
  // Do not span paragraph breaks
  if (body.includes('\n\n') || body.includes('\r\n\r\n')) return false;
  // Closing $ immediately followed by a digit (e.g., "$5 and $10") is currency
  if (charAfterClose && /[0-9]/.test(charAfterClose)) return false;
  // Opening $ immediately preceded by an alphanumeric or backslash in weird tokens like foo$bar$
  if (charBeforeOpen && /[0-9]/.test(charBeforeOpen)) return false;
  // Pure currency amount like "100", "1,234.56", "50k", "3.5M" without math syntax
  if (/^\d[\d,]*(\.\d+)?\s*[kKmMbB%]?$/.test(body)) return false;
  return true;
}

/**
 * Extract all LaTeX formulas from a Markdown string in exact order.
 *
 * @param {string} markdown
 * @returns {Array<{
 *   latex: string,
 *   display: boolean,
 *   delimiter: '$$' | '\\[\\]' | '\\(\\)' | '$' | 'env',
 *   start: number,
 *   end: number,
 *   context: string
 * }>}
 */
export function extractFormulas(markdown) {
  if (typeof markdown !== 'string' || markdown.length === 0) return [];

  const text = markdown.replace(/\r\n/g, '\n');
  const codeRanges = findCodeRanges(text);
  const results = [];

  let rangeIdx = 0;
  const skipCodeAt = (pos) => {
    while (rangeIdx < codeRanges.length && codeRanges[rangeIdx][1] <= pos) {
      rangeIdx++;
    }
    if (rangeIdx < codeRanges.length && pos >= codeRanges[rangeIdx][0] && pos < codeRanges[rangeIdx][1]) {
      return codeRanges[rangeIdx][1];
    }
    return -1;
  };

  const overlapsCode = (start, end) => {
    for (const [cs, ce] of codeRanges) {
      if (ce <= start) continue;
      if (cs >= end) break;
      return true;
    }
    return false;
  };

  const len = text.length;
  let i = 0;

  while (i < len) {
    const jumped = skipCodeAt(i);
    if (jumped !== -1) {
      i = jumped;
      continue;
    }

    // 1. Display math: $$ ... $$
    if (text[i] === '$' && text[i + 1] === '$' && !isEscaped(text, i)) {
      let j = i + 2;
      let closeIdx = -1;
      while (j < len - 1) {
        if (text[j] === '$' && text[j + 1] === '$' && !isEscaped(text, j)) {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx !== -1 && !overlapsCode(i, closeIdx + 2)) {
        const latex = text.slice(i + 2, closeIdx).trim();
        if (latex) {
          results.push({
            latex,
            display: true,
            delimiter: '$$',
            start: i,
            end: closeIdx + 2,
            context: extractContext(text, i, closeIdx + 2),
          });
        }
        i = closeIdx + 2;
        continue;
      }
      i += 2;
      continue;
    }

    // 2. Display math: \[ ... \]
    if (text[i] === '\\' && text[i + 1] === '[' && !isEscaped(text, i)) {
      let j = i + 2;
      let closeIdx = -1;
      while (j < len - 1) {
        if (text[j] === '\\' && text[j + 1] === ']' && !isEscaped(text, j)) {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx !== -1 && !overlapsCode(i, closeIdx + 2)) {
        const latex = text.slice(i + 2, closeIdx).trim();
        if (latex) {
          results.push({
            latex,
            display: true,
            delimiter: '\\[\\]',
            start: i,
            end: closeIdx + 2,
            context: extractContext(text, i, closeIdx + 2),
          });
        }
        i = closeIdx + 2;
        continue;
      }
      i += 2;
      continue;
    }

    // 3. Inline math: \( ... \)
    if (text[i] === '\\' && text[i + 1] === '(' && !isEscaped(text, i)) {
      let j = i + 2;
      let closeIdx = -1;
      while (j < len - 1) {
        if (text[j] === '\\' && text[j + 1] === ')' && !isEscaped(text, j)) {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx !== -1 && !overlapsCode(i, closeIdx + 2)) {
        const latex = text.slice(i + 2, closeIdx).trim();
        if (latex && !latex.includes('\n\n')) {
          results.push({
            latex,
            display: false,
            delimiter: '\\(\\)',
            start: i,
            end: closeIdx + 2,
            context: extractContext(text, i, closeIdx + 2),
          });
        }
        i = closeIdx + 2;
        continue;
      }
      i += 2;
      continue;
    }

    // 4. Top-level LaTeX math environment: \begin{align}...\end{align}
    if (text[i] === '\\' && text.startsWith('\\begin{', i) && !isEscaped(text, i)) {
      const envEndBrace = text.indexOf('}', i + 7);
      if (envEndBrace !== -1 && envEndBrace - (i + 7) <= 32) {
        const envName = text.slice(i + 7, envEndBrace);
        if (MATH_ENVIRONMENTS.has(envName)) {
          const endToken = `\\end{${envName}}`;
          const closeIdx = text.indexOf(endToken, envEndBrace + 1);
          if (closeIdx !== -1 && !overlapsCode(i, closeIdx + endToken.length)) {
            const endPos = closeIdx + endToken.length;
            const latex = text.slice(i, endPos).trim();
            results.push({
              latex,
              display: true,
              delimiter: 'env',
              start: i,
              end: endPos,
              context: extractContext(text, i, endPos),
            });
            i = endPos;
            continue;
          }
        }
      }
    }

    // 5. Inline math: $ ... $
    if (text[i] === '$' && text[i + 1] !== '$' && !isEscaped(text, i)) {
      let j = i + 1;
      let closeIdx = -1;
      while (j < len) {
        if (text[j] === '\n' && text[j + 1] === '\n') break;
        if (text[j] === '$' && !isEscaped(text, j)) {
          // Make sure this isn't the start of $$
          if (text[j + 1] === '$') {
            break;
          }
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx !== -1 && !overlapsCode(i, closeIdx + 1)) {
        const rawBody = text.slice(i + 1, closeIdx);
        const charBefore = i > 0 ? text[i - 1] : '';
        const charAfter = closeIdx + 1 < len ? text[closeIdx + 1] : '';
        if (isPlausibleInlineMath(rawBody, charBefore, charAfter)) {
          results.push({
            latex: rawBody.trim(),
            display: false,
            delimiter: '$',
            start: i,
            end: closeIdx + 1,
            context: extractContext(text, i, closeIdx + 1),
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    i++;
  }

  return results;
}

/**
 * Clean user prompt text from Antigravity's <USER_REQUEST> wrapper.
 */
export function cleanUserInput(raw) {
  if (typeof raw !== 'string') return '';
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const body = match ? match[1] : raw;
  return body.replace(/\s+/g, ' ').trim();
}

/**
 * Extract the visible assistant response text from a transcript step.
 * Intentionally ignores `thinking`, `tool_calls`, and tool-output steps.
 */
export function extractStepAssistantText(step) {
  if (!step || typeof step !== 'object') return '';
  const type = String(step.type || '').toUpperCase();
  const source = String(step.source || '').toUpperCase();

  // Never parse tool results or system messages as chat responses
  if (type === 'GENERIC' || type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') {
    return '';
  }

  if (type === 'PLANNER_RESPONSE' || type === 'NOTIFY_USER' || type === 'ASSISTANT_MESSAGE' || source === 'MODEL') {
    for (const key of ['modified_response', 'response', 'content', 'text', 'message']) {
      if (typeof step[key] === 'string' && step[key].trim().length > 0) {
        return step[key];
      }
    }
  }
  return '';
}

/**
 * Parse an Antigravity `transcript_full.jsonl` / `transcript.jsonl` string into
 * structured turns and extracted LaTeX formulas.
 *
 * @param {string} jsonlText
 */
export function parseTranscript(jsonlText) {
  const lines = typeof jsonlText === 'string' ? jsonlText.split(/\r?\n/) : [];
  const turns = [];
  const allFormulas = [];

  let currentTurn = null;
  let turnNumber = 0;
  let globalIdx = 0;
  let firstUserPrompt = '';

  const ensureTurn = (createdAt) => {
    if (!currentTurn) {
      turnNumber++;
      currentTurn = {
        turnNumber,
        prompt: '',
        createdAt: createdAt || '',
        formulas: [],
      };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let step;
    try {
      step = JSON.parse(line);
    } catch {
      // Ignore partial trailing line while transcript is actively streaming
      continue;
    }

    const type = String(step.type || '').toUpperCase();
    const createdAt = typeof step.created_at === 'string' ? step.created_at : '';

    if (type === 'USER_INPUT') {
      const prompt = cleanUserInput(step.content || step.text || '');
      if (!firstUserPrompt && prompt) firstUserPrompt = prompt;
      turnNumber++;
      currentTurn = {
        turnNumber,
        prompt,
        createdAt,
        formulas: [],
      };
      turns.push(currentTurn);

      // Also extract user formulas (tagged role: 'user') for optional filtering
      const userFormulas = extractFormulas(prompt);
      for (const f of userFormulas) {
        globalIdx++;
        const item = {
          id: `f-${globalIdx}`,
          index: globalIdx,
          turnNumber,
          stepIndex: step.step_index ?? null,
          role: 'user',
          createdAt,
          ...f,
        };
        currentTurn.formulas.push(item);
        allFormulas.push(item);
      }
      continue;
    }

    const assistantText = extractStepAssistantText(step);
    if (!assistantText) continue;

    const extracted = extractFormulas(assistantText);
    if (extracted.length === 0) continue;

    const turn = ensureTurn(createdAt);
    for (const f of extracted) {
      globalIdx++;
      const item = {
        id: `f-${globalIdx}`,
        index: globalIdx,
        turnNumber: turn.turnNumber,
        stepIndex: step.step_index ?? null,
        role: 'assistant',
        createdAt,
        ...f,
      };
      turn.formulas.push(item);
      allFormulas.push(item);
    }
  }

  const turnsWithFormulas = turns.filter((t) => t.formulas.length > 0);
  const assistantCount = allFormulas.filter((f) => f.role === 'assistant').length;
  const displayCount = allFormulas.filter((f) => f.display).length;

  return {
    title: firstUserPrompt ? (firstUserPrompt.length > 60 ? firstUserPrompt.slice(0, 60) + '…' : firstUserPrompt) : '当前对话',
    turns: turnsWithFormulas,
    formulas: allFormulas,
    stats: {
      total: allFormulas.length,
      assistant: assistantCount,
      user: allFormulas.length - assistantCount,
      display: displayCount,
      inline: allFormulas.length - displayCount,
    },
  };
}
