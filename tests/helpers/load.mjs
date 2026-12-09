// Akar repo, dipakai tests/helpers/set.mjs untuk membaca modul Worker.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
