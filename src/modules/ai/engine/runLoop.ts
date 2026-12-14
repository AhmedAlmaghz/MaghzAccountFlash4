// Room for: searches → write confirmation → resume → up to 2 anti-fabrication
// correction cycles, without starving legitimate multi-document requests.
export const MAX_ITERATIONS = 10;

// Transient provider policy lives in ./transientProvider (single source,
// mirrored in electron/aiHandler.js and re-exported by providers.ts).
export { isTransientProviderError, isTransientProviderStatus } from './transientProvider';
