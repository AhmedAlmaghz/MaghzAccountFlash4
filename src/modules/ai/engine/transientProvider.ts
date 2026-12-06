/**
 * Transient-provider classification — Phase-2: re-exported from the shared
 * plain-JS policy core (../api/providerPolicy.js) so the engine, both
 * transports and the Electron main process classify identically by
 * construction, not by copy discipline. Kept as a module so existing
 * imports (runLoop, providers) keep their paths.
 */
export { isTransientProviderError, isTransientProviderStatus } from '../api/providerPolicy.js';
