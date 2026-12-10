/**
 * Back-compat re-export: the implementation lives in
 * api/_lib/batchQueueCore.js (the only location the Electron packager ships
 * into the asar — see the packaging note there). Renderer imports keep
 * their path; the main process imports the canonical file directly.
 * Phase-23: this core is the single implementation of every ai_job_*
 * statement for BOTH transports (desktop pg + browser PGlite).
 */
export * from '../../../../api/_lib/batchQueueCore.js';
