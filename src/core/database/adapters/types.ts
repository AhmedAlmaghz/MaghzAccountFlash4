/**
 * Database Adapter Interface
 * All database operations go through this abstraction
 *
 * Note: `any` is used for SQL parameters and arbitrary data shapes because
 * the adapter is a generic abstraction. Callers should use generics when
 * they know the row shape (e.g. `adapter.query<{ id: string }>(...)`).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export interface DbAdapter {
  // Connection
  ping(): Promise<{ success: boolean; message?: string; db?: string; }>;
  /**
   * Ensure the target schema is current before a destructive operation
   * (restore from backup). Optional: adapters that migrate lazily on every
   * query (PGlite) or through the main-process IPC handler (Electron) can
   * omit it — backupService calls it only when present.
   */
  ensureSchema?(): Promise<{ success: boolean; error?: string }>;

  // Generic CRUD
  // `errorCode` is the stable classification of a database failure (see
  // core/utils/pgErrors) — `error` carries the human sentence. Optional and
  // additive: an adapter that has nothing to classify simply omits it.
  query<T = any>(sql: string, params?: any[]): Promise<{ success: boolean; rows?: T[]; error?: string; errorCode?: string }>;
  transaction(queries: { sql: string; params?: any[] }[]): Promise<{ success: boolean; results?: any[]; error?: string; errorCode?: string }>;

  // Company
  getCompany(): Promise<{ success: boolean; data?: any; error?: string }>;
  /** Phase-29: sessionless existence probe for the boot gate. Optional — adapters without it degrade to the persisted onboarding flag. */
  hasCompany?(): Promise<{ success: boolean; exists?: boolean; error?: string }>;
  updateCompany(data: any, updatedBy?: string | null): Promise<{ success: boolean; error?: string }>;

  // Accounts
  getAccounts(companyId: string): Promise<{ success: boolean; data?: any[]; error?: string }>;
  createAccount(data: any): Promise<{ success: boolean; id?: string; error?: string }>;
  /**
   * The ledger of one account as raw rows (id, date, reference, description,
   * debit, credit, opening, sort_type). `sort_type = 0` marks the opening row
   * and appears only when `startDate` filters the window. Row→LedgerRow
   * mapping belongs to the caller, so the shape travels unchanged from
   * whichever driver answered.
   */
  getLedger(payload: { accountId: string; companyId: string; startDate?: string | null; endDate?: string | null }): Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;
  // Transactions
  getTransactions(companyId: string): Promise<{ success: boolean; data?: any[]; error?: string }>;
  createTransaction(data: any): Promise<{ success: boolean; id?: string; error?: string }>;

  // Products
  getProducts(companyId: string): Promise<{ success: boolean; data?: any[]; error?: string }>;
  /**
   * `warning` = the row exists but a follow-up step did not land (m2m
   * categories, base unit, opening stock). Additive and optional so existing
   * callers keep their behaviour; a create that reports plain success while
   * silently dropping a financial effect is a lie the UI cannot show.
   *
   * `openingStockPosted` is an explicit fact, not something derived from the
   * request: it is true only when the opening-stock movement and its balanced
   * journal entry were actually written.
   */
  createProduct(data: any): Promise<{ success: boolean; id?: string; error?: string; warning?: string; openingStockPosted?: boolean }>;

  // Contacts (Customers/Suppliers)
  getContacts(companyId: string, type?: string): Promise<{ success: boolean; data?: any[]; error?: string }>;
  createContact(data: any): Promise<{ success: boolean; id?: string; error?: string }>;

  // Onboarding / Seeding (must be implemented by ALL adapters — not Electron-specific)
  // A full DATABASE_URL is the preferred form (one paste for any provider);
  // the legacy host/port parts are converted to a URL by the receiver.
  updateConfig(config: { host?: string; port?: number | string; database?: string; user?: string; password?: string; databaseUrl?: string }): Promise<{ success: boolean; connectionId?: string; error?: string }>;
  clearAll(payload?: { confirm?: boolean; username?: string; password?: string }): Promise<{ success: boolean; error?: string }>;
  seedDefault(adminPassword?: string, company?: CompanySeedProfile, opts?: SeedUserOptions): Promise<{ success: boolean; companyId?: string; adminPassword?: string; error?: string }>;
  seedDemo(adminPassword?: string, company?: CompanySeedProfile, opts?: SeedUserOptions): Promise<{ success: boolean; companyId?: string; adminPassword?: string; error?: string }>;
}

/**
 * Relay-bootstrap split: the relay guard bans `password_hash` on the client
 * channel absolutely, so user creation cannot travel as client SQL. The
 * relay creates company + admin/accountant server-side (bootstrap-users
 * action), logs in, then runs the shared seed with `skipUsers` — every later
 * statement is ordinary tenant-scoped DML the guard accepts. All other
 * backends omit `opts` and take the legacy path (company + users inline).
 */
export interface SeedUserOptions {
  /** Skip seedCompanyAndAdmin + seedAccountantUser; use the given ids. */
  skipUsers?: boolean;
  companyId?: string;
  adminId?: string;
}

/**
 * Company profile captured by the onboarding wizard. Passed (optionally)
 * into the seed calls so the seeded company row carries the user's data
 * instead of hardcoded demo values.
 */
export interface CompanySeedProfile {
  name?: string;
  nameEn?: string;
  currency?: string;
  taxNumber?: string;
  address?: string;
  phone?: string;
  email?: string;
  dateFormat?: string;
  decimalPlaces?: number;
  calendar?: string;
  fiscalYearStart?: string;
}
/* eslint-enable @typescript-eslint/no-explicit-any */
