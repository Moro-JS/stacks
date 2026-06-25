// Tenancy configuration — read from env with sensible dev defaults so the module
// works out of the box with zero infra (SQLite). Getters are lazy so env changes
// are picked up at call time.
export const tenancyConfig = {
  /** SQLite file for the tenancy store. Point at a durable volume in prod. */
  get dbFile(): string {
    return process.env.TENANCY_DB_FILE || './data/tenancy.db';
  },

  /** Public base URL of your app — used to build invite accept links. */
  get appUrl(): string {
    return process.env.APP_URL || 'http://localhost:3000';
  },
};
