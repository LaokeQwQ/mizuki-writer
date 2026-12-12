import {
    CORE_SCHEMA,
    YAMLException,
    constructFromEvents,
    dump,
    mergeTag,
    parseEvents,
    timestampTag,
} from 'js-yaml';

const FRONTMATTER_YAML_SCHEMA = CORE_SCHEMA.withTags(timestampTag, mergeTag);
const MAX_YAML_ALIASES = 50;
const MAX_YAML_DEPTH = 100;

function isUtcMidnightDate(value) {
    return value instanceof Date
        && !Number.isNaN(value.getTime())
        && value.getUTCHours() === 0
        && value.getUTCMinutes() === 0
        && value.getUTCSeconds() === 0
        && value.getUTCMilliseconds() === 0;
}

function stripBom(input) {
    return input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
}

function copySafeOwnProperties(target, source) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
    for (const [key, value] of Object.entries(source)) {
        if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
        Object.defineProperty(target, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return target;
}

function parseYamlFrontmatter(block) {
    const source = String(block);
    const events = parseEvents(source, { maxDepth: MAX_YAML_DEPTH });
    const documents = constructFromEvents(events, {
        schema: FRONTMATTER_YAML_SCHEMA,
        maxAliases: MAX_YAML_ALIASES,
        source,
    });
    if (documents.length === 0) return {};
    if (documents.length > 1) {
        throw new YAMLException('expected a single document in the stream, but found more');
    }
    const parsed = documents[0];
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('frontmatter 必须是对象');
    }
    return copySafeOwnProperties({}, parsed);
}

function parseJsonFrontmatter(block) {
    const parsed = JSON.parse(block);
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('frontmatter 必须是对象');
    }
    return copySafeOwnProperties({}, parsed);
}

function isIsoDatePrefix(value) {
    if (value.length !== 10 || value.charCodeAt(4) !== 0x2d || value.charCodeAt(7) !== 0x2d) {
        return false;
    }
    for (let i = 0; i < 10; i += 1) {
        if (i === 4 || i === 7) continue;
        const code = value.charCodeAt(i);
        if (code < 0x30 || code > 0x39) return false;
    }
    return true;
}

function rewriteUtcMidnightDateLine(line, dateOnlyKeys) {
    if (line.length === 0 || line.charCodeAt(0) === 0x20 || line.charCodeAt(0) === 0x09) {
        return line;
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) return line;

    const key = line.slice(0, colonIdx);
    if (!dateOnlyKeys.has(key)) return line;

    let pos = colonIdx + 1;
    while (pos < line.length && (line.charCodeAt(pos) === 0x20 || line.charCodeAt(pos) === 0x09)) {
        pos += 1;
    }
    if (pos === colonIdx + 1) return line;

    const value = line.slice(pos);
    if (value.length !== 20 && value.length !== 24) return line;
    if (value.endsWith('T00:00:00.000Z') || value.endsWith('T00:00:00Z')) {
        const ymd = value.slice(0, 10);
        if (isIsoDatePrefix(ymd)) {
            return `${key}: ${ymd}`;
        }
    }
    return line;
}

function stringifyYamlFrontmatter(data) {
    const raw = dump(data);

    const dateOnlyKeys = new Set();
    for (const [key, value] of Object.entries(data)) {
        if (isUtcMidnightDate(value)) dateOnlyKeys.add(key);
    }
    if (dateOnlyKeys.size === 0) return raw;

    // js-yaml dumps every Date as an ISO timestamp (e.g. 2024-01-02T00:00:00.000Z).
    // Rewrite only column-0 keys whose JS value is a UTC-midnight Date back to an
    // unquoted YAML date (2024-01-02) so Astro's z.date() still parses it as a Date
    // while keeping frontmatter clean and diff-friendly. Indented block scalars and
    // string values are never matched.
    return raw
        .split('\n')
        .map((line) => rewriteUtcMidnightDateLine(line, dateOnlyKeys))
        .join('\n');
}

