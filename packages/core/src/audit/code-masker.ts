/**
 * Character-preserving lexer that masks string literals, raw strings,
 * template literals (keeping `${ ... }` expressions unmasked), char literals,
 * and comments with spaces while keeping exact line breaks and character offsets.
 */
export function maskStringsAndComments(sourceCode: string, filePath: string): string {
  const isRust = /\.rs$/i.test(filePath);
  const isPython = /\.py$/i.test(filePath);
  const isRuby = /\.rb$/i.test(filePath);
  const isGo = /\.go$/i.test(filePath);
  const isJsTs = /\.[cm]?[jt]sx?$/i.test(filePath);

  const n = sourceCode.length;
  const out = new Array<string>(n);
  let i = 0;

  const writeMasked = (pos: number): void => {
    const ch = sourceCode[pos]!;
    out[pos] = ch === "\r" || ch === "\n" ? ch : " ";
  };

  const writeRaw = (pos: number): void => {
    out[pos] = sourceCode[pos]!;
  };

  const isIdentChar = (ch: string | undefined): boolean =>
    ch !== undefined && /[A-Za-z0-9_]/.test(ch);

  const maskDoubleQuoted = (allowMultiline: boolean): void => {
    writeMasked(i);
    i += 1;
    while (i < n) {
      const ch = sourceCode[i]!;
      if (ch === "\\") {
        writeMasked(i);
        i += 1;
        if (i < n) {
          writeMasked(i);
          i += 1;
        }
        continue;
      }
      if (ch === '"') {
        writeMasked(i);
        i += 1;
        return;
      }
      if (!allowMultiline && (ch === "\n" || ch === "\r")) {
        writeRaw(i);
        i += 1;
        return;
      }
      writeMasked(i);
      i += 1;
    }
  };

  const maskSingleQuotedString = (allowMultiline: boolean): void => {
    writeMasked(i);
    i += 1;
    while (i < n) {
      const ch = sourceCode[i]!;
      if (ch === "\\") {
        writeMasked(i);
        i += 1;
        if (i < n) {
          writeMasked(i);
          i += 1;
        }
        continue;
      }
      if (ch === "'") {
        writeMasked(i);
        i += 1;
        return;
      }
      if (!allowMultiline && (ch === "\n" || ch === "\r")) {
        writeRaw(i);
        i += 1;
        return;
      }
      writeMasked(i);
      i += 1;
    }
  };

  const maskPythonTripleQuoted = (quote: '"' | "'"): void => {
    const delim = quote + quote + quote;
    for (let k = 0; k < 3 && i < n; k += 1) {
      writeMasked(i);
      i += 1;
    }
    while (i < n) {
      if (sourceCode[i] === "\\") {
        writeMasked(i);
        i += 1;
        if (i < n) {
          writeMasked(i);
          i += 1;
        }
        continue;
      }
      if (sourceCode.startsWith(delim, i)) {
        for (let k = 0; k < 3; k += 1) {
          writeMasked(i);
          i += 1;
        }
        return;
      }
      writeMasked(i);
      i += 1;
    }
  };

  const tryMatchRustRawString = (): boolean => {
    if (!isRust) return false;
    const prev = i > 0 ? sourceCode[i - 1] : undefined;
    if (isIdentChar(prev)) return false;

    let prefixLen = 0;
    if (sourceCode[i] === "r") {
      prefixLen = 1;
    } else if (
      (sourceCode[i] === "b" || sourceCode[i] === "c") &&
      sourceCode[i + 1] === "r"
    ) {
      prefixLen = 2;
    } else {
      return false;
    }

    let j = i + prefixLen;
    let hashCount = 0;
    while (j < n && sourceCode[j] === "#") {
      hashCount += 1;
      j += 1;
    }
    if (j >= n || sourceCode[j] !== '"') {
      return false;
    }

    // Mask prefix, hashes, and opening quote
    while (i <= j) {
      writeMasked(i);
      i += 1;
    }

    // Mask raw body until closing quote followed by exact same hashCount of '#'
    while (i < n) {
      if (sourceCode[i] === '"') {
        let closingHashes = 0;
        while (
          closingHashes < hashCount &&
          i + 1 + closingHashes < n &&
          sourceCode[i + 1 + closingHashes] === "#"
        ) {
          closingHashes += 1;
        }
        if (closingHashes === hashCount) {
          writeMasked(i);
          i += 1;
          for (let h = 0; h < hashCount; h += 1) {
            writeMasked(i);
            i += 1;
          }
          return true;
        }
      }
      writeMasked(i);
      i += 1;
    }
    return true;
  };

  const tryMatchRustCharLiteral = (): boolean => {
    if (!isRust) return false;
    let quoteIdx = i;
    if (sourceCode[i] === "b" && sourceCode[i + 1] === "'") {
      const prev = i > 0 ? sourceCode[i - 1] : undefined;
      if (isIdentChar(prev)) return false;
      quoteIdx = i + 1;
    } else if (sourceCode[i] !== "'") {
      return false;
    }

    const rest = sourceCode.slice(quoteIdx);
    const charMatch = /^(?:'\\u\{[0-9a-fA-F_]+\}'|'\\x[0-9a-fA-F]{2}'|'\\.'|'[^'\\\r\n]')/.exec(
      rest
    );
    if (!charMatch) {
      // Leave lifetimes ('a, 'static, &'a str) untouched
      return false;
    }
    const end = quoteIdx + charMatch[0].length;
    while (i < end) {
      writeMasked(i);
      i += 1;
    }
    return true;
  };

  let inJsTemplate = false;
  const templateBraceStack: number[] = [];

  while (i < n) {
    const ch = sourceCode[i]!;

    // Continue JS/TS template literal body
    if (inJsTemplate) {
      if (ch === "\\") {
        writeMasked(i);
        i += 1;
        if (i < n) {
          writeMasked(i);
          i += 1;
        }
        continue;
      }
      if (ch === "`") {
        writeMasked(i);
        i += 1;
        inJsTemplate = false;
        continue;
      }
      if (ch === "$" && sourceCode[i + 1] === "{") {
        writeMasked(i);
        writeMasked(i + 1);
        i += 2;
        templateBraceStack.push(0);
        inJsTemplate = false;
        continue;
      }
      writeMasked(i);
      i += 1;
      continue;
    }

    // Track braces inside JS/TS template literal ${ ... } expressions
    if (isJsTs && templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] =
          templateBraceStack[templateBraceStack.length - 1]! + 1;
        writeRaw(i);
        i += 1;
        continue;
      }
      if (ch === "}") {
        const depth = templateBraceStack[templateBraceStack.length - 1]!;
        if (depth === 0) {
          templateBraceStack.pop();
          writeMasked(i);
          i += 1;
          inJsTemplate = true;
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
        writeRaw(i);
        i += 1;
        continue;
      }
    }

    // Line comments
    if (!isPython && ch === "/" && sourceCode[i + 1] === "/") {
      while (i < n && sourceCode[i] !== "\n" && sourceCode[i] !== "\r") {
        writeMasked(i);
        i += 1;
      }
      continue;
    }
    if ((isPython || isRuby) && ch === "#") {
      while (i < n && sourceCode[i] !== "\n" && sourceCode[i] !== "\r") {
        writeMasked(i);
        i += 1;
      }
      continue;
    }

    // Block comments (nested for Rust)
    if (!isPython && ch === "/" && sourceCode[i + 1] === "*") {
      writeMasked(i);
      writeMasked(i + 1);
      i += 2;
      let blockDepth = 1;
      while (i < n && blockDepth > 0) {
        if (isRust && sourceCode[i] === "/" && sourceCode[i + 1] === "*") {
          writeMasked(i);
          writeMasked(i + 1);
          i += 2;
          blockDepth += 1;
          continue;
        }
        if (sourceCode[i] === "*" && sourceCode[i + 1] === "/") {
          writeMasked(i);
          writeMasked(i + 1);
          i += 2;
          blockDepth -= 1;
          continue;
        }
        writeMasked(i);
        i += 1;
      }
      continue;
    }

    // Rust raw strings (r"...", r#"..."#, br#"..."#, cr#"..."#)
    if (tryMatchRustRawString()) {
      continue;
    }

    // Rust char / byte-char literals (preserving lifetimes)
    if (tryMatchRustCharLiteral()) {
      continue;
    }

    // Python triple-quoted strings
    if (isPython && (sourceCode.startsWith('"""', i) || sourceCode.startsWith("'''", i))) {
      maskPythonTripleQuoted(ch as '"' | "'");
      continue;
    }

    // Go raw strings (`...`, no backslash escapes)
    if (isGo && ch === "`") {
      writeMasked(i);
      i += 1;
      while (i < n) {
        if (sourceCode[i] === "`") {
          writeMasked(i);
          i += 1;
          break;
        }
        writeMasked(i);
        i += 1;
      }
      continue;
    }

    // JS/TS template literals (`...${expr}...`)
    if (isJsTs && ch === "`") {
      writeMasked(i);
      i += 1;
      inJsTemplate = true;
      continue;
    }

    // Standard double-quoted strings (all languages)
    if (ch === '"') {
      maskDoubleQuoted(isRust);
      continue;
    }

    // Single-quoted strings (non-Rust)
    if (!isRust && ch === "'") {
      maskSingleQuotedString(false);
      continue;
    }

    writeRaw(i);
    i += 1;
  }

  return out.join("");
}
