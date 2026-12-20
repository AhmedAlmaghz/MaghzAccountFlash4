export const isElectronPg = () => true;
export const isElectron = () => true;
export async function getDbAdapter(): Promise<never> {
  throw new Error('stub adapter should not be reached on the electron path');
}
