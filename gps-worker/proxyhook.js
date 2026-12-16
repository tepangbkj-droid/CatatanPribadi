let fn = null;
export const INTERNAL_ORIGIN = "https://cctv.internal";
const rnd = () => (globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : String(Math.random()).slice(2) + String(Date.now()));
let _internalKey = "";
const getInternalKey = () => (_internalKey || (_internalKey = rnd() + rnd()));
export const APP_ORIGIN = "https://id.bukukas.app";
export const isInternal = (req) => !!req && req.headers.get("x-internal-worker-key") === getInternalKey();
export const internalHeaders = () => ({ accept: "*/*", origin: APP_ORIGIN, referer: APP_ORIGIN + "/", "x-internal-worker-key": getInternalKey() });
export function setProxyGet(f) { fn = f; }
export function proxyGet(env, pathQuery) { return fn ? fn(env, pathQuery) : null; }
export function internalPath(u) { try { const x = new URL(u); return x.origin === INTERNAL_ORIGIN ? x.pathname + x.search : null; } catch (e) { return null; } }
