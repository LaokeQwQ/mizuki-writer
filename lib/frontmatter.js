import YAML from 'yaml';

const FRONTMATTER_OPEN = /^---([a-zA-Z0-9_-]*)[ \t]*\r?\n/;
const FRONTMATTER_EMPTY_CLOSE = /^---[ \t]*(?:\r?\n|$)/;
const FRONTMATTER_CLOSE = /\r?\n---[ \t]*(?:\r?\n|$)/;
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
// Match the same YAML 1.1 timestamp syntax that `customTags: ['timestamp']` resolves
// so string values resembling dates/timestamps are always quoted on stringify.
const TIMESTAMP_PATTERN = /^\d{4}-\d{1,2}-\d{1,2}(?:(?:[tT]|[ \t]+)\d{1,2}:\d{1,2}:\d{1,2}(?:\.\d+)?(?:[ \t]*(?:Z|[+-][012]?\d(?::\d{2})?))?)?$/;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

function isUtcMidnightDate(value) {
    return value instanceof Date
        && !Number.isNaN(value.getTime())
        && value.getUTCHours() === 0
        && value.getUTCMinutes() === 0
        && value.getUTCSeconds() === 0
        && value.getUTCMilliseconds() === 0;
}

function stripDangerousKeys(value, omitUndefined = false) {
    if (Array.isArray(value)) {
        return value.map((item) => stripDangerousKeys(item, omitUndefined));
    }
    if (!isPlainObject(value)) {
        return value;
    }
    const clean = {};
    for (const key of Object.keys(value)) {
        if (DANGEROUS_KEYS.has(key)) continue;
        const val = value[key];
        if (omitUndefined && val === undefined) continue;
        Object.defineProperty(clean, key, {
            value: stripDangerousKeys(val, omitUndefined),
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return clean;
}

// Serialize UTC-midnight Dates as unquoted YYYY-MM-DD so Astro's z.date()
// parses them cleanly while keeping full ISO timestamps for non-midnight Dates.
const frontmatterTimestampTag = {
    identify: (value) => value instanceof Date && !Number.isNaN(value.getTime()),
    default: true,
    tag: 'tag:yaml.org,2002:timestamp',
    test: TIMESTAMP_PATTERN,
    resolve: (str) => str,
    stringify: ({ value }) => (isUtcMidnightDate(value) ? value.toISOString().slice(0, 10) : value.toISOString()),
};

const PARSE_OPTIONS = {
    customTags: ['timestamp'],
    maxAliasCount: 100,
    merge: false,
};

const STRINGIFY_OPTIONS = {
    customTags: [frontmatterTimestampTag],
    singleQuote: true,
    lineWidth: 0,
};

/**
 * Parse Markdown front matter using the `yaml` package without any global
 * memoization cache and without evaluating JavaScript front matter blocks.
 */
export function parseFrontmatter(source) {
    const raw = Buffer.isBuffer(source) ? source.toString('utf8') : String(source ?? '');
    const normalized = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;

    const openMatch = FRONTMATTER_OPEN.exec(normalized);
    if (!openMatch) {
        return { data: {}, content: normalized };
    }

    const lang = (openMatch[1] || 'yaml').toLowerCase();
    if (lang === 'js' || lang === 'javascript') {
        throw new Error('不支持 JavaScript frontmatter');
    }

    const afterOpen = normalized.slice(openMatch[0].length);

    let block;
    let content;
    const emptyCloseMatch = FRONTMATTER_EMPTY_CLOSE.exec(afterOpen);
    if (emptyCloseMatch) {
        block = '';
        content = afterOpen.slice(emptyCloseMatch[0].length);
    } else {
        const closeMatch = FRONTMATTER_CLOSE.exec(afterOpen);
        if (!closeMatch) {
            return { data: {}, content: normalized };
        }
        block = afterOpen.slice(0, closeMatch.index);
        content = afterOpen.slice(closeMatch.index + closeMatch[0].length);
    }

    if (lang !== 'yaml' && lang !== 'yml' && lang !== 'json') {
        throw new Error(`不支持 ${lang} frontmatter`);
    }

    if (!block.trim()) {
        return { data: {}, content };
    }

    const parsed = lang === 'json'
        ? JSON.parse(block)
        : YAML.parse(block, PARSE_OPTIONS);

    return {
        data: isPlainObject(parsed) ? stripDangerousKeys(parsed) : {},
        content,
    };
}

/**
 * Serialize Markdown body and front matter back into YAML front matter format.
 */
export function stringifyFrontmatter(content, data) {
    const body = String(content ?? '');
    if (!isPlainObject(data)) {
        return body;
    }

    const cleanData = stripDangerousKeys(data, true);
    if (Object.keys(cleanData).length === 0) {
        return body;
    }

    const dumped = YAML.stringify(cleanData, STRINGIFY_OPTIONS);
    const yamlBlock = dumped.endsWith('\n') ? dumped : `${dumped}\n`;
    return `---\n${yamlBlock}---\n${body}`;
}
