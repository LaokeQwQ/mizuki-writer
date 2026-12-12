import { CORE_SCHEMA, dump, load, mergeTag, timestampTag } from 'js-yaml';

const FRONTMATTER_YAML_SCHEMA = CORE_SCHEMA.withTags(timestampTag, mergeTag);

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

function parseYamlFrontmatter(block) {
    const parsed = load(block, { schema: FRONTMATTER_YAML_SCHEMA });
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('frontmatter 必须是对象');
    }
    return parsed;
}

function parseJsonFrontmatter(block) {
    const parsed = JSON.parse(block);
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('frontmatter 必须是对象');
    }
    return parsed;
}

function stringifyYamlFrontmatter(data) {
    const raw = dump(data);
    if (!data || typeof data !== 'object') return raw;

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
    return raw.replace(
        /^([^:\s]+):[ \t]+(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?Z$/gm,
        (line, key, ymd) => (dateOnlyKeys.has(key) ? `${key}: ${ymd}` : line),
    );
}

function ensureTrailingNewline(str) {
    return str.endsWith('\n') ? str : `${str}\n`;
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
    const language = firstLine.replace(/\r$/, '').trim().toLowerCase();

    if (language === 'js' || language === 'javascript') {
        throw new Error('不支持 JavaScript frontmatter');
    }
    if (language !== '' && language !== 'yaml' && language !== 'yml' && language !== 'json') {
        throw new Error(`不支持的 frontmatter 语言: ${language}`);
    }

    if (firstNewlineIdx === -1) {
        return { data: {}, content: '', isEmpty: true, excerpt: '', empty: input };
    }

    const bodyStart = firstNewlineIdx + 1;
    const rest = input.slice(bodyStart);
    const closeMatch = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);

    let rawMatter;
    let content;
    if (closeMatch) {
        rawMatter = rest.slice(0, closeMatch.index);
        content = rest.slice(closeMatch.index + closeMatch[0].length);
    } else {
        rawMatter = rest;
        content = '';
    }

    const effectiveBlock = rawMatter.replace(/^\s*#[^\n]*/gm, '').trim();
    if (effectiveBlock === '') {
        return { data: {}, content, isEmpty: true, excerpt: '', empty: input };
    }

    const data = language === 'json'
        ? parseJsonFrontmatter(rawMatter)
        : parseYamlFrontmatter(rawMatter);

    return { data, content, isEmpty: false, excerpt: '' };
}

export function stringifyFrontmatter(content, data) {
    const parsed = typeof content === 'string' ? parseFrontmatter(content) : { data: {}, content: '' };
    const mergedData = Object.assign({}, parsed.data, data);
    const matter = stringifyYamlFrontmatter(mergedData).trim();
    const body = ensureTrailingNewline(parsed.content);

    if (matter === '' || matter === '{}') {
        return body;
    }

    return `---\n${matter}\n---\n${body}`;
}