function ensureTrailingNewline(str) {
    return str.endsWith('\n') ? str : `${str}\n`;
}

function findClosingDelimiter(rest) {
    let lineStart = 0;
    while (lineStart < rest.length) {
        const newlineIdx = rest.indexOf('\n', lineStart);
        const lineEnd = newlineIdx === -1 ? rest.length : newlineIdx;
        const contentEnd = lineEnd > lineStart && rest.charCodeAt(lineEnd - 1) === 0x0d
            ? lineEnd - 1
            : lineEnd;
        if (rest.startsWith('---', lineStart)) {
            let pos = lineStart + 3;
            while (pos < contentEnd && (rest.charCodeAt(pos) === 0x20 || rest.charCodeAt(pos) === 0x09)) {
                pos += 1;
            }
            if (pos === contentEnd) {
                return {
                    matterEnd: lineStart,
                    contentStart: newlineIdx === -1 ? rest.length : newlineIdx + 1,
                };
            }
        }
        if (newlineIdx === -1) break;
        lineStart = newlineIdx + 1;
    }
    return null;
}

function isEmptyYamlBlock(rawMatter) {
    let lineStart = 0;
    while (lineStart < rawMatter.length) {
        const newlineIdx = rawMatter.indexOf('\n', lineStart);
        const lineEnd = newlineIdx === -1 ? rawMatter.length : newlineIdx;
        const trimmed = rawMatter.slice(lineStart, lineEnd).trim();
        if (trimmed !== '' && !trimmed.startsWith('#')) {
            return false;
        }
        if (newlineIdx === -1) break;
        lineStart = newlineIdx + 1;
    }
    return true;
}

/**
 * Parse Markdown front matter without global caching and without executing
 * unsafe JavaScript front matter blocks (`---js` / `---javascript`).
 */
export function parseFrontmatter(source) {
    const input = stripBom(typeof source === 'string' ? source : String(source ?? ''));
    if (!input.startsWith('---') || input.charAt(3) === '-') {
        return { data: {}, content: input, isEmpty: false, excerpt: '' };
    }

    const firstNewlineIdx = input.indexOf('\n');
    const firstLine = firstNewlineIdx === -1 ? input.slice(3) : input.slice(3, firstNewlineIdx);
    const language = firstLine.trim().toLowerCase();

    if (language === 'js' || language === 'javascript') {
        throw new Error('不支持 JavaScript frontmatter');
    }
    if (language !== '' && language !== 'yaml' && language !== 'yml' && language !== 'json') {
        throw new Error('不支持的 frontmatter 语言');
    }

    if (firstNewlineIdx === -1) {
        return { data: {}, content: '', isEmpty: true, excerpt: '', empty: input };
    }

    const rest = input.slice(firstNewlineIdx + 1);
    const closing = findClosingDelimiter(rest);

    let rawMatter;
    let content;
    if (closing) {
        rawMatter = rest.slice(0, closing.matterEnd);
        content = rest.slice(closing.contentStart);
    } else {
        rawMatter = rest;
        content = '';
    }

    const isEmpty = language === 'json'
        ? rawMatter.trim() === ''
        : isEmptyYamlBlock(rawMatter);
    if (isEmpty) {
        return { data: {}, content, isEmpty: true, excerpt: '', empty: input };
    }

    const data = language === 'json'
        ? parseJsonFrontmatter(rawMatter)
        : parseYamlFrontmatter(rawMatter);

    return { data, content, isEmpty: false, excerpt: '' };
}

export function stringifyFrontmatter(content, data) {
    const parsed = typeof content === 'string' ? parseFrontmatter(content) : { data: {}, content: '' };
    const mergedData = copySafeOwnProperties(copySafeOwnProperties({}, parsed.data), data);
    const matter = stringifyYamlFrontmatter(mergedData).trim();
    const body = ensureTrailingNewline(parsed.content);

    if (matter === '' || matter === '{}') {
        return body;
    }

    return `---\n${matter}\n---\n${body}`;
}
