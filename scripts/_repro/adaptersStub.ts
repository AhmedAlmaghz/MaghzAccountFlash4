export const isElectronPg = () => true;
export const isElectron = () => true;
export const getDbMode = () => 'pg' as const;
export const isDbModeExplicit = () => true;
export const setDbMode = () => undefined;
export const setDbModeExplicit = () => undefined;
export const getTransportMode = () => 'electron';
export const setTransportMode = () => undefined;
export const isRelayRouteActive = async () => false;
export const probeServerDatabase = async () => ({ configured: false, reachable: false, source: 'stub' });
export async function getDbAdapter(): Promise<never> {
  throw new Error('stub adapter should not be reached on the electron path');
}
