// @ts-check
"use strict";

/**
 * Whole-grammar validation gate.
 *
 * Peggy's meta-parser is a strict PEG parser: it stops at the first syntax
 * failure, and for an unclosed action block the failure location can collapse
 * to end of input.  That is useful for parsing, but not for a validation gate
 * that must list every independent defect in a template.
 *
 * This module is a linear-time structural scan.  It understands the lexical
 * shell of Peggy grammars (strings, comments, character classes and action
 * code) and reports every delimiter/lexical problem it can identify, ordered
 * by source offset.  It never throws on malformed input and never retains
 * per-run state, so repeated runs produce the same report and digest.
 *
 * The strict parser remains the accept/reject authority for generation.  The
 * gate is additive: it supplies the complete defect list when generation
 * fails, but does not change the original thrown error class, message, or
 * location.
 */

/** @typedef {import("./peg").Problem} Problem */
/** @typedef {import("./peg").LocationRange} LocationRange */
/** @typedef {import("./parser").GrammarSource} GrammarSource */

const OPEN_TO_CLOSE = Object.freeze({
  "{": "}",
  "(": ")",
  "[": "]",
});

const CLOSE_TO_OPEN = Object.freeze({
  "}": "{",
  ")": "(",
  "]": "[",
});

const LINE_TERMINATORS = new Set(["\n", "\r", "\u2028", "\u2029"]);

// Keywords after which a slash starts a regular expression rather than a
// division operator.  This is intentionally small; identifiers that are not
// in this set are treated as expression values.
const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

/**
 * Build the sorted offsets where each line starts.  Line numbering matches
 * the meta-parser: `\n`, `\r\n`, `\r`, U+2028 and U+2029 all break lines.
 *
 * @param {string} text
 * @returns {number[]}
 */
function buildLineStarts(text) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n") {
      lineStarts.push(i + 1);
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") {
        i += 1;
      }
      lineStarts.push(i + 1);
    } else if (ch === "\u2028" || ch === "\u2029") {
      lineStarts.push(i + 1);
    }
  }
  return lineStarts;
}

/**
 * @param {string} text
 * @param {number[]} lineStarts
 * @param {number} offset
 * @param {GrammarSource|undefined} source
 * @param {number} [length]
 * @returns {LocationRange}
 */
function locate(text, lineStarts, offset, source, length = 1) {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid] <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const line = low + 1;
  const column = offset - lineStarts[low] + 1;
  const endOffset = Math.min(offset + length, text.length);
  return {
    source,
    start: { offset, line, column },
    end: {
      offset: endOffset,
      line,
      column: column + (endOffset - offset),
    },
  };
}

/**
 * FNV-1a 32-bit hash rendered as eight hex characters.  The digest only has
 * to be stable for a given conclusion list; it is not a security hash.
 *
 * @param {string} value
 * @returns {string}
 */
function fnv1aHex(value) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Scan one grammar source and return every structural problem found.
 *
 * Problems are standard Peggy problem tuples:
 * `["error", message, location, diagnostics?]`.  They are ordered by source
 * offset so the first entry is always the first defect in the file and the
 * result is identical across repeated runs.
 *
 * @param {string} text Grammar source text.
 * @param {GrammarSource} [source] Location source label (file name etc.).
 * @returns {Problem[]}
 */
