import matter from 'gray-matter';

const disabledJsEngine = {
    parse() {
        throw new Error('不支持 JavaScript frontmatter');
    },
    stringify() {
        throw new Error('不支持 JavaScript frontmatter');
    },
};

function isUtcMidnightDate(value) {
    return value instanceof Date
        && !Number.isNaN(value.getTime())
        && value.getUTCHours() === 0
        && value.getUTCMinutes() === 0
        && value.getUTCSeconds() === 0
        && value.getUTCMilliseconds() === 0;
}

function stringifyYamlFrontmatter(data) {
    const raw = matter.engines.yaml.stringify(data);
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

const MATTER_OPTIONS = {
    engines: {
        yaml: {
            parse: matter.engines.yaml.parse,
            stringify: stringifyYamlFrontmatter,
        },
        json: matter.engines.json,
        javascript: disabledJsEngine,
        js: disabledJsEngine,
    },
};

/**
 * Parse Markdown front matter without gray-matter's module-level cache and
 * without the unsafe `---js` eval engine.
 *
 * gray-matter memoizes every input string in `matter.cache` when called
 * without options. Passing MATTER_OPTIONS disables that cache as well as
 * JavaScript frontmatter execution.
 */
export function parseFrontmatter(source) {
    return matter(source, MATTER_OPTIONS);
}

export function stringifyFrontmatter(content, data) {
    return matter.stringify(content, data, MATTER_OPTIONS);
}
