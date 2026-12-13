// Post-migration smoke test for production. Usage: node --env-file=.env.local scripts/verify-prod.mjs [https://thecompasss.com]
const base = process.argv[2] || 'https://thecompasss.com'
const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY
let fail = 0
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++ }
const rest = (p) => fetch(`${url}/rest/v1/${p}`, { headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: 'count=exact' } })

for (const [t, q] of [['scholarships', 'select=id&limit=1'], ['session_feedback', 'select=id&limit=1'],
  ['session_transcripts', 'select=id&limit=1'], ['bookings', 'select=mentor_response,mentor_response_at,mentor_response_note&limit=1']]) {
  const r = await rest(`${t}?${q}`); ok(r.ok, `db: ${t} reachable (${r.status})`)
}
const s = await rest('scholarships?select=kind&limit=100')
const rows = s.ok ? await s.json() : []
ok(rows.length >= 19, `db: scholarships seeded (${rows.length} rows, expect >= 19)`)
ok(rows.some(x => x.kind === 'admission'), 'db: admission guides present')

const chat = async (message) => {
  const r = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: message }] }) })
  return (await r.text())
}
const en = await chat('What scholarships can an Egyptian student get for a master in Germany?')
ok(/DAAD/i.test(en), 'chat EN: grounded answer mentions DAAD')
ok(!/database (is )?(down|unavailable)/i.test(en), 'chat EN: no database-down reply')
const ar = await chat('إيه المنح المتاحة للماجستير في السويد؟')
ok(/السويد|Swedish|SI/.test(ar) && /[؀-ۿ]/.test(ar), 'chat AR: Arabic answer about Sweden')
console.log(fail ? `\n${fail} check(s) failed` : '\nAll checks passed')
process.exit(fail ? 1 : 0)
