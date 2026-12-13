import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import cors from 'cors';
import express from 'express';
import multer from 'multer';

import {
    AUTH_COOKIE_NAME,
    createCsrfMiddleware,
    getCookieToken,
    getRequestToken,
    isAllowedOrigin,
    isSecureCookie,
    parseCookies,
} from '../lib/auth.js';
import { createDbPool, initDatabase } from '../lib/db.js';
import { parseFrontmatter, stringifyFrontmatter } from '../lib/frontmatter.js';
import { fetchJsonWithTimeout } from '../lib/fetch.js';
import { parseArrayLiteral } from '../lib/safe-literal.js';
import { renderSafeMarkdown } from '../lib/markdown.js';
import { getMaxPageBackups, pruneResourceBackups } from '../routes/pages.js';
import { AVATAR_UPLOAD_LIMITS, detectImageType } from '../routes/settings.js';

test('front matter parsing is stateless and returns independent objects', () => {
    const first = parseFrontmatter('---\ntitle: Same\ntags:\n  - a\n---\nBody\n');
    first.data.title = 'Mutated';
    first.data.tags.push('b');

    const second = parseFrontmatter('---\ntitle: Same\ntags:\n  - a\n---\nBody\n');
    assert.equal(second.data.title, 'Same');
    assert.deepEqual(second.data.tags, ['a']);
    assert.equal(second.content.trim(), 'Body');
});