function scanSource(text, source) {
  const input = String(text ?? "");
  const lineStarts = buildLineStarts(input);
  /** @type {Array<{ch: string, offset: number}>} */
  const stack = [];
  /** @type {Array<{seq: number, problem: Problem, offset: number}>} */
  const findings = [];
  let seq = 0;
  let state = "normal";
  let tokenStart = 0;
  let stringQuote = "";
  let canStartRegex = false;
  let braceDepth = 0;
  let i = 0;

  /**
   * @param {string} message
   * @param {number} offset
   * @param {number} [length]
   */
  function report(message, offset, length = 1) {
    const location = locate(input, lineStarts, offset, source, length);
    findings.push({
      seq: seq += 1,
      offset,
      problem: /** @type {Problem} */(["error", message, location]),
    });
  }

  /**
   * @param {string} ch
   * @param {number} offset
   */
  function pushFrame(ch, offset) {
    stack.push({ ch, offset });
    if (ch === "{") {
      braceDepth += 1;
    }
  }

  /**
   * @returns {{ch: string, offset: number}|undefined}
   */
  function popFrame() {
    const frame = stack.pop();
    if (frame && frame.ch === "{") {
      braceDepth -= 1;
    }
    return frame;
  }

  /**
   * Remove the nearest matching opener deeper in the stack.  Frames above it
   * stay open and will be reported at end of input, so a bad closer cannot
   * swallow later defects.
   *
   * @param {string} ch
   * @returns {boolean}
   */
  function removeMatching(ch) {
    for (let depth = stack.length - 1; depth >= 0; depth -= 1) {
      if (stack[depth].ch === ch) {
        if (ch === "{") {
          braceDepth -= 1;
        }
        stack.splice(depth, 1);
        return true;
      }
    }
    return false;
  }

  /**
   * Consume a JavaScript regular expression literal.  Returns the offset just
   * after the closing slash and flags, or -1 when the slash was not a
   * complete regular expression.
   *
   * @param {number} start
   * @returns {number}
   */
  function scanRegexLiteral(start) {
    let j = start + 1;
    let inClass = false;
    while (j < input.length) {
      const ch = input[j];
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (LINE_TERMINATORS.has(ch)) {
        return -1;
      }
      if (inClass) {
        if (ch === "]") {
          inClass = false;
        }
        j += 1;
        continue;
      }
      if (ch === "[") {
        inClass = true;
        j += 1;
        continue;
      }
      if (ch === "/") {
        j += 1;
        while (j < input.length && /[a-z]/i.test(input[j])) {
          j += 1;
        }
        return j;
      }
      j += 1;
    }
    return -1;
  }

  /**
   * @param {number} start
   * @returns {number}
   */
  function scanIdentifier(start) {
    let j = start + 1;
    while (j < input.length && /[$\w\u0080-\uFFFF]/u.test(input[j])) {
      j += 1;
    }
    return j;
  }

  /**
   * @param {number} start
   * @returns {number}
   */
  function scanNumber(start) {
    let j = start + 1;
    while (j < input.length && /[0-9A-Za-z_$]/.test(input[j])) {
      j += 1;
    }
    return j;
  }

  while (i < input.length) {
    const ch = input[i];

    if (state === "line-comment") {
      if (LINE_TERMINATORS.has(ch)) {
        state = "normal";
      }
      i += 1;
      continue;
    }

    if (state === "block-comment") {
      if (ch === "*" && input[i + 1] === "/") {
        state = "normal";
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (state === "string") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === stringQuote) {
        state = "normal";
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (LINE_TERMINATORS.has(ch)) {
        const line = locate(input, lineStarts, tokenStart, source).start.line;
        report(
          `Unterminated string literal started at line ${line}: `
            + "the string must close before the line ends.",
          tokenStart
        );
        state = "normal";
        continue;
      }
      i += 1;
      continue;
    }

    if (state === "template") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        state = "normal";
        canStartRegex = false;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (state === "class") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "]") {
        popFrame();
        state = "normal";
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (LINE_TERMINATORS.has(ch)) {
        report(
          "Unterminated character class: expected \"]\" before the line ends.",
          tokenStart
        );
        popFrame();
        state = "normal";
        continue;
      }
      i += 1;
      continue;
    }

    // Normal state.
    if (ch === "/" && input[i + 1] === "/") {
      state = "line-comment";
      i += 2;
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      tokenStart = i;
      state = "block-comment";
      i += 2;
      continue;
    }
    if (ch === "/" && braceDepth > 0 && canStartRegex) {
      const regexEnd = scanRegexLiteral(i);
      if (regexEnd === -1) {
        report(
          "Unterminated regular expression: expected \"/\" before the line ends.",
          i
        );
        while (i < input.length && !LINE_TERMINATORS.has(input[i])) {
          i += 1;
        }
      } else {
        i = regexEnd;
        canStartRegex = false;
      }
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      tokenStart = i;
      stringQuote = ch;
      state = ch === "`" ? "template" : "string";
      canStartRegex = false;
      i += 1;
      continue;
    }
    if (ch === "[") {
      if (braceDepth === 0) {
        pushFrame(ch, i);
        tokenStart = i;
        state = "class";
      } else {
        // Inside action code a bracket is a JavaScript array/index bracket,
        // not a Peggy character class.
        pushFrame(ch, i);
        canStartRegex = true;
      }
      i += 1;
      continue;
    }
    if (ch === "{" || ch === "(") {
      pushFrame(ch, i);
      canStartRegex = true;
      i += 1;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      const wanted = CLOSE_TO_OPEN[ch];
      const top = stack[stack.length - 1];
      if (top && top.ch === wanted) {
        popFrame();
      } else {
        report(
          `Unexpected closing "${ch}"`
            + ` without a matching "${wanted}".`,
          i
        );
        removeMatching(wanted);
      }
      canStartRegex = false;
      i += 1;
      continue;
    }
    if (ch === ".") {
      canStartRegex = false;
      i += 1;
      continue;
    }
    if (/[$\p{ID_Start}_]/u.test(ch)) {
      const end = scanIdentifier(i);
      const word = input.slice(i, end);
      canStartRegex = braceDepth > 0 && REGEX_PREFIX_KEYWORDS.has(word);
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i = scanNumber(i);
      canStartRegex = false;
      continue;
    }
    if (/[,;:?!&|+\-*%^~=<>]/.test(ch)) {
      canStartRegex = true;
      i += 1;
      continue;
    }
    i += 1;
  }

  if (state === "block-comment") {
    report("Unterminated block comment: expected \"*/\".", tokenStart, 2);
  } else if (state === "string") {
    report(
      "Unterminated string literal: expected the closing quote before end of input.",
      tokenStart
    );
  } else if (state === "template") {
    report(
      "Unterminated template literal: expected the closing quote before end of input.",
      tokenStart
    );
  } else if (state === "class") {
    report(
      "Unterminated character class: expected \"]\" before end of input.",
      tokenStart
    );
    popFrame();
  }

  for (const frame of stack) {
    const opener = locate(input, lineStarts, frame.offset, source);
    const expected = OPEN_TO_CLOSE[
      /** @type {keyof typeof OPEN_TO_CLOSE} */(frame.ch)
    ];
    report(
      `Unclosed "${frame.ch}" opened at line ${opener.start.line}, `
        + `column ${opener.start.column}: expected "${expected}" `
        + "before end of input.",
      frame.offset
    );
  }

  findings.sort((a, b) => (a.offset - b.offset) || (a.seq - b.seq));
  return findings.map(entry => entry.problem);
}

