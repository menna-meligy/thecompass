export const useLocale = () => (window as unknown as { __lang?: string }).__lang ?? "en";