test('front matter rejects JavaScript and unknown engines and blocks unsafe YAML constructs', () => {
    assert.throws(
        () => parseFrontmatter('---js\n{ title: (function(){ throw new Error("should not run"); })() }\n---\nBody\n'),
        /不支持 JavaScript frontmatter/,
    );
    assert.throws(
        () => parseFrontmatter('---javascript\n{ title: "x" }\n---\nBody\n'),
        /不支持 JavaScript frontmatter/,
    );
    assert.throws(
        () => parseFrontmatter('---js\nunclosed'),
        /不支持 JavaScript frontmatter/,
    );
    assert.throws(
        () => parseFrontmatter('---coffee\ntitle: x\n---\nBody\n'),
        /不支持 coffee frontmatter/,
    );

    // Strip prototype-pollution keys from YAML and JSON front matter.
    const yamlPolluted = parseFrontmatter('---\ntitle: Safe\n__proto__:\n  polluted: true\nconstructor:\n  bad: 1\n---\nBody\n');
    assert.equal(yamlPolluted.data.title, 'Safe');
    assert.equal(Object.prototype.hasOwnProperty.call(yamlPolluted.data, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(yamlPolluted.data, 'constructor'), false);
    assert.equal(({}).polluted, undefined);

    const jsonPolluted = parseFrontmatter('---json\n{"title":"JsonSafe","__proto__":{"polluted":true}}\n---\nBody\n');
    assert.equal(jsonPolluted.data.title, 'JsonSafe');
    assert.equal(({}).polluted, undefined);

    const stringified = stringifyFrontmatter('Body\n', {
        title: 'Clean',
        skipped: undefined,
        nested: JSON.parse('{"ok":1,"__proto__":{"polluted":true},"constructor":{"bad":1}}'),
    });
    assert.doesNotMatch(stringified, /__proto__|constructor|skipped/);
    assert.match(stringified, /ok: 1/);

    // Reject YAML alias expansion bombs (maxAliasCount: 100).
    const bomb = [
        '---',
        'a: &a ["x", "x", "x", "x", "x"]',
        'b: &b [*a, *a, *a, *a, *a]',
        'c: &c [*b, *b, *b, *b, *b]',
        'd: [*c, *c, *c, *c, *c]',
        '---',
        'Body',
    ].join('\n');
    assert.throws(() => parseFrontmatter(bomb));

    // YAML merge keys (<<) are disabled to prevent merge-key expansion DoS.
    const merged = parseFrontmatter('---\nbase: &base\n  a: 1\nderived:\n  <<: *base\n  b: 2\n---\nBody\n');
    assert.equal(merged.data.derived.a, undefined);
    assert.equal(merged.data.derived.b, 2);
});

test('front matter handles BOM, CRLF, empty blocks, and round-trips YYYY-MM-DD dates safely', () => {
    assert.deepEqual(parseFrontmatter('\uFEFF---\r\ntitle: BOM\r\n---\r\nCRLF\r\n'), {
        data: { title: 'BOM' },
        content: 'CRLF\r\n',
    });
    assert.deepEqual(parseFrontmatter('---\n---\nEmpty\n'), {
        data: {},
        content: 'Empty\n',
    });
    assert.deepEqual(parseFrontmatter('---\ntitle: EOF\n---'), {
        data: { title: 'EOF' },
        content: '',
    });
    assert.deepEqual(parseFrontmatter('No front matter\n'), {
        data: {},
        content: 'No front matter\n',
    });
    assert.deepEqual(parseFrontmatter('---\ntitle: Unclosed\nBody\n'), {
        data: {},
        content: '---\ntitle: Unclosed\nBody\n',
    });
    assert.deepEqual(parseFrontmatter('--- yaml\ntitle: SpaceBeforeLang\n---\nBody\n'), {
        data: {},
        content: '--- yaml\ntitle: SpaceBeforeLang\n---\nBody\n',
    });
    assert.deepEqual(parseFrontmatter('---yaml  \t\ntitle: SpacedFence\n---\t \nBody\n'), {
        data: { title: 'SpacedFence' },
        content: 'Body\n',
    });

    const output = stringifyFrontmatter('Hello\n', {
        title: 'T',
        published: new Date('2024-01-02T00:00:00.000Z'),
        updated: new Date('2024-03-04T00:00:00.000Z'),
        precise: new Date('2024-01-02T10:30:00.000Z'),
        note: '2024-01-02T00:00:00.000Z',
        dateStr: '2024-01-02',
        tzDateStr: '2024-01-02 12:34:56.123 +08:00',
        trailingDot: '2024-01-02 12:34:56.',
        trailingSpace: '2024-01-02 12:34:56 ',
        description: 'line1\npublished: 2024-01-02T00:00:00.000Z',
        tags: ['a', 'b'],
        draft: false,
    });
    assert.match(output, /^published: 2024-01-02$/m);
    assert.match(output, /^updated: 2024-03-04$/m);
    assert.match(output, /^precise: 2024-01-02T10:30:00\.000Z$/m);
    assert.match(output, /note: '2024-01-02T00:00:00\.000Z'/);
    assert.match(output, /dateStr: '2024-01-02'/);
    assert.match(output, /tzDateStr: '2024-01-02 12:34:56\.123 \+08:00'/);

    const { data, content } = parseFrontmatter(output);
    assert.ok(data.published instanceof Date);
    assert.equal(data.published.toISOString(), '2024-01-02T00:00:00.000Z');
    assert.ok(data.updated instanceof Date);
    assert.equal(data.updated.toISOString(), '2024-03-04T00:00:00.000Z');
    assert.equal(data.precise.toISOString(), '2024-01-02T10:30:00.000Z');
    assert.equal(data.note, '2024-01-02T00:00:00.000Z');
    assert.equal(data.dateStr, '2024-01-02');
    assert.equal(data.tzDateStr, '2024-01-02 12:34:56.123 +08:00');
    assert.equal(data.trailingDot, '2024-01-02 12:34:56.');
    assert.equal(data.trailingSpace, '2024-01-02 12:34:56 ');
    assert.equal(data.description, 'line1\npublished: 2024-01-02T00:00:00.000Z');
    assert.deepEqual(data.tags, ['a', 'b']);
    assert.equal(data.draft, false);
    assert.equal(content.trim(), 'Hello');
});

test('cookie auth helpers parse tokens and choose Secure flag appropriately', () => {
    const cookies = parseCookies(`other=1; ${AUTH_COOKIE_NAME}=abc.def.ghi; theme=dark`);
    assert.equal(cookies[AUTH_COOKIE_NAME], 'abc.def.ghi');
    assert.equal(getCookieToken({ headers: { cookie: `${AUTH_COOKIE_NAME}=tok123` } }), 'tok123');

    assert.deepEqual(
        getRequestToken({ headers: { authorization: 'Bearer b1', cookie: `${AUTH_COOKIE_NAME}=c1` } }),
        { token: 'b1', source: 'bearer' },
    );
    assert.deepEqual(
        getRequestToken({ headers: { cookie: `${AUTH_COOKIE_NAME}=c1` } }),
        { token: 'c1', source: 'cookie' },
    );
    assert.deepEqual(getRequestToken({ headers: {} }), { token: null, source: null });

    const prevSecure = process.env.COOKIE_SECURE;
    const prevHsts = process.env.ENABLE_HSTS;
    try {
        delete process.env.COOKIE_SECURE;
        delete process.env.ENABLE_HSTS;
        assert.equal(isSecureCookie({ secure: false }), false);
        assert.equal(isSecureCookie({ secure: true }), true);
        process.env.ENABLE_HSTS = 'true';
        assert.equal(isSecureCookie({ secure: false }), true);
        process.env.COOKIE_SECURE = 'false';
        assert.equal(isSecureCookie({ secure: true }), false);
    } finally {
        if (prevSecure === undefined) delete process.env.COOKIE_SECURE; else process.env.COOKIE_SECURE = prevSecure;
        if (prevHsts === undefined) delete process.env.ENABLE_HSTS; else process.env.ENABLE_HSTS = prevHsts;
    }
});

test('CSRF middleware protects cookie-authenticated mutations while allowing valid same-origin fetch', () => {
    const middleware = createCsrfMiddleware(['https://panel.example.com']);

    const run = ({ method = 'POST', headers = {}, secure = false }) => {
        let nextCalled = false;
        let statusCode = 200;
        let payload = null;
        const req = {
            method,
            secure,
            headers,
            get: (name) => headers[name.toLowerCase()],
        };
        const res = {
            status(code) { statusCode = code; return this; },
            json(body) { payload = body; return this; },
        };
        middleware(req, res, () => { nextCalled = true; });
        return { nextCalled, statusCode, payload };
    };

    // Safe method passes.
    assert.equal(run({ method: 'GET', headers: { cookie: `${AUTH_COOKIE_NAME}=t` } }).nextCalled, true);

    // Same-origin cookie POST with X-Requested-With passes.
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            origin: 'https://admin.example.com',
            'sec-fetch-site': 'same-origin',
            cookie: `${AUTH_COOKIE_NAME}=t`,
            'x-requested-with': 'fetch',
        },
        secure: true,
    }).nextCalled, true);

    // Cookie POST missing X-Requested-With is rejected (HTML form / no-cors CSRF).
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            origin: 'https://admin.example.com',
            cookie: `${AUTH_COOKIE_NAME}=t`,
        },
    }).statusCode, 403);

    // Cross-site Origin is rejected even with header.
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            origin: 'https://evil.example.com',
            'sec-fetch-site': 'cross-site',
            cookie: `${AUTH_COOKIE_NAME}=t`,
            'x-requested-with': 'fetch',
        },
    }).statusCode, 403);

    // Sandboxed iframe Origin: null is rejected.
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            origin: 'null',
            cookie: `${AUTH_COOKIE_NAME}=t`,
            'x-requested-with': 'fetch',
        },
    }).statusCode, 403);

    // Explicitly allowed CORS_ORIGIN passes with header.
    assert.equal(run({
        headers: {
            host: 'api.example.com',
            origin: 'https://panel.example.com',
            'sec-fetch-site': 'cross-site',
            cookie: `${AUTH_COOKIE_NAME}=t`,
            'x-requested-with': 'fetch',
        },
    }).nextCalled, true);

    // Explicit Bearer auth without browser Origin passes.
    assert.equal(run({
        headers: {
            host: 'admin.example.com',
            authorization: 'Bearer t',
        },
    }).nextCalled, true);

    // HTTP Origin targeting known-HTTPS endpoint is rejected.
    assert.equal(isAllowedOrigin('http://admin.example.com', { secure: true, headers: { host: 'admin.example.com' } }), false);
});