/**
 * Scan several `{ source, text }` documents in order.
 *
 * @param {Array<{source?: GrammarSource, text: string}>} sources
 * @returns {Problem[]}
 */
function scanSources(sources) {
  /** @type {Problem[]} */
  const all = [];
  for (const entry of sources) {
    all.push(...scanSource(entry.text, entry.source));
  }
  return all;
}

/**
 * Count problems by severity.
 *
 * @param {Problem[]} problems
 * @returns {{error: number, warning: number, info: number}}
 */
function countProblems(problems) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const problem of problems) {
    if (problem[0] === "error" || problem[0] === "warning" || problem[0] === "info") {
      counts[problem[0]] += 1;
    }
  }
  return counts;
}

/**
 * Build a stable digest of a problem list.  Two runs over the same source
 * produce the same digest even if object identity differs.
 *
 * @param {Problem[]} problems
 * @returns {string}
 */
function digestProblems(problems) {
  const canonical = problems.map(([severity, message, location]) => {
    const start = location?.start;
    const end = location?.end;
    const locationSource = (
      location?.source === undefined || location?.source === null
    )
      ? ""
      : String(location.source);
    return [
      severity,
      message,
      locationSource,
      start?.line ?? "",
      start?.column ?? "",
      end?.line ?? "",
      end?.column ?? "",
    ].join("|");
  }).join("\n");
  return fnv1aHex(canonical);
}

/**
 * Build the deterministic gate report for an already-collected problem list
 * (which may come from the structural scanner or from compiler sessions).
 *
 * @param {Problem[]} problems
 * @returns {{valid: boolean, problems: Problem[], digest: string, counts: {error: number, warning: number, info: number}}}
 */
function makeReport(problems) {
  const list = Array.isArray(problems) ? problems : [];
  const counts = countProblems(list);
  return {
    valid: counts.error === 0,
    problems: list,
    digest: digestProblems(list),
    counts,
  };
}

/**
 * Run the standalone structural gate over one or more source documents.
 *
 * @param {string | Array<{source?: GrammarSource, text: string}>} grammar
 * @param {GrammarSource} [grammarSource] Used when `grammar` is a string.
 * @returns {{valid: boolean, problems: Problem[], digest: string, counts: {error: number, warning: number, info: number}}}
 */
function validateStructure(grammar, grammarSource) {
  const sources = typeof grammar === "string"
    ? [{ source: grammarSource, text: grammar }]
    : grammar;
  return makeReport(scanSources(sources));
}

module.exports = {
  scanSource,
  scanSources,
  countProblems,
  digestProblems,
  makeReport,
  validateStructure,
};
