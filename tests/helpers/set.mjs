// Memuat beberapa modul Worker sekaligus dalam satu folder sementara, dengan impor relatif diganti stub.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { pathToFileURL } from "node:url";
import { ROOT } from "./load.mjs";
export const STUB_SECURITY = `export const validLat=(v)=>Number.isFinite(v)&&Math.abs(v)<=90; export const validLng=(v)=>Number.isFinite(v)&&Math.abs(v)<=180; export const cleanText=(s)=>String(s??""); export const isNum=(v)=>typeof v==="number"&&Number.isFinite(v);
export function haversineM(a,b){const r=Math.PI/180,dLa=(b.lat-a.lat)*r,dLo=(b.lng-a.lng)*r,h=Math.sin(dLa/2)**2+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dLo/2)**2;return 2*6371000*Math.asin(Math.sqrt(h))}`;
export const STUB_INDEX = `export const mem=globalThis.__kv=globalThis.__kv||new Map(); export async function kvGet(e,k){const v=mem.get(k);return v===undefined?null:JSON.parse(v)} export async function kvSet(e,k,v){mem.set(k,JSON.stringify(v))} export async function pushAll(){}`;
/** mods = { "engine.mjs": ["gps-worker/engine.js", [[from,to],...]] , ...extra stub files as string } */
export async function loadSet(mods, entry) {
  const dir = mkdtempSync(join(tmpdir(), "set-"));
  for (const [name, spec] of Object.entries(mods)) {
    if (typeof spec === "string") { writeFileSync(join(dir, name), spec); continue; }
    let s = readFileSync(join(ROOT, spec[0]), "utf8"); for (const [a, b] of spec[1] || []) s = s.split(a).join(b);
    writeFileSync(join(dir, name), s);
  }
  return import(pathToFileURL(join(dir, entry)).href + "?t=" + Date.now());
}