test('backup pruning keeps only the newest N backups per resource and ignores unrelated files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mizuki-backups-'));
    try {
        const files = [
            'friends-data-1000-aa01.bak',
            'friends-data-2000-aa02.bak',
            'friends-data-3000-aa03.bak',
            'friends-data-4000-aa04.bak',
            'about-1000-bb01.bak',
            'notes.txt',
        ];
        for (const name of files) fs.writeFileSync(path.join(dir, name), name);
        fs.symlinkSync(path.join(dir, 'notes.txt'), path.join(dir, 'friends-data-500-cc01.bak'));

        const removed = pruneResourceBackups(dir, 'friends-data', 2, 'friends-data-4000-aa04.bak');
        assert.equal(removed, 2);

        const remaining = fs.readdirSync(dir).sort();
        assert.deepEqual(remaining, [
            'about-1000-bb01.bak',
            'friends-data-3000-aa03.bak',
            'friends-data-4000-aa04.bak',
            'friends-data-500-cc01.bak', // symlink untouched
            'notes.txt',
        ]);

        const prevEnv = process.env.MAX_PAGE_BACKUPS;
        try {
            delete process.env.MAX_PAGE_BACKUPS;
            assert.equal(getMaxPageBackups(), 20);
            process.env.MAX_PAGE_BACKUPS = '5';
            assert.equal(getMaxPageBackups(), 5);
            process.env.MAX_PAGE_BACKUPS = '9999';
            assert.equal(getMaxPageBackups(), 500);
            process.env.MAX_PAGE_BACKUPS = 'invalid';
            assert.equal(getMaxPageBackups(), 20);
        } finally {
            if (prevEnv === undefined) delete process.env.MAX_PAGE_BACKUPS; else process.env.MAX_PAGE_BACKUPS = prevEnv;
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('safe literal parser follows JS string escape semantics', () => {
    const values = parseArrayLiteral("['line\\\none', 'cr\\\r\ntwo', '\\u{1F600}', '\\u0041\\x42']");
    assert.deepEqual(values, ['lineone', 'crtwo', '😀', 'AB']);
    assert.throws(() => parseArrayLiteral("['\\u{110000}']"), /转义无效/);
    assert.throws(() => parseArrayLiteral("['\\u{zz}']"), /转义无效/);
});

test('avatar magic bytes are detected', () => {
    assert.equal(detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
    assert.equal(detectImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png');
    assert.equal(detectImageType(Buffer.from('GIF89a')), 'gif');
    assert.equal(detectImageType(Buffer.from('RIFF\0\0\0\0WEBP')), 'webp');
    assert.equal(detectImageType(Buffer.from('<svg onload=alert(1)>')), null);
    assert.equal(detectImageType(Buffer.alloc(0)), null);
});

test('markdown renderer still works with the current marked major version', () => {
    const html = renderSafeMarkdown('# Title\n\n**bold** [link](https://example.com "t") ![img](/a.png)');
    assert.match(html, /<h1>Title<\/h1>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /<a href="https:\/\/example\.com" title="t" rel="noopener noreferrer">link<\/a>/);
    assert.match(html, /<img src="\/a\.png" alt="img" loading="lazy" referrerpolicy="no-referrer">/);
});

test('fetchJsonWithTimeout bounds slow response bodies, not just headers', async (t) => {
    const server = http.createServer((req, res) => {
        if (req.url === '/ok') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
            return;
        }
        if (req.url === '/error') {
            res.writeHead(502);
            res.end('<html>bad gateway</html>');
            return;
        }
        // Send headers immediately, then never finish the body.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"partial":');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    assert.deepEqual(await fetchJsonWithTimeout(`${base}/ok`), { ok: true });
    await assert.rejects(fetchJsonWithTimeout(`${base}/error`), /HTTP 502/);
    await assert.rejects(fetchJsonWithTimeout(`${base}/slow-body`, {}, 200), /超时/);
});

function pgMessage(type, payload) {
    const header = Buffer.alloc(5);
    header[0] = type.charCodeAt(0);
    header.writeInt32BE(payload.length + 4, 1);
    return Buffer.concat([header, payload]);
}

function pgAuthOk() {
    const body = Buffer.alloc(4);
    body.writeInt32BE(0, 0);
    return pgMessage('R', body);
}

function pgParameterStatus(key, value) {
    return pgMessage('S', Buffer.concat([Buffer.from(`${key}\0`, 'utf8'), Buffer.from(`${value}\0`, 'utf8')]));
}

function pgReadyForQuery(status = 'I') {
    return pgMessage('Z', Buffer.from(status, 'ascii'));
}

function pgRowDescription(columns) {
    const parts = [Buffer.alloc(2)];
    parts[0].writeInt16BE(columns.length, 0);
    for (const col of columns) {
        const meta = Buffer.alloc(18);
        meta.writeInt32BE(0, 0); // table oid
        meta.writeInt16BE(0, 4); // column attr
        meta.writeInt32BE(col.oid, 6); // type oid
        meta.writeInt16BE(-1, 10); // type size
        meta.writeInt32BE(-1, 12); // type mod
        meta.writeInt16BE(0, 16); // text format
        parts.push(Buffer.from(`${col.name}\0`, 'utf8'), meta);
    }
    return pgMessage('T', Buffer.concat(parts));
}

function pgParameterDescription(oids) {
    const body = Buffer.alloc(2 + oids.length * 4);
    body.writeInt16BE(oids.length, 0);
    for (let i = 0; i < oids.length; i++) {
        body.writeInt32BE(oids[i], 2 + i * 4);
    }
    return pgMessage('t', body);
}

function pgDataRow(values, formats = [], oids = []) {
    const parts = [Buffer.alloc(2)];
    parts[0].writeInt16BE(values.length, 0);
    for (let i = 0; i < values.length; i++) {
        const val = values[i];
        if (val === null || val === undefined) {
            const len = Buffer.alloc(4);
            len.writeInt32BE(-1, 0);
            parts.push(len);
        } else {
            const fmt = formats.length === 1 ? formats[0] : (formats[i] ?? 0);
            let buf;
            if (fmt === 1 && oids[i] === 23) {
                buf = Buffer.alloc(4);
                buf.writeInt32BE(Number(val), 0);
            } else {
                buf = Buffer.from(String(val), 'utf8');
            }
            const len = Buffer.alloc(4);
            len.writeInt32BE(buf.length, 0);
            parts.push(len, buf);
        }
    }
    return pgMessage('D', Buffer.concat(parts));
}

function pgCommandComplete(tag) {
    return pgMessage('C', Buffer.from(`${tag}\0`, 'utf8'));
}

function pgErrorResponse(code, message) {
    return pgMessage('E', Buffer.concat([
        Buffer.from('SERROR\0', 'utf8'),
        Buffer.from(`C${code}\0`, 'utf8'),
        Buffer.from(`M${message}\0`, 'utf8'),
        Buffer.from('\0', 'utf8'),
    ]));
}

function parseBindMessage(body) {
    const portalEnd = body.indexOf(0);
    if (portalEnd === -1) return null;
    const stmtEnd = body.indexOf(0, portalEnd + 1);
    if (stmtEnd === -1) return null;

    let offset = stmtEnd + 1;
    const readInt16 = () => {
        if (offset + 2 > body.length) return null;
        const val = body.readInt16BE(offset);
        offset += 2;
        return val;
    };
    const readInt32 = () => {
        if (offset + 4 > body.length) return null;
        const val = body.readInt32BE(offset);
        offset += 4;
        return val;
    };

    const fmtCount = readInt16();
    if (fmtCount === null || fmtCount < 0 || offset + fmtCount * 2 > body.length) return null;
    offset += fmtCount * 2;

    const paramCount = readInt16();
    if (paramCount === null || paramCount < 0 || paramCount > 1024) return null;
    const boundParams = [];
    for (let i = 0; i < paramCount; i++) {
        const pLen = readInt32();
        if (pLen === null) return null;
        if (pLen === -1) {
            boundParams.push(null);
            continue;
        }
        if (pLen < 0 || offset + pLen > body.length) return null;
        boundParams.push(body.subarray(offset, offset + pLen).toString('utf8'));
        offset += pLen;
    }

    const resFmtCount = readInt16();
    if (resFmtCount === null || resFmtCount < 0 || resFmtCount > 1024 || offset + resFmtCount * 2 > body.length) return null;
    const resultFormats = [];
    for (let i = 0; i < resFmtCount; i++) {
        resultFormats.push(body.readInt16BE(offset));
        offset += 2;
    }

    return { boundParams, resultFormats };
}

function startMockPostgresServer(t) {
    const executed = [];
    const server = net.createServer((socket) => {
        let startupDone = false;
        let buffer = Buffer.alloc(0);
        let txStatus = 'I';
        let parsedSql = '';
        let boundParams = [];
        let resultFormats = [];

        const respondForSql = (sql, params, extended) => {
            const normalized = sql.trim();
            executed.push({ sql: normalized, params: [...params] });

            if (/^BEGIN$/i.test(normalized)) {
                txStatus = 'T';
                return pgCommandComplete('BEGIN');
            }
            if (/^COMMIT$/i.test(normalized)) {
                txStatus = 'I';
                return pgCommandComplete('COMMIT');
            }
            if (/^ROLLBACK$/i.test(normalized)) {
                txStatus = 'I';
                return pgCommandComplete('ROLLBACK');
            }
            if (/^CREATE TABLE/i.test(normalized)) {
                return pgCommandComplete('CREATE TABLE');
            }
            if (/^ALTER TABLE/i.test(normalized)) {
                return pgCommandComplete('ALTER TABLE');
            }
            if (/^CREATE INDEX/i.test(normalized)) {
                return pgCommandComplete('CREATE INDEX');
            }
            if (/^SELECT COUNT\(\*\) as cnt FROM users$/i.test(normalized)) {
                return Buffer.concat([
                    pgRowDescription([{ name: 'cnt', oid: 20 }]),
                    pgDataRow(['0']),
                    pgCommandComplete('SELECT 1'),
                ]);
            }
            if (/^SELECT role FROM users WHERE username = \$1 FOR UPDATE$/i.test(normalized)) {
                return Buffer.concat([
                    ...(extended ? [] : [pgRowDescription([{ name: 'role', oid: 25 }])]),
                    pgDataRow(['editor'], extended ? resultFormats : [], [25]),
                    pgCommandComplete('SELECT 1'),
                ]);
            }
            if (/^DELETE FROM users WHERE username = \$1$/i.test(normalized)) {
                return pgCommandComplete('DELETE 1');
            }
            if (/^UPDATE users SET password_hash = \$1, token_version = token_version \+ 1 WHERE username = \$2 RETURNING token_version$/i.test(normalized)) {
                return Buffer.concat([
                    ...(extended ? [] : [pgRowDescription([{ name: 'token_version', oid: 23 }])]),
                    pgDataRow([1], extended ? resultFormats : [], [23]),
                    pgCommandComplete('UPDATE 1'),
                ]);
            }
            if (/^INSERT INTO users/i.test(normalized) && params[0] === 'duplicate') {
                txStatus = 'E';
                return pgErrorResponse('23505', 'duplicate key value violates unique constraint');
            }
            if (/^INSERT INTO operation_logs/i.test(normalized)) {
                return pgCommandComplete('INSERT 0 1');
            }
            return pgCommandComplete('SELECT 0');
        };

        const describeForSql = (sql, kind) => {
            const normalized = sql.trim();
            if (/^SELECT role FROM users WHERE username = \$1 FOR UPDATE$/i.test(normalized)) {
                const prefix = kind === 'S' ? [pgParameterDescription([25])] : [];
                return Buffer.concat([...prefix, pgRowDescription([{ name: 'role', oid: 25 }])]);
            }
            if (/^UPDATE users SET password_hash = \$1, token_version = token_version \+ 1 WHERE username = \$2 RETURNING token_version$/i.test(normalized)) {
                const prefix = kind === 'S' ? [pgParameterDescription([25, 25])] : [];
                return Buffer.concat([...prefix, pgRowDescription([{ name: 'token_version', oid: 23 }])]);
            }
            if (/^DELETE FROM users WHERE username = \$1$/i.test(normalized)) {
                const prefix = kind === 'S' ? [pgParameterDescription([25])] : [];
                return Buffer.concat([...prefix, pgMessage('n', Buffer.alloc(0))]);
            }
            if (/^INSERT INTO (?:users|operation_logs)\b/i.test(normalized)) {
                const prefix = kind === 'S' ? [pgParameterDescription([25, 25, 25, 25])] : [];
                return Buffer.concat([...prefix, pgMessage('n', Buffer.alloc(0))]);
            }
            const prefix = kind === 'S' ? [pgParameterDescription([])] : [];
            return Buffer.concat([...prefix, pgMessage('n', Buffer.alloc(0))]);
        };

        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            if (!startupDone) {
                if (buffer.length < 4) return;
                const len = buffer.readInt32BE(0);
                if (len < 4) {
                    socket.destroy();
                    return;
                }
                if (buffer.length < len) return;
                buffer = buffer.subarray(len);
                startupDone = true;
                socket.write(Buffer.concat([
                    pgAuthOk(),
                    pgParameterStatus('server_version', '17.0'),
                    pgParameterStatus('client_encoding', 'UTF8'),
                    pgReadyForQuery('I'),
                ]));
            }

            while (buffer.length >= 5) {
                const type = String.fromCharCode(buffer[0]);
                const len = buffer.readInt32BE(1);
                if (len < 4) {
                    socket.destroy();
                    return;
                }
                if (buffer.length < len + 1) return;
                const body = buffer.subarray(5, len + 1);
                buffer = buffer.subarray(len + 1);

                if (type === 'X') {
                    socket.end();
                    return;
                }
                if (type === 'Q') {
                    let sqlEnd = body.length;
                    while (sqlEnd > 0 && body[sqlEnd - 1] === 0) sqlEnd--;
                    const sql = body.subarray(0, sqlEnd).toString('utf8');
                    socket.write(Buffer.concat([
                        respondForSql(sql, [], false),
                        pgReadyForQuery(txStatus),
                    ]));
                } else if (type === 'P') {
                    const firstNull = body.indexOf(0);
                    const secondNull = firstNull === -1 ? -1 : body.indexOf(0, firstNull + 1);
                    if (firstNull === -1 || secondNull === -1) {
                        socket.destroy();
                        return;
                    }
                    parsedSql = body.subarray(firstNull + 1, secondNull).toString('utf8');
                    socket.write(pgMessage('1', Buffer.alloc(0)));
                } else if (type === 'D') {
                    if (body.length < 1) {
                        socket.destroy();
                        return;
                    }
                    const kind = String.fromCharCode(body[0]);
                    socket.write(describeForSql(parsedSql, kind));
                } else if (type === 'B') {
                    const parsedBind = parseBindMessage(body);
                    if (!parsedBind) {
                        socket.destroy();
                        return;
                    }
                    ({ boundParams, resultFormats } = parsedBind);
                    socket.write(pgMessage('2', Buffer.alloc(0)));
                } else if (type === 'E') {
                    socket.write(respondForSql(parsedSql, boundParams, true));
                } else if (type === 'S') {
                    socket.write(pgReadyForQuery(txStatus));
                }
            }
        });
    });

    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            t.after(() => server.close());
            resolve({ port: server.address().port, executed });
        });
    });
}

