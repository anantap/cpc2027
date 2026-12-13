const { redis } = require('../lib/redis');
const { fetchSplits } = require('../lib/splits');
const { writeSummary, writeLogSummary } = require('../lib/coach');

// Plan details come from the page; keep them short and plain.
function clean(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 160) : undefined;
}

const SESSION_ID = /^(consol|tussen|build|final)-w\d{1,2}-r\d$/;
// Tips are rewritten when the next session changes (e.g. it was skipped), at most this often per run.
const MAX_REWRITES = 6;
// Splits are moving time from this version on. The first version (marked 'moving', live from
// BAD_SPLITS_SINCE) also dropped running seconds where the GPS distance didn't update, so its
// summaries were written with splits that were too fast.
const SPLITS = 'moving-v2';
const BAD_SPLITS_SINCE = '2026-10-09T11:29:00Z';

function cleanSession(s) {
  if (!s || typeof s !== 'object') return null;
  return { label: clean(s.label), distance: clean(s.distance), description: clean(s.description), week: clean(s.week) };
}

function pace(run) {
  const sec = Math.round(run.moving_time_s / run.distance_km);
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') + ' /km';
}

function cleanUpcoming(list) {
  return (Array.isArray(list) ? list : []).slice(0, 4).map((s) => s && typeof s === 'object' && typeof s.id === 'string' && SESSION_ID.test(s.id)
    ? { id: s.id, label: clean(s.label), distance: clean(s.distance), km: Number(s.km) || 0, description: clean(s.description), week: clean(s.week) }
    : null).filter(Boolean);
}

const DAY = 86400000;

// Kilometres in the 7 days up to this run and the 7 days before, and runs on back-to-back days.
function load(runs, index) {
  const at = Date.parse(runs[index].date);
  const km = (from, to) => Math.round(runs.filter((r) => { const t = Date.parse(r.date); return t > from && t <= to; })
    .reduce((s, r) => s + r.distance_km, 0) * 10) / 10;
  const week = runs.filter((r) => { const t = Date.parse(r.date); return t > at - 7 * DAY && t <= at; }).map((r) => Date.parse(r.date));
  return {
    km_last_7_days: km(at - 7 * DAY, at),
    km_previous_7_days: km(at - 14 * DAY, at - 7 * DAY),
    back_to_back_days: week.some((t) => week.includes(t - DAY)),
  };
}

function describe(run) {
  return { date: run.date, start: run.start, name: run.name, distance_km: run.distance_km, moving_time_s: run.moving_time_s, pace: pace(run) };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const runs = (await redis.get('runs')) || [];

  // GET: every summary written so far, keyed by run id.
  if (req.method === 'GET') {
    if (!runs.length) return res.status(200).json({});
    const values = await redis.mget(...runs.map((r) => 'summary:' + r.id));
    const out = {};
    runs.forEach((r, i) => { if (values[i]) out[r.id] = values[i]; });
    return res.status(200).json(out);
  }

  if (req.method !== 'POST') return res.status(405).send('Method Not Allowed');

  // POST: write the summary for one run, once. Only runs we imported can be summarised.
  const { id, planned, next, skipped, upcoming, mode, refresh } = req.body || {};
  // The running log has no schedule: no next session to follow, and the log version of the coach.
  const log = mode === 'log';
  const index = runs.findIndex((r) => r.id === id);
  if (index === -1) return res.status(404).send('Unknown run');

  const key = 'summary:' + id;
  const nextId = next && typeof next.id === 'string' && SESSION_ID.test(next.id) ? next.id : null;
  const [existing, feels] = await Promise.all([redis.get(key), redis.hgetall('feel')]);
  const feel = (feels || {})[id] || null;
  // How the run felt is added after the run; a new answer gets the tips rewritten once.
  const feelAt = feel ? feel.at : null;
  const feelChanged = !!existing && (existing.feel_at || null) !== feelAt;
  // Summaries from before the current splits get checked once (see below).
  const current = existing && existing.splits === SPLITS;
  const badSplits = existing && existing.splits === 'moving' && existing.created >= BAD_SPLITS_SINCE;
  const sameNext = log || existing && existing.next_id === nextId;
  // Asked from the log for a summary written with the schedule: written again once, without it.
  const toLog = log && refresh === true && !!existing && existing.mode !== 'log';
  if (current && !feelChanged && !toLog && (sameNext || (existing.rewrites || 0) >= MAX_REWRITES)) {
    return res.status(200).json(existing);
  }
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).send('Coach not configured');
  if (!(await redis.set('summary-lock:' + id, 1, { nx: true, ex: 120 }))) {
    return res.status(202).json({ pending: true });
  }

  try {
    const run = runs[index];
    let splits = [];
    let stopped = false;
    try {
      const both = await fetchSplits(run.id);
      splits = both.moving;
      // Did a stop make any kilometre noticeably slower in the old, elapsed-time splits?
      stopped = both.elapsed.some((s, i) => !splits[i] || s.seconds - splits[i].seconds >= 10);
    } catch (err) {
      console.error('Splits:', err);
      if (existing && !current) return res.status(200).json(existing);
    }
    // An old summary is rewritten if its splits were off (a stop, or the first moving-time version)
    // or its next session changed.
    if (existing && !current && !badSplits && !stopped && !feelChanged && !toLog && (sameNext || (existing.rewrites || 0) >= MAX_REWRITES)) {
      const checked = { ...existing, splits: SPLITS };
      await redis.set(key, checked);
      return res.status(200).json(checked);
    }
    const write = log ? writeLogSummary : writeSummary;
    const summary = await write({
      run: describe(run),
      km_splits: splits.map((s) => ({
        km: s.km,
        time: Math.floor(s.seconds / 60) + ':' + String(s.seconds % 60).padStart(2, '0'),
        ...(s.partial_m ? { partial_m: s.partial_m } : {}),
      })),
      planned_session: cleanSession(planned),
      next_planned_session: cleanSession(next),
      skipped_since: (Array.isArray(skipped) ? skipped : []).slice(0, 4).map(cleanSession),
      recent_runs: runs.slice(Math.max(0, index - 6), index).map(describe),
      feel,
      recent_feel: runs.slice(Math.max(0, index - 6), index).filter((r) => feels && feels[r.id])
        .map((r) => ({ date: r.date, effort: feels[r.id].effort, shin: feels[r.id].shin })),
      load: load(runs, index),
      upcoming_sessions: cleanUpcoming(upcoming),
    });
    const stored = {
      ...summary,
      next_id: log && existing ? existing.next_id : nextId,
      feel_at: feelAt,
      mode: log ? 'log' : 'plan',
      splits: SPLITS,
      rewrites: existing ? (existing.rewrites || 0) + 1 : 0,
      created: new Date().toISOString(),
    };
    await redis.set(key, stored);
    return res.status(200).json(stored);
  } catch (err) {
    console.error('Summary:', err);
    return res.status(502).send('Summary failed');
  } finally {
    await redis.del('summary-lock:' + id);
  }
};
