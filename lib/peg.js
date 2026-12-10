"use strict";

const GrammarError = require("./grammar-error");
const GrammarLocation = require("./grammar-location");
const asts = require("./compiler/asts.js");
const compiler = require("./compiler");
const parser = require("./parser");
const validation = require("./validation");
const { version: VERSION } = require("./version");

const rawParse = parser.parse;
let parserGateInstalled = false;

/**
 * Attach the complete structural defect list to meta-parser syntax errors.
 * This is intentionally a wrapper around the generated parser: its success
 * path, error class, message and location are untouched.
 */
function installParserGate() {
  if (parserGateInstalled) {
    return;
  }
  parserGateInstalled = true;
  parser.parse = function parse(text, options) {
    try {
      return rawParse.call(this, text, options);
    } catch (error) {
      if (error && error.name === "SyntaxError") {
        const source = options && options.grammarSource;
        const problems = validation.scanSource(text, source);
        if (problems.length > 0) {
          error.problems = problems;
          error.validationProblems = problems;
        }
      }
      throw error;
    }
  };
}

installParserGate();

const RESERVED_WORDS = [
  // Reserved keywords as of ECMAScript 2015
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",

  // Special constants
  "null",
  "true",
  "false",

  // These are always reserved:
  "enum",

  // The following are only reserved when they are found in strict mode code
  // Peggy generates code in strict mode, so they are applicable
  "implements",
  "interface",
  "let",
  "package",
  "private",
  "protected",
  "public",
  "static",
  "yield",

  // The following are only reserved when they are found in module code:
  "await",

  // The following are reserved as future keywords by ECMAScript 1..3
  // specifications, but not any more in modern ECMAScript. We don't need these
  // because the code-generation of Peggy only targets ECMAScript >= 5.
  //
  // - abstract
  // - boolean
  // - byte
  // - char
  // - double
  // - final
  // - float
  // - goto
  // - int
  // - long
  // - native
  // - short
  // - synchronized
  // - throws
  // - transient
  // - volatile

  // These are not reserved keywords, but using them as variable names is problematic.
  "arguments", // Conflicts with a special variable available inside functions.
  "eval", // Redeclaring eval() is prohibited in strict mode

  // A few identifiers have a special meaning in some contexts without being
  // reserved words of any kind. These we don't need to worry about as they can
  // all be safely used as variable names.
  //
  // - as
  // - async
  // - from
  // - get
  // - of
  // - set
];

/**
 * Normalize the grammar argument accepted by `generate`/`validate` into the
 * array of `{ source, text }` documents used by the parser and gate.
 *
 * @param {string | Array<{source?: import("./peg").GrammarSource, text: string}>} grammar
 * @param {import("./peg").GrammarSource} [grammarSource]
 * @returns {Array<{source?: import("./peg").GrammarSource, text: string}>}
 */
function normalizeGrammarInput(grammar, grammarSource) {
  if (Array.isArray(grammar)) {
    return grammar;
  }
  return [{ source: grammarSource, text: grammar }];
}

const peg = {
  // Peggy version (filled in by /tools/release).
  VERSION,
  /**
   * Default list of reserved words. Contains list of currently and future
   * JavaScript (ECMAScript 2015) reserved words.
   *
   * @see https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Lexical_grammar#reserved_words
   */
  RESERVED_WORDS,
  GrammarError,
  GrammarLocation,
  parser,
  compiler,
  validation,

  /**
   * Run the whole-grammar validation gate.
   *
   * Unlike {@link peg.generate}, this never stops at the first syntax defect:
   * the structural scanner collects every delimiter/lexical problem in every
   * source document with precise line/column locations, and the full compile
   * pipeline is still run so semantic problems (undefined rules, duplicate
   * labels, ...) are reported through the same `problems` tuple list.
   *
   * The conclusion (`valid` and `digest`) is deterministic for a given input.
   *
   * @param {string | Array<{source?: import("./peg").GrammarSource, text: string}>} grammar
   * @param {import("./peg").ParserBuildOptions & {grammarSource?: import("./peg").GrammarSource}} [options]
   * @returns {{valid: boolean, problems: import("./peg").Problem[], digest: string, counts: {error: number, warning: number, info: number}}}
   */
  validate(grammar, options) {
    options = options !== undefined ? options : {};
    const sources = normalizeGrammarInput(grammar, options.grammarSource);
    const structural = validation.scanSources(sources);

    try {
      // Force AST output so validation does not evaluate the generated parser,
      // while still exercising every compiler pass (including checks).
      peg.generate(sources, { ...options, output: "ast" });
    } catch (error) {
      if (error instanceof GrammarError) {
        const problems = Array.isArray(error.problems)
          && error.problems.length > 0
          ? error.problems.slice()
          : [/** @type {import("./peg").Problem} */(["error", error.message, error.location])];
        return validation.makeReport(problems);
      }
      if (error && error.name === "SyntaxError" && error.location) {
        // The structural scanner owns the complete list.  When it could not
        // identify anything (e.g. an unexpected token with balanced
        // delimiters), fall back to the parser's single structured error.
        const problems = structural.length > 0
          ? structural
          : [/** @type {import("./peg").Problem} */(["error", error.message, error.location])];
        return validation.makeReport(problems);
      }
      throw error;
    }

    return validation.makeReport(structural);
  },

  // Generates a parser from a specified grammar and returns it.
  //
  // The grammar must be a string in the format described by the meta-grammar in
  // the parser.pegjs file.
  //
  // Throws |peg.parser.SyntaxError| if the grammar contains a syntax error or
  // |peg.GrammarError| if it contains a semantic error. Note that not all
  // errors are detected during the generation and some may protrude to the
  // generated parser and cause its malfunction.
  generate(grammar, options) {
    options = options !== undefined ? options : {};

    function copyPasses(passes) {
      const converted = {};
      Object.keys(passes).forEach(stage => {
        converted[stage] = passes[stage].slice();
      });

      return converted;
    }

    const plugins = "plugins" in options ? options.plugins : [];
    const config = {
      parser: peg.parser,
      passes: copyPasses(peg.compiler.passes),
      reservedWords: peg.RESERVED_WORDS.slice(),
    };

    plugins.forEach(p => { p.use(config, options); });

    if (!Array.isArray(grammar)) {
      grammar = [{
        source: options.grammarSource,
        text: grammar,
      }];
    }

    const parsedGrammars = (() => {
      try {
        return grammar.map(({ source, text }) => (
          config.parser.parse(text, {
            grammarSource: source,
            reservedWords: config.reservedWords,
          })
        ));
      } catch (parseError) {
        // Scanning is deliberately lazy: successful generation keeps its
        // original memory/time profile.  On failure, attach the complete
        // structural list without changing the thrown error itself.  For a
        // single source the parser wrapper already scanned it.
        const scanProblems = grammar.length === 1
          && Array.isArray(parseError.validationProblems)
          ? parseError.validationProblems
          : validation.scanSources(grammar);
        const legacyProblem = /** @type {import("./peg").Problem} */([
          "error",
          parseError.message,
          parseError.location,
        ]);
        parseError.problems = scanProblems.length > 0
          ? scanProblems
          : [legacyProblem];
        parseError.validationProblems = scanProblems;
        throw parseError;
      }
    })();

    const combined = asts.combine(parsedGrammars);

    return peg.compiler.compile(
      combined,
      config.passes,
      options
    );
  },
};

module.exports = peg;