test('db pool rejects NUL bytes in config/env and supports initDatabase, parameterized queries, and transactions', async (t) => {
    assert.throws(
        () => createDbPool({ database: 'mizuki\0search_path=evil' }),
        /不能包含 NUL 字节/,
    );
    assert.throws(
        () => createDbPool({ username: 'admin\0extra' }),
        /不能包含 NUL 字节/,
    );
    assert.throws(
        () => createDbPool({ host: '127.0.0.1\0bad' }),
        /不能包含 NUL 字节/,
    );
    assert.throws(
        () => createDbPool({}, { PGAPPNAME: 'app\0options=-c' }),
        /不能包含 NUL 字节/,
    );

    const mock = await startMockPostgresServer(t);
    const testPool = createDbPool({
        host: '127.0.0.1',
        port: mock.port,
        database: 'mizuki_test',
        username: 'tester',
        password: '',
        ssl: false,
        fetch_types: false,
    });
    t.after(() => testPool.end());

    await initDatabase(testPool);
    assert.ok(mock.executed.some((entry) => entry.sql.startsWith('CREATE TABLE IF NOT EXISTS users')));
    assert.ok(mock.executed.some((entry) => entry.sql.startsWith('CREATE INDEX IF NOT EXISTS idx_operation_logs_created')));

    const countResult = await testPool.query('SELECT COUNT(*) as cnt FROM users');
    assert.equal(countResult.rows[0].cnt, '0');
    assert.equal(countResult.rowCount, 1);

    // Undefined parameters should bind as NULL just like node-postgres.
    const logResult = await testPool.query(
        'INSERT INTO operation_logs (username, action, detail, ip) VALUES ($1, $2, $3, $4)',
        ['alice', 'test', undefined, '127.0.0.1'],
    );
    assert.equal(logResult.rowCount, 1);
    const logged = mock.executed.find((entry) => entry.sql.startsWith('INSERT INTO operation_logs'));
    assert.deepEqual(logged?.params, ['alice', 'test', null, '127.0.0.1']);

    const client = await testPool.connect();
    try {
        await client.query('BEGIN');
        const target = await client.query('SELECT role FROM users WHERE username = $1 FOR UPDATE', ['alice']);
        assert.equal(target.rowCount, 1);
        assert.equal(target.rows[0].role, 'editor');
        const del = await client.query('DELETE FROM users WHERE username = $1', ['alice']);
        assert.equal(del.rowCount, 1);
        await client.query('COMMIT');
    } finally {
        client.release();
    }

    const updated = await testPool.query(
        'UPDATE users SET password_hash = $1, token_version = token_version + 1 WHERE username = $2 RETURNING token_version',
        ['hash', 'alice'],
    );
    assert.equal(updated.rowCount, 1);
    assert.equal(updated.rows[0].token_version, 1);

    const rbClient = await testPool.connect();
    try {
        await rbClient.query('BEGIN');
        await assert.rejects(
            rbClient.query('INSERT INTO users (username, nickname, password_hash, role) VALUES ($1, $2, $3, $4)', ['duplicate', 'dup', 'h', 'admin']),
            (err) => err?.code === '23505',
        );
        await rbClient.query('ROLLBACK');
    } finally {
        rbClient.release();
    }

    const txSqls = mock.executed.map((entry) => entry.sql);
    assert.ok(txSqls.includes('BEGIN'));
    assert.ok(txSqls.includes('COMMIT'));
    assert.ok(txSqls.includes('ROLLBACK'));

    // Verify simple-query ('Q') trailing-NUL trimming stays linear on large NUL padding.
    await new Promise((resolve, reject) => {
        const rawSocket = net.createConnection({ host: '127.0.0.1', port: mock.port }, () => {
            const startupBody = Buffer.from('user\0tester\0database\0mizuki_test\0\0', 'utf8');
            const startupHeader = Buffer.alloc(8);
            startupHeader.writeInt32BE(startupBody.length + 8, 0);
            startupHeader.writeInt32BE(196608, 4);
            const paddedSql = Buffer.concat([
                Buffer.from('SELECT COUNT(*) as cnt FROM users', 'utf8'),
                Buffer.alloc(20_000, 0),
            ]);
            rawSocket.write(Buffer.concat([
                startupHeader,
                startupBody,
                pgMessage('Q', paddedSql),
                pgMessage('X', Buffer.alloc(0)),
            ]));
        });
        rawSocket.on('error', reject);
        rawSocket.on('close', resolve);
        rawSocket.resume();
    });
    assert.equal(mock.executed.at(-1)?.sql, 'SELECT COUNT(*) as cnt FROM users');
});

