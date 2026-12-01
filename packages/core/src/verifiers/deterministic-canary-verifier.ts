/**
 * Deterministic Canary Verifier
 *
 * Replaces stochastic formatting prefix tags (e.g. "Jacobi speaking,") with
 * non-intrusive multi-layer deterministic integrity verification:
 * 1. Verbatim Quote & Byte Offset Checks: verifies model citations exist in context.
 * 2. Typed Arithmetic Reconciliation: recalculates financial figures and totals.
 * 3. Code Syntax & Structural Invariant Checks: validates syntax and balanced structures.
 */

export interface QuoteVerificationResult {
  passed: boolean;
  totalQuotes: number;
  matchedQuotes: number;
  ungroundedQuotes: string[];
}

export interface ArithmeticDiscrepancy {
  expression: string;
  claimed: number;
  actual: number;
  error: number;
}

export interface ArithmeticVerificationResult {
  passed: boolean;
  totalEquations: number;
  reconciledEquations: number;
  discrepancies: ArithmeticDiscrepancy[];
}

export interface CodeSyntaxVerificationResult {
  passed: boolean;
  totalBlocks: number;
  syntaxErrors: string[];
}

export interface CanaryVerificationReport {
  passed: boolean;
  applicableChecks: number;
  confidenceScore?: number; // Anomaly score for applicable checks, not calibrated accuracy.
  quotes: QuoteVerificationResult;
  arithmetic: ArithmeticVerificationResult;
  codeSyntax: CodeSyntaxVerificationResult;
  anomaliesCount: number;
  failureSummary?: string;
}

export class DeterministicCanaryVerifier {
  private static instance: DeterministicCanaryVerifier;

  static getInstance(): DeterministicCanaryVerifier {
    if (!DeterministicCanaryVerifier.instance) {
      DeterministicCanaryVerifier.instance = new DeterministicCanaryVerifier();
    }
    return DeterministicCanaryVerifier.instance;
  }

  /**
   * 1. Verbatim Quote Verification:
   * Extracts substantive quotation marks ("..." or “...”) from the model output
   * and verifies whether they exist literally in the source context.
   */
  verifyQuoteIntegrity(output: string, contextSources: string[] = []): QuoteVerificationResult {
    if (!output || !contextSources.length) {
      return { passed: true, totalQuotes: 0, matchedQuotes: 0, ungroundedQuotes: [] };
    }

    const combinedContext = contextSources.join("\n\n");
    const combinedContextLower = combinedContext.toLowerCase();
    const proseOutput = output.replace(/```[\s\S]*?```/g, "");

    // Match quoted strings at least 16 chars long to avoid single words or common phrases
    const quoteRegex = /["“]([^"”\n\r]{16,})["”]/g;
    const matches: string[] = [];
    let match: RegExpExecArray | null;

    while ((match = quoteRegex.exec(proseOutput)) !== null) {
      const candidate = match[1]?.trim();
      if (candidate && candidate.length >= 16) {
        matches.push(candidate);
      }
    }

    if (matches.length === 0) {
      return { passed: true, totalQuotes: 0, matchedQuotes: 0, ungroundedQuotes: [] };
    }

    const ungroundedQuotes: string[] = [];
    let matchedCount = 0;

    for (const quote of matches) {
      // Check exact or normalized case match in context
      if (
        combinedContext.includes(quote) ||
        combinedContextLower.includes(quote.toLowerCase())
      ) {
        matchedCount++;
      } else {
        ungroundedQuotes.push(quote);
      }
    }

    const passed = ungroundedQuotes.length === 0;
    return {
      passed,
      totalQuotes: matches.length,
      matchedQuotes: matchedCount,
      ungroundedQuotes
    };
  }

