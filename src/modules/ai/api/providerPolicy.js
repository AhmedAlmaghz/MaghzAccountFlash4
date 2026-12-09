/**
 * Back-compat re-export: the implementation moved to api/_lib/providerPolicy.js
 * (the only location the Electron packager ships into the asar — see the
 * packaging note there). Renderer imports keep their path; the main process
 * imports the canonical file directly.
 */
export * from '../../../../api/_lib/providerPolicy.js';
