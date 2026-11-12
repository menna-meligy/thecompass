// Builds the harness: the real components bundled with esbuild, styled by the
// project's own Tailwind. Output goes to tests/e2e/.out (ignored by git).
import esbuild from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const out = path.join(here, ".out");
fs.mkdirSync(out, { recursive: true });

const stub = (f) => path.join(here, "harness/stubs", f);
const redirects = new Map([
  ["next-intl", stub("next-intl.ts")],
  ["next/navigation", stub("next-navigation.ts")],
  ["next/link", stub("next-link.tsx")],
  ["@/components/booking/BookingFlow", stub("booking-flow.tsx")],
  ["@/lib/supabase/client", stub("supabase-client.ts")],
]);

await esbuild.build({
  entryPoints: [path.join(here, "harness/entry.tsx")],
  bundle: true,
  format: "iife",
  outfile: path.join(out, "bundle.js"),
  jsx: "automatic",
  sourcemap: "inline",
  define: { "process.env.NODE_ENV": '"development"', "process.env.NEXT_PUBLIC_DEFAULT_MEET_LINK": '""' },
  logLevel: "warning",
  plugins: [
    {
      name: "harness-aliases",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          if (redirects.has(args.path)) return { path: redirects.get(args.path) };
          if (args.path.startsWith("@/")) {
            const base = path.join(root, "src", args.path.slice(2));
            for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
              if (fs.existsSync(base + ext) && fs.statSync(base + ext).isFile()) return { path: base + ext };
            }
          }
          return null;
        });
      },
    },
  ],
});

const cssIn = fs.readFileSync(path.join(root, "src/app/globals.css"), "utf8").replace(/@import url\([^)]*\);?/g, "");
const css = await postcss([tailwind({ base: root })]).process(cssIn, { from: path.join(root, "src/app/globals.css") });
fs.writeFileSync(path.join(out, "style.css"), css.css);

fs.writeFileSync(
  path.join(out, "index.html"),
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><title>harness</title></head><body style="margin:0"><div id="root"></div><script src="/bundle.js"></script></body></html>`,
);
console.log("harness built:", out);
