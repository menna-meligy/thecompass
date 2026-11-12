// The harness has no Next router: record calls so tests can assert on them.
const w = window as unknown as { __nav?: { refresh: number; push: string[] } };
w.__nav = w.__nav ?? { refresh: 0, push: [] };
export const useRouter = () => ({
  refresh: () => { w.__nav!.refresh++; },
  push: (to: string) => { w.__nav!.push.push(to); },
});
export const usePathname = () => "/en/workshops/harness";
