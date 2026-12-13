import YAML from 'yaml';

const FRONTMATTER_LANG_PATTERN = /^[a-zA-Z0-9_-]*$/;
const DATE_PREFIX_PATTERN = /^\d{4}-\d{1,2}-\d{1,2}/;
const TIME_PREFIX_PATTERN = /^\d{1,2}:\d{1,2}:\d{1,2}/;
const TZ_OFFSET_PATTERN = /^[012]?\d(?::\d{2})?$/;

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

function isHorizontalSpace(char) {
    return char === ' ' || char === '\t';
}

function isCloseFenceLine(source, start, end) {
    if (end - start < 3 || source.slice(start, start + 3) !== '---') {
        return false;
    }
    for (let i = start + 3; i < end; i++) {
        if (!isHorizontalSpace(source[i])) return false;
    }
    return true;
}

// Match the same YAML 1.1 timestamp syntax that `customTags: ['timestamp']` resolves
// so string values resembling dates/timestamps are always quoted on stringify.
function isYamlTimestampString(value) {
    if (typeof value !== 'string') return false;
    const dateMatch = DATE_PREFIX_PATTERN.exec(value);
    if (!dateMatch) return false;

    let idx = dateMatch[0].length;
    if (idx === value.length) return true;

    if (value[idx] === 't' || value[idx] === 'T') {
        idx++;
    } else if (isHorizontalSpace(value[idx])) {
        while (idx < value.length && isHorizontalSpace(value[idx])) idx++;
    } else {
        return false;
    }

    const timeMatch = TIME_PREFIX_PATTERN.exec(value.slice(idx));
    if (!timeMatch) return false;
    idx += timeMatch[0].length;
    if (idx === value.length) return true;

    if (value[idx] === '.') {
        idx++;
        const fracStart = idx;
        while (idx < value.length && value[idx] >= '0' && value[idx] <= '9') idx++;
        if (idx === fracStart) return false;
        if (idx === value.length) return true;
    }

    while (idx < value.length && isHorizontalSpace(value[idx])) idx++;
    if (idx === value.length) return false;

    if (value[idx] === 'Z') {
        return idx + 1 === value.length;
    }
    if (value[idx] === '+' || value[idx] === '-') {
        return TZ_OFFSET_PATTERN.test(value.slice(idx + 1));
    }
    return false;
}

function stripDangerousKeys(value, omitUndefined = false) {
    if (Array.isArray(value)) {
        return value.map((item) => stripDangerousKeys(item, omitUndefined));
    }
    if (!isPlainObject(value)) {
        return value;
    }
    const entries = [];
    for (const key of Object.keys(value)) {
        if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
        const val = value[key];
        if (omitUndefined && val === undefined) continue;
        entries.push([key, stripDangerousKeys(val, omitUndefined)]);
    }
    return Object.fromEntries(entries);
}

// Serialize UTC-midnight Dates as unquoted YYYY-MM-DD so Astro's z.date()
// parses them cleanly while keeping full ISO timestamps for non-midnight Dates.
const frontmatterTimestampTag = {
    identify: (value) => value instanceof Date && !Number.isNaN(value.getTime()),
    default: true,
    tag: 'tag:yaml.org,2002:timestamp',
    test: { test: isYamlTimestampString },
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

    if (!normalized.startsWith('---')) {
        return { data: {}, content: normalized };
    }
    const firstNewline = normalized.indexOf('\n');
    if (firstNewline === -1) {
        return { data: {}, content: normalized };
    }

    const openLineEnd = firstNewline > 0 && normalized[firstNewline - 1] === '\r'
        ? firstNewline - 1
        : firstNewline;
    let langEnd = openLineEnd;
    while (langEnd > 3 && isHorizontalSpace(normalized[langEnd - 1])) {
        langEnd--;
    }
    const rawLang = normalized.slice(3, langEnd);
    if (!FRONTMATTER_LANG_PATTERN.test(rawLang)) {
        return { data: {}, content: normalized };
    }

    const lang = (rawLang || 'yaml').toLowerCase();
    if (lang === 'js' || lang === 'javascript') {
        throw new Error('不支持 JavaScript frontmatter');
    }

    const afterOpenIndex = firstNewline + 1;
    let lineStart = afterOpenIndex;
    let closeStart = -1;
    let contentStart = -1;

    while (lineStart <= normalized.length) {
        const nl = normalized.indexOf('\n', lineStart);
        const rawLineEnd = nl === -1 ? normalized.length : nl;
        const lineEnd = nl !== -1 && rawLineEnd > lineStart && normalized[rawLineEnd - 1] === '\r'
            ? rawLineEnd - 1
            : rawLineEnd;
        if (isCloseFenceLine(normalized, lineStart, lineEnd)) {
            closeStart = lineStart;
            contentStart = nl === -1 ? normalized.length : nl + 1;
            break;
        }
        if (nl === -1) break;
        lineStart = nl + 1;
    }

    if (closeStart === -1) {
        return { data: {}, content: normalized };
    }

    if (lang !== 'yaml' && lang !== 'yml' && lang !== 'json') {
        throw new Error(`不支持 ${lang} frontmatter`);
    }

    const block = normalized.slice(afterOpenIndex, closeStart);
    const content = normalized.slice(contentStart);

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
