const w = window as unknown as { __uid?: string | null };
export const createClient = () => ({
  auth: { getUser: async () => ({ data: { user: w.__uid ? { id: w.__uid } : null } }) },
  channel: () => ({ on() { return this; }, subscribe() { return this; } }),
  removeChannel() {},
});
