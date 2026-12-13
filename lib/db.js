import './env.js';
import postgres from 'postgres';

const STARTUP_ENV_KEYS = ['PGAPPNAME', 'PGOPTIONS', 'PGCLIENT_ENCODING', 'PGREPLICATION'];

function assertNoNulByte(value, fieldName) {
    if (typeof value === 'string' && value.includes('\0')) {
        throw new Error(`数据库配置 ${fieldName} 不能包含 NUL 字节`);
    }
    return value;
}

function parsePgPort(rawPort) {
    const parsed = Number.parseInt(String(rawPort ?? '5432'), 10);
    return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : 5432;
}

function toQueryResult(result) {
    const rows = Array.isArray(result) ? Array.from(result) : [];
    const rowCount = typeof result?.count === 'number' ? result.count : rows.length;
    return { rows, rowCount };
}

/**
 * Create a pg.Pool-compatible query/transaction wrapper backed by `postgres`.
 */
export function createDbPool(overrides = {}, env = process.env) {
    for (const key of STARTUP_ENV_KEYS) {
        assertNoNulByte(env[key], key);
    }

    const host = assertNoNulByte(overrides.host ?? (env.PG_HOST || 'localhost'), 'PG_HOST');
    const port = parsePgPort(overrides.port ?? env.PG_PORT);
    const database = assertNoNulByte(overrides.database ?? (env.PG_DATABASE || 'mizuki_admin'), 'PG_DATABASE');
    const username = assertNoNulByte(overrides.username ?? (env.PG_USER || 'mizuki_write'), 'PG_USER');
    const hasPasswordOverride = Object.prototype.hasOwnProperty.call(overrides, 'password');
    const rawPassword = hasPasswordOverride ? overrides.password : (env.PG_PASSWORD || undefined);
    const password = rawPassword !== undefined ? assertNoNulByte(rawPassword, 'PG_PASSWORD') : undefined;
    const ssl = overrides.ssl !== undefined
        ? overrides.ssl
        : env.PG_SSL === 'true'
            ? { rejectUnauthorized: env.PG_SSL_REJECT_UNAUTHORIZED !== 'false' }
            : false;

    let closing = false;
    const sql = postgres({
        host,
        port,
        database,
        username,
        password,
        max: overrides.max ?? 10,
        idle_timeout: overrides.idle_timeout ?? 30,
        connect_timeout: overrides.connect_timeout ?? 10,
        fetch_types: overrides.fetch_types ?? true,
        transform: { undefined: null },
        ssl,
        onnotice: () => {},
        onclose: (_id, error) => {
            if (!closing && error && error.code !== 'CONNECTION_ENDED' && error.code !== 'CONNECTION_CLOSED') {
                console.error('PostgreSQL 空闲连接错误:', error.message);
            }
        },
    });

    return {
        async query(text, params = []) {
            const result = await sql.unsafe(text, params);
            return toQueryResult(result);
        },
        async connect() {
            const reserved = await sql.reserve();
            return {
                async query(text, params = []) {
                    const result = await reserved.unsafe(text, params);
                    return toQueryResult(result);
                },
                release() {
                    reserved.release();
                },
            };
        },
        async end() {
            closing = true;
            await sql.end({ timeout: 5 });
        },
    };
}

const pool = createDbPool();

const INIT_STATEMENTS = [
    `CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(64) UNIQUE NOT NULL,
        nickname VARCHAR(64),
        password_hash TEXT NOT NULL,
        avatar VARCHAR(512) DEFAULT '',
        role VARCHAR(16) DEFAULT 'admin',
        token_version INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0',
    `CREATE TABLE IF NOT EXISTS login_history (
        id SERIAL PRIMARY KEY,
        username VARCHAR(64) NOT NULL,
        ip VARCHAR(64),
        user_agent TEXT DEFAULT '',
        success BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS operation_logs (
        id SERIAL PRIMARY KEY,
        username VARCHAR(64),
        action VARCHAR(128) NOT NULL,
        detail TEXT DEFAULT '',
        ip VARCHAR(64),
        created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    'CREATE INDEX IF NOT EXISTS idx_login_history_created ON login_history(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_operation_logs_created ON operation_logs(created_at DESC)',
];

// 自动建表
export async function initDatabase(targetPool = pool) {
    const client = await targetPool.connect();
    try {
        for (const statement of INIT_STATEMENTS) {
            await client.query(statement);
        }

        // 迁移：如果 .env 中有旧的单用户配置，且 users 表为空，则导入
        const { rows } = await client.query('SELECT COUNT(*) as cnt FROM users');
        if (Number.parseInt(rows[0].cnt, 10) === 0 && process.env.ADMIN_PASSWORD_HASH) {
            const username = process.env.ADMIN_USERNAME || 'admin';
            await client.query(
                'INSERT INTO users (username, nickname, password_hash, role) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
                [username, username, process.env.ADMIN_PASSWORD_HASH, 'admin']
            );
            console.log(`✅ 已将 .env 中的管理员 "${username}" 迁移到数据库`);
        }

        console.log('✅ 数据库表初始化完成');
    } finally {
        client.release();
    }
}

export default pool;
