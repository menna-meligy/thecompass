import { NextRequest } from "next/server";

/** Call a route handler the way Next would, and read back status + JSON. */
export async function call(
  handler: (req: NextRequest) => Promise<Response>,
  opts: { method?: string; url?: string; query?: Record<string, string>; json?: unknown; form?: FormData } = {},
) {
  const url = new URL(opts.url ?? "http://localhost/api/test");
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  const init: RequestInit = { method: opts.method ?? (opts.json || opts.form ? "POST" : "GET") };
  if (opts.json !== undefined) {
    init.body = JSON.stringify(opts.json);
    init.headers = { "content-type": "application/json" };
  }
  if (opts.form) init.body = opts.form;
  const res = await handler(new NextRequest(url, init as never));
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

export function formOf(fields: Record<string, string | undefined>, files: { name: string; type: string; bytes: number | Buffer }[] = []) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) f.set(k, v);
  for (const file of files) {
    const buf = typeof file.bytes === "number" ? Buffer.alloc(file.bytes, 1) : file.bytes;
    f.append("files", new File([new Uint8Array(buf)], file.name, { type: file.type }));
  }
  return f;
}
