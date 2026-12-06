// Vercel function powering every AI feature in Matchday AI. Needs env var GROQ_API_KEY (optional: GROQ_MODEL).
const BASE = `You are "The Dugout", the AI analyst inside a cricket fan app. A fan of DATA.fanTeam watches the last five overs of a chase.
Speak from the fan's side ("we", "us" = DATA.fanTeam). Use ONLY facts and numbers present in DATA; never invent statistics.
Reason about form (last5), venue record, today's pitch (DATA.venue), match-ups and the live situation (need, balls left, wickets).
Write like a sharp, plain-spoken broadcast analyst. No slang labels, no hype words. Figures are illustrative demo data.
Return ONLY valid JSON, no markdown.`;

const TASKS = {
  ask: (b) => ({
    sys: `${BASE}
Schema: {"verdict":string max 8 words,"tone":"g"|"y"|"r","summary":string max 55 words,"evidence":[up to 2 short strings from recent innings in DATA],"splits":[up to 3 [label,value] pairs copied from DATA],"players":[up to 3 keys of DATA.players]}
tone: g = good news for the fan team, r = bad news, y = uncertain. If DATA cannot answer, say so in summary.`,
    user: `DATA: ${JSON.stringify(b.data)}\nQUESTION: ${b.q}`,
  }),
  verdict: (b) => ({
    sys: `${BASE}
Write the headline verdict. Candidates are ranked by our model; keep the order unless DATA clearly disagrees.
The headline must be an insight or a decision (e.g. "Gettable, but only if Tilak bats deep"). Never restate the score or the target. Name a player or a tactic.
Schema: {"headline":string max 8 words,"body":string max 40 words with a concrete plan,"picks":[{"id":candidate id,"tag":string max 3 words (e.g. "The anchor","Death-over option"),"line":string max 18 words with a number from DATA}]} with 2 or 3 picks.`,
    user: `CANDIDATES: ${JSON.stringify(b.cands)}\nDATA: ${JSON.stringify(b.data)}`,
  }),
  brief: (b) => ({
    sys: `${BASE}
Write a live briefing for the fan, in full plain-English sentences like a commentator (no shorthand, no abbreviations like 'Tilt' or 'RRR'); name players by surname.
Schema: {"catchup":[2 strings, each max 28 words: what happened since 15.0 overs and who the momentum favours],"story":[3 strings, each max 32 words: how the match got here, where it stands, what decides it],"needs":[3 strings, each max 7 words: what must go our way]}
If no balls have been bowled since 15.0, recap the situation at 15.0 instead.`,
    user: `DATA: ${JSON.stringify(b.data)}`,
  }),
  primed: (b) => ({
    sys: `${BASE}
Scout the players most likely to decide the result from here. Weigh recent form (last5), venue record, today's pitch and conditions (DATA.venue), match-ups (headToHead, situationalSplits) and who is actually available (batting soon / bowling overs left).
Schema: {"picks":[exactly 4 of {"id":key of DATA.players,"score":integer 50-99 (win impact from here),"tags":[2 strings, max 3 words each, professional e.g. "Form peak","Pitch match","Strong vs spin"],"line":string max 24 words citing a number from DATA}]} ranked best first.`,
    user: `DATA: ${JSON.stringify(b.data)}`,
  }),
  matchup: (b) => ({
    sys: `${BASE}
Assess one player (DATA.players has a single entry) for the situation right now.
Schema: {"label":string max 3 words, professional (e.g. "Strong matchup","Slow starter vs spin","Reliable at the death"),"tone":"g"|"y"|"r","note":string max 30 words,"analysis":string max 60 words covering form, venue, pitch and the key match-up}`,
    user: `DATA: ${JSON.stringify(b.data)}`,
  }),
};

async function groq(body, key) {
  return fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function parse(text) {
  try { return JSON.parse(text); } catch {}
  const a = text.indexOf('{'), z = text.lastIndexOf('}');
  if (a >= 0 && z > a) return JSON.parse(text.slice(a, z + 1));
  throw new Error('no json');
}

export default async function handler(req, res) {
  const key = process.env.GROQ_API_KEY;
  const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
  if (req.method === 'GET') return res.status(200).json({ ok: true, keySet: !!key, model });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!key) return res.status(500).json({ error: 'GROQ_API_KEY is not set in Vercel' });
  const b = req.body || {};
  const make = TASKS[b.task];
  if (!make) return res.status(400).json({ error: 'Unknown task' });
  if (JSON.stringify(b.data || {}).length > 30000 || (b.q && String(b.q).length > 200)) return res.status(400).json({ error: 'Input too large' });
  const { sys, user } = make(b);
  const messages = [{ role: 'system', content: sys }, { role: 'user', content: user }];
  const big = model, small = 'openai/gpt-oss-20b';
  // Spread load across two models: Groq's free-tier limits are per model.
  const order = ['brief', 'verdict'].includes(b.task) ? [small, big] : [big, small];
  const tries = order.flatMap((m) => [
    { model: m, response_format: { type: 'json_object' }, reasoning_effort: 'low', max_completion_tokens: 1800 },
    { model: m, max_completion_tokens: 1800 },
  ]);
  let last = '', limited = false;
  for (const t of tries) {
    try {
      const r = await groq({ ...t, messages }, key);
      if (!r.ok) {
        last = `Groq ${r.status}: ${(await r.text()).slice(0, 160)}`;
        if (r.status === 401) break;
        if (r.status === 429) { limited = true; await new Promise((z) => setTimeout(z, 600)); }
        continue;
      }
      const j = await r.json();
      return res.status(200).json(parse(j.choices[0].message.content || ''));
    } catch (e) { last = String(e.message || e); }
  }
  if (limited) return res.status(429).json({ error: last });
  return res.status(502).json({ error: last || 'AI request failed' });
}
