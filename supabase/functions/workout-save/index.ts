// FEAT-32: cloud autosave. The app pushes the in-progress (and finished) session here as one
// (workout_date, workout_type) row. Unlike the app's direct REST insert (`ignore-duplicates`, and
// anon has no UPDATE policy) this is a real upsert, so later saves — more sets done, a Galaxy
// Watch screenshot scanned afterwards — update the same row instead of being dropped.
//
// Merge rules: only fields that arrive *and* validate are written, so an autosave that has no
// heart-rate yet never blanks a heart-rate saved earlier. `exercises` is written only when the
// array is non-empty (sprints send [] and keep whatever the row already has).
//
// Access: verify_jwt = true (the app's anon key passes the gateway, same as workout-watch-sync).
// The service role never leaves this function. It can only write the `workouts` columns below.
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
};

// Mirrors the workouts_workout_type CHECK constraint.
const WORKOUT_TYPES = new Set(['upper', 'push', 'pull', 'legs', 'arms', 'flex', 'sprint', 'recovery']);
const LOCATIONS = new Set(['Home Gym', 'Lifetime Fitness']);

// Mirrors the workouts CHECK constraints plus physiological bounds. Out-of-range values are
// dropped (and reported in `skipped`) instead of failing the whole save.
const NUMERIC_FIELDS: Record<string, [number, number]> = {
  duration_minutes: [1, 240],
  avg_heart_rate: [40, 230],
  max_heart_rate: [40, 240],
  calories_burned: [1, 5000],
};

const MAX_EXERCISES = 60;
const MAX_NOTES = 4000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!SUPABASE_URL || !SERVICE_ROLE) return json({ error: 'Missing Supabase configuration' }, 500);

  let body: Record<string, any>;
  try {
    body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('expected a JSON object');
  } catch (e) {
    return json({ error: `Bad request: ${(e as Error).message}` }, 400);
  }

  const { workout_date, workout_type } = body;
  if (typeof workout_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(workout_date) || Number.isNaN(Date.parse(workout_date))) {
    return json({ error: 'workout_date must be YYYY-MM-DD' }, 400);
  }
  if (typeof workout_type !== 'string' || !WORKOUT_TYPES.has(workout_type)) {
    return json({ error: `Invalid workout_type: ${workout_type}` }, 400);
  }

  const row: Record<string, unknown> = { workout_date, workout_type };
  const skipped: string[] = [];

  if (body.location !== undefined && body.location !== null) {
    if (typeof body.location === 'string' && LOCATIONS.has(body.location)) row.location = body.location;
    else skipped.push('location');
  }

  if (body.exercises !== undefined && body.exercises !== null) {
    if (Array.isArray(body.exercises) && body.exercises.length <= MAX_EXERCISES) {
      if (body.exercises.length > 0) row.exercises = body.exercises;
    } else skipped.push('exercises');
  }

  if (typeof body.session_notes === 'string' && body.session_notes.trim()) {
    row.session_notes = body.session_notes.slice(0, MAX_NOTES);
  }

  for (const [field, [lo, hi]] of Object.entries(NUMERIC_FIELDS)) {
    const v = body[field];
    if (v === null || v === undefined || v === '') continue;
    const n = Math.round(Number(v));
    if (Number.isFinite(n) && n >= lo && n <= hi) row[field] = n;
    else skipped.push(field);
  }

  try {
    // PostgREST upsert on the unique (workout_date, workout_type) index. merge-duplicates only
    // updates the columns present in the payload, which is what makes the merge rules above hold.
    const res = await fetch(`${SUPABASE_URL}/rest/v1/workouts?on_conflict=workout_date,workout_type&select=id`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SERVICE_ROLE,
        Authorization: `Bearer ${SERVICE_ROLE}`,
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: JSON.stringify(row),
    });
    if (!res.ok) return json({ error: 'Supabase error', detail: await res.text() }, 502);
    const rows = await res.json();
    return json({ ok: true, id: Array.isArray(rows) && rows[0] ? rows[0].id : null, fields: Object.keys(row), skipped });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
