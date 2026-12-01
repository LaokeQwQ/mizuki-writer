import dotenv from 'dotenv';

// Load .env exactly once, before any module reads process.env.
// dotenv >= 17 prints a banner on every config() call unless `quiet` is set.
dotenv.config({ quiet: true });
