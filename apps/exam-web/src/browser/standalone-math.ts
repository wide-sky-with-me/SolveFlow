// Stored option strings sometimes contain a complete TeX expression without delimiters.
// Only infer math for the whole field, never for prose, paths, Markdown or arbitrary commands.
export function isStandaloneMath(text: string): boolean {
    const value = text.trim();
    if (value.length > 2000 || !/\\(?:[dt]?frac|sqrt|binom)\b/.test(value)) return false;
    if (/[^a-zA-Z0-9 \t\\{}()[\].,=<>+*/^_|!\-−±π]/.test(value) || value.includes('\\\\')) return false;

    // Collapse innermost groups first so nested roots and fractions keep their argument boundaries.
    // The original string, not this recognition copy, is typeset by KaTeX.
    let rest = value.replace(/\\(?:pi|theta|alpha|beta|gamma|delta|infty|pm|cdot|times|div|leq|geq|neq|sin|cos|tan|log|ln|left|right)\b/g, '1');
    if (/\{\s*\}/.test(rest) || /[A-Za-z]{3}/.test(rest.replace(/\\[a-z]+/g, '1'))) return false;
    for (let depth = 0; depth < 12 && rest.includes('{'); depth++) {
        const next = rest.replace(/\\(?:[dt]?frac|binom)\s*\{[^{}\\]+\}\s*\{[^{}\\]+\}|\\sqrt(?:\[\d+\])?\s*\{[^{}\\]+\}|[_^]\{[^{}\\]+\}/g, '1');
        if (next === rest) return false;
        rest = next;
    }
    return !/[\\{}]/.test(rest);
}
