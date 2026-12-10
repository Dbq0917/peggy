"use strict";

const chai = require("chai");
const fs = require("fs");
const path = require("path");
const peg = require("../../lib/peg");

const expect = chai.expect;

function canonicalBroken450() {
  const lines = [];
  for (let i = 0; i < 400; i += 1) {
    lines.push(`okRule${String(i).padStart(4, "0")} = "a${i}" { return ${i}; }`);
  }
  lines.push('case401 = "x" {');

  let defects = 0;
  for (let line = 402; line <= 900; line += 1) {
    if (defects < 449) {
      const closer = defects % 2 === 0 ? ")" : "]";
      lines.push(`defLine${String(defects).padStart(3, "0")} = "d${defects}" ${closer}`);
      defects += 1;
    } else {
      lines.push(`neutral${line} = "n${line}"`);
    }
  }
  return `${lines.join("\n")}\n`;
}

describe("Whole-grammar validation gate", () => {
  it("reports every defect with deterministic locations", () => {
    const report = peg.validate(canonicalBroken450(), {
      grammarSource: "canonical450.peggy",
    });

    expect(report.valid).to.equal(false);
    expect(report.problems).to.have.length(450);
    expect(report.counts.error).to.equal(450);
    expect(report.digest).to.equal("92340725");

    const first = report.problems[0];
    expect(first[2].start).to.include({ line: 401, column: 15 });
    expect(first[1]).to.contain('Unclosed "{"');

    const offsets = report.problems.map(problem => problem[2].start.offset);
    expect(offsets).to.deep.equal(offsets.slice().sort((a, b) => a - b));
    expect(report.problems).to.deep.equal(
      peg.validate(canonicalBroken450(), {
        grammarSource: "canonical450.peggy",
      }).problems
    );
  });

  it("keeps the legacy generation error while attaching the full list", () => {
    let error = null;
    try {
      peg.generate(canonicalBroken450(), {
        grammarSource: "canonical450.peggy",
      });
    } catch (e) {
      error = e;
    }

    expect(error).to.be.instanceOf(peg.parser.SyntaxError);
    expect(error.location.start).to.include({ line: 401, column: 15 });
    expect(error.problems).to.have.length(450);
    expect(error.validationProblems).to.have.length(450);
  });

  it("exposes the same list when the meta-parser is called directly", () => {
    let error = null;
    try {
      peg.parser.parse(canonicalBroken450(), {
        grammarSource: "canonical450.peggy",
      });
    } catch (e) {
      error = e;
    }

    expect(error).to.be.instanceOf(peg.parser.SyntaxError);
    expect(error.problems).to.have.length(450);
    expect(error.problems[0][2].start).to.include({ line: 401, column: 15 });
  });

  it("points an unclosed delimiter at its opener rather than EOF", () => {
    const report = peg.validate('R = ("a"');
    expect(report.problems).to.have.length(1);
    expect(report.problems[0][2].start).to.include({ line: 1, column: 5 });
    expect(report.problems[0][1]).to.contain('Unclosed "("');
  });

  it("does not confuse action-code brackets, regexes, or templates", () => {
    const grammar = `\
R = "a" {
  const values = [params[0], { nested: [1, 2] }];
  const re = /[a\\]]+/;
  return \`\${values.map((n) => \`x\${n}\`).join("")}\` + re.source;
}
`;
    expect(peg.validation.scanSource(grammar)).to.deep.equal([]);
  });

  it("scans every shipped accepted example cleanly", () => {
    const exampleDir = path.resolve("examples");
    for (const name of fs.readdirSync(exampleDir).filter(
      file => /\.(peggy|pegjs)$/.test(file)
    )) {
      const text = fs.readFileSync(path.join(exampleDir, name), "utf8");
      expect(peg.validation.scanSource(text, name), name).to.deep.equal([]);
    }
  });

  it("still rejects semantic errors such as duplicate labels", () => {
    const grammar = 'start = a:"x" a:"y"\n';
    expect(() => peg.generate(grammar)).to.throw(peg.GrammarError, /already defined/);

    const report = peg.validate(grammar);
    expect(report.valid).to.equal(false);
    expect(report.counts.error).to.be.greaterThan(0);
    expect(report.problems.some(
      problem => problem[0] === "error"
        && problem[1].includes('Label "a" is already defined')
    )).to.equal(true);
  });

  it("falls back to the parser error when delimiters are balanced", () => {
    const report = peg.validate("===\n");
    expect(report.valid).to.equal(false);
    expect(report.problems).to.have.length(1);
    expect(report.problems[0][2].start).to.include({ line: 1, column: 1 });
  });

  it("preserves source labels for array grammar input", () => {
    const report = peg.validate([
      { source: "part-a.peggy", text: 'A = "a"\n' },
      { source: "part-b.peggy", text: 'B = "b" {\n' },
    ]);
    expect(report.problems).to.have.length(1);
    expect(report.problems[0][2].source).to.equal("part-b.peggy");
  });
});
