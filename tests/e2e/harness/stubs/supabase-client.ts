const w = window as unknown as { __uid?: string | null };
export const createClient = () => ({
  auth: { getUser: async () => ({ data: { user: w.__uid ? { id: w.__uid } : null } }) },
  channel: () => ({ on() { return this; }, subscribe() { return this; } }),
  removeChannel() {},
  storage: {
    from: (bucket: string) => ({
      // The real client PUTs the file to a signed URL; here it goes to the test server.
      uploadToSignedUrl: async (path: string, _token: string, blob: Blob) => {
        const r = await fetch(`/__upload/${bucket}/${path}`, { method: "PUT", body: blob, headers: { "content-type": blob.type || "application/octet-stream" } });
        return { data: r.ok ? { path } : null, error: r.ok ? null : { message: "upload failed" } };
      },
    }),
  },
});
