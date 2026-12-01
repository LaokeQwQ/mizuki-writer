import matter from 'gray-matter';

/**
 * Parse Markdown front matter without gray-matter's module-level cache.
 *
 * gray-matter memoizes every input string in `matter.cache` when called
 * without options. In a long-running server that re-reads posts on every
 * request, each edited revision would stay in memory forever. Passing an
 * options object disables that cache.
 */
export function parseFrontmatter(source) {
    return matter(source, {});
}

export function stringifyFrontmatter(content, data) {
    return matter.stringify(content, data);
}