  /**
   * 2. Typed Arithmetic Reconciliation:
   * Extracts arithmetic formulas and statements ($1,200 + $300 = $1,500, multi-term
   * unit-economics sums/products, and percentage ratios) and computes ground truth
   * with standard operator precedence to detect hallucinated calculations without
   * misparsing multi-term equations or numeric range labels.
   */
  verifyArithmeticReconciliation(output: string): ArithmeticVerificationResult {
    if (!output) {
      return { passed: true, totalEquations: 0, reconciledEquations: 0, discrepancies: [] };
    }

    const proseOutput = output.replace(/```[\s\S]*?```/g, "");
    const termPattern = String.raw`\\?[$€£]?\s*\d[\d,]*(?:\.\d+)?%?`;
    const equationRegex = new RegExp(
      `((?:${termPattern}\\s*[+\\-*/×÷]\\s*)+${termPattern})\\s*=\\s*(-?\\s*${termPattern})`,
      "g"
    );
    const tokenRegex = new RegExp(
      `(${termPattern})|\\s*([+\\-*/×÷])\\s*`,
      "g"
    );

    const discrepancies: ArithmeticDiscrepancy[] = [];
    let totalEquations = 0;
    let reconciledEquations = 0;

    let match: RegExpExecArray | null;
    while ((match = equationRegex.exec(proseOutput)) !== null) {
      const fullMatch = match[0] ?? "";
      const lhsStr = match[1] ?? "";
      const rhsStr = match[2] ?? "";
      const matchStart = match.index;
      const matchEnd = matchStart + fullMatch.length;

      const lineStart = proseOutput.lastIndexOf("\n", matchStart - 1) + 1;
      const nextNewline = proseOutput.indexOf("\n", matchEnd);
      const lineEnd = nextNewline === -1 ? proseOutput.length : nextNewline;
      const rawPrefix = proseOutput.slice(lineStart, matchStart);
      const cleanedPrefix = rawPrefix.replace(/^\s*(?:>\s*)*(?:[-*+•]|\d+[.)])\s+/, "");
      const lineSuffix = proseOutput.slice(matchEnd, lineEnd);

      // Skip sub-slices inside parenthesized, LaTeX, or chained expressions
      if (/(?:[\d)%$€£]|[+\-*/×÷=^(\\]|\\times|\\div)\s*$/.test(cleanedPrefix)) {
        continue;
      }
      if (/^\s*(?:[+\-*/×÷=^)]|\\times|\\div)\s*(?:\\?[$€£]?\s*\d|\()/.test(lineSuffix)) {
        continue;
      }
      // Skip tight hyphenated range labels such as "Tasks 601-800 = $36"
      if (
        /^\d+\s*-\s*\d+$/.test(lhsStr.trim()) &&
        !/\s-\s/.test(lhsStr) &&
        /(?:tasks?|days?|months?|years?|tiers?|phases?|steps?|items?|users?|seats?|requests?|calls?|units?|lines?|rows?)\s*$/i.test(
          cleanedPrefix
        )
      ) {
        continue;
      }

      const values: number[] = [];
      const ops: Array<"+" | "-" | "*" | "/"> = [];
      tokenRegex.lastIndex = 0;
      let tok: RegExpExecArray | null;
      let malformed = false;
      while ((tok = tokenRegex.exec(lhsStr)) !== null) {
        if (tok[1] !== undefined) {
          const val = this.parseNumeric(tok[1]);
          if (isNaN(val)) {
            malformed = true;
            break;
          }
          values.push(val);
        } else if (tok[2] !== undefined) {
          const rawOp = tok[2];
          ops.push(rawOp === "×" ? "*" : rawOp === "÷" ? "/" : (rawOp as "+" | "-" | "*" | "/"));
        }
      }

      const claimedResult = this.parseNumeric(rhsStr);
      if (malformed || values.length < 2 || ops.length !== values.length - 1 || isNaN(claimedResult)) {
        continue;
      }

      const reducedValues: number[] = [values[0]!];
      const reducedOps: Array<"+" | "-"> = [];
      let divideByZero = false;
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        const nextVal = values[i + 1]!;
        if (op === "*") {
          reducedValues[reducedValues.length - 1] = reducedValues[reducedValues.length - 1]! * nextVal;
        } else if (op === "/") {
          if (nextVal === 0) {
            divideByZero = true;
            break;
          }
          reducedValues[reducedValues.length - 1] = reducedValues[reducedValues.length - 1]! / nextVal;
        } else {
          reducedOps.push(op);
          reducedValues.push(nextVal);
        }
      }
      if (divideByZero) {
        continue;
      }

      let actualResult = reducedValues[0]!;
      for (let i = 0; i < reducedOps.length; i++) {
        actualResult =
          reducedOps[i] === "+"
            ? actualResult + reducedValues[i + 1]!
            : actualResult - reducedValues[i + 1]!;
      }

