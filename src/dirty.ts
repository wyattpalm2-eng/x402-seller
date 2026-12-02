/** A tiny hook so modules can say "state changed, save soon" without importing persist.ts (no cycles). */
let hook: (reason: string) => void = () => {};
export const markDirty = (reason: string) => { try { hook(reason); } catch { /* never throw into a request */ } };
export const setDirtyHook = (f: (reason: string) => void) => { hook = f; };