test('avatar multer limits reject deeply nested fields and oversized array indices while allowing normal uploads', async (t) => {
    const app = express();
    app.disable('x-powered-by');
    const upload = multer({ storage: multer.memoryStorage(), limits: AVATAR_UPLOAD_LIMITS });
    app.post('/upload', upload.single('avatar'), (req, res) => {
        res.json({
            ok: true,
            note: req.body?.note ?? null,
            filename: req.file?.originalname ?? null,
            size: req.file?.size ?? 0,
        });
    });
    app.use((err, _req, res, _next) => {
        res.status(400).json({ code: err?.code || 'ERROR' });
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const sendField = async (fieldName) => {
        const boundary = '----MizukiTestBoundary';
        const body = [
            `--${boundary}`,
            `Content-Disposition: form-data; name="${fieldName}"`,
            '',
            'value',
            `--${boundary}--`,
            '',
        ].join('\r\n');
        const res = await fetch(`${base}/upload`, {
            method: 'POST',
            headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
            body,
        });
        return { status: res.status, data: await res.json() };
    };

    const nested = await sendField('a[b][c][d][e][f][g]');
    assert.equal(nested.status, 400);
    assert.equal(nested.data.code, 'LIMIT_FIELD_NESTING');

    const hugeIndex = await sendField('items[4294967294]');
    assert.equal(hugeIndex.status, 400);
    assert.equal(hugeIndex.data.code, 'LIMIT_FIELD_ARRAY_INDEX');

    // Valid multipart upload works with deduplicated type-is@2.1.0 + mime-types@3.0.2.
    const form = new FormData();
    form.append('note', 'ok');
    form.append('avatar', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'avatar.png');
    const validRes = await fetch(`${base}/upload`, { method: 'POST', body: form });
    assert.equal(validRes.status, 200);
    assert.deepEqual(await validRes.json(), { ok: true, note: 'ok', filename: 'avatar.png', size: 4 });

    // Malformed Content-Type does not crash multer / type-is@2.1.0.
    const malformedRes = await fetch(`${base}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'invalid!!!' },
        body: 'raw',
    });
    assert.equal(malformedRes.status, 200);
});

test('express 5, proxy-addr + ipaddr.js@2.5.0, cors, and wildcard routes work end-to-end', async (t) => {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback');
    app.use(cors({ origin: 'https://panel.example.com', credentials: true }));
    app.use(express.json());

    app.get('/ip', (req, res) => {
        res.cookie('pref', 'val123', { httpOnly: true, sameSite: 'lax', secure: true });
        res.json({ ip: req.ip });
    });

    app.get('/{*splat}', (req, res) => {
        res.json({ splat: req.params.splat || [] });
    });

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const ipRes = await fetch(`${base}/ip`, {
        headers: {
            Origin: 'https://panel.example.com',
            'X-Forwarded-For': '203.0.113.9, 127.0.0.1',
        },
    });
    assert.equal(ipRes.status, 200);
    assert.equal(ipRes.headers.get('access-control-allow-origin'), 'https://panel.example.com');
    const setCookie = ipRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /^pref=val123;/);
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('Secure'));
    assert.deepEqual(await ipRes.json(), { ip: '203.0.113.9' });

    const spaRes = await fetch(`${base}/posts/nested/page`);
    assert.equal(spaRes.status, 200);
    assert.deepEqual(await spaRes.json(), { splat: ['posts', 'nested', 'page'] });

    // CVE-2026-90711 guard with ipaddr.js@2.5.0: short-prefix IPv4-mapped IPv6 subnet
    // must not trust arbitrary IPv4 callers (127.0.0.1 is not inside ::ffff:10.0.0.0/104).
    const guardedApp = express();
    guardedApp.disable('x-powered-by');
    guardedApp.set('trust proxy', '::ffff:10.0.0.0/8');
    guardedApp.get('/ip', (req, res) => res.json({ ip: req.ip }));
    const guardedServer = await new Promise((resolve) => {
        const s = guardedApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(() => {
        guardedServer.closeAllConnections();
        guardedServer.close();
    });
    const guardedRes = await fetch(`http://127.0.0.1:${guardedServer.address().port}/ip`, {
        headers: { 'X-Forwarded-For': '203.0.113.77' },
    });
    assert.equal(guardedRes.status, 200);
    const guardedBody = await guardedRes.json();
    assert.notEqual(guardedBody.ip, '203.0.113.77');
});