      totalEquations++;
      const diff = Math.abs(claimedResult - actualResult);
      // Tolerance: $0.01 for currency/percentage rounding or 0.1% relative tolerance
      if (diff > 0.01 && (actualResult !== 0 ? diff / Math.abs(actualResult) > 0.001 : true)) {
        discrepancies.push({
          expression: `${lhsStr.trim()} = ${rhsStr.trim()}`,
          claimed: claimedResult,
          actual: Number(actualResult.toFixed(4)),
          error: Number(diff.toFixed(4))
        });
      } else {
        reconciledEquations++;
      }
    }

    const passed = discrepancies.length === 0;
    return {
      passed,
      totalEquations,
      reconciledEquations,
      discrepancies
    };
  }

  /**
   * 3. Code Syntax & Structural Invariant Verification:
   * Validates that JSON blocks are well-formed and that code blocks have balanced delimiters.
   */
  verifyCodeSyntax(output: string): CodeSyntaxVerificationResult {
    if (!output) {
      return { passed: true, totalBlocks: 0, syntaxErrors: [] };
    }

    const syntaxErrors: string[] = [];
    const codeBlockRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let totalBlocks = 0;
    let match: RegExpExecArray | null;

    while ((match = codeBlockRegex.exec(output)) !== null) {
      totalBlocks++;
      const lang = (match[1] ?? "").toLowerCase().trim();
      const code = match[2] ?? "";

      if (lang === "json") {
        try {
          JSON.parse(code.trim());
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          syntaxErrors.push(`Invalid JSON block: ${msg}`);
        }
      } else if (["ts", "typescript", "js", "javascript"].includes(lang)) {
        // Balanced delimiter validation for JS/TS
        const balanceError = this.checkBalancedDelimiters(code);
        if (balanceError) {
          syntaxErrors.push(`Syntax structure error in ${lang} block: ${balanceError}`);
        }
      }
    }

    const passed = syntaxErrors.length === 0;
    return {
      passed,
      totalBlocks,
      syntaxErrors
    };
  }

  /**
   * Composite Verification Runner:
   * Executes quote, arithmetic, and code syntax canaries simultaneously.
   */
  verifyAll(output: string, contextSources: string[] = []): CanaryVerificationReport {
    const quotes = this.verifyQuoteIntegrity(output, contextSources);
    const arithmetic = this.verifyArithmeticReconciliation(output);
    const codeSyntax = this.verifyCodeSyntax(output);

    const anomaliesCount =
      quotes.ungroundedQuotes.length +
      arithmetic.discrepancies.length +
      codeSyntax.syntaxErrors.length;

    const applicableChecks =
      Number(quotes.totalQuotes > 0) +
      Number(arithmetic.totalEquations > 0) +
      Number(codeSyntax.totalBlocks > 0);
    const passed =
      applicableChecks > 0 &&
      quotes.passed &&
      arithmetic.passed &&
      codeSyntax.passed;

    // Calculate confidence score for applicable checks only (1.0 = no flagged anomalies).
    let penalty = 0;
    penalty += quotes.ungroundedQuotes.length * 0.35;
    penalty += arithmetic.discrepancies.length * 0.40;
    penalty += codeSyntax.syntaxErrors.length * 0.25;
    const confidenceScore = Math.max(0, Number((1.0 - Math.min(1.0, penalty)).toFixed(2)));

    const summaryParts: string[] = [];
    if (!quotes.passed) {
      summaryParts.push(`${quotes.ungroundedQuotes.length} ungrounded quote(s) detected`);
    }
    if (!arithmetic.passed) {
      summaryParts.push(`${arithmetic.discrepancies.length} arithmetic reconciliation failure(s)`);
    }
    if (!codeSyntax.passed) {
      summaryParts.push(`${codeSyntax.syntaxErrors.length} code syntax error(s)`);
    }

    return {
      passed,
      applicableChecks,
      ...(applicableChecks > 0 ? { confidenceScore } : {}),
      quotes,
      arithmetic,
      codeSyntax,
      anomaliesCount,
      failureSummary: summaryParts.length ? summaryParts.join("; ") : undefined
    };
  }

  private parseNumeric(str: string): number {
    const trimmed = str.trim();
    const isPercent = trimmed.endsWith("%");
    const cleaned = trimmed.replace(/[\\$€£,%\s]/g, "");
    const value = Number(cleaned);
    if (isNaN(value)) return NaN;
    return isPercent ? value / 100 : value;
  }

  private checkBalancedDelimiters(code: string): string | null {
    const stack: string[] = [];
    const pairs: Record<string, string> = { ")": "(", "}": "{", "]": "[" };
    let inString: string | null = null;

    for (let i = 0; i < code.length; i++) {
      const char = code[i];
      if (char === undefined) continue;

      // Handle strings and comments
      if (inString) {
        if (char === inString && code[i - 1] !== "\\") {
          inString = null;
        }
        continue;
      }

      if (char === '"' || char === "'" || char === "`") {
        inString = char;
        continue;
      }

      if (char === "(" || char === "{" || char === "[") {
        stack.push(char);
      } else if (char === ")" || char === "}" || char === "]") {
        const expected = pairs[char];
        if (stack.length === 0 || stack[stack.length - 1] !== expected) {
          return `Unmatched closing delimiter '${char}' at index ${i}`;
        }
        stack.pop();
      }
    }

    if (stack.length > 0) {
      return `Unclosed opening delimiter '${stack[stack.length - 1]}'`;
    }

    return null;
  }
}
