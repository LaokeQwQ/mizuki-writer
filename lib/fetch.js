/**
 * fetch() + JSON body parsing under a single timeout.
 *
 * Clearing the timer as soon as headers arrive (the previous pattern) left
 * `response.json()` unbounded, so a slow upstream could hang a request forever.
 */
export async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 10_000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        if (!response.ok) {
            // Drain the body so the underlying socket can be reused.
            await response.body?.cancel().catch(() => {});
            const error = new Error(`HTTP ${response.status}`);
            error.status = response.status;
            throw error;
        }
        return await response.json();
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new Error(`请求超时 (${timeoutMs}ms)`, { cause: error });
        }
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}
