// A restart in the middle of an update can leave the server without the Suite
// Manager that would offer Finish update, so the update agent finishes it itself.
// Spaced out because the first try often runs before the network is back.
const RESUME_DELAYS_MS = Object.freeze([0, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]);

function isActive(job) {
  return Boolean(job && (job.status === 'queued' || job.status === 'running'));
}

function startedAt(job) {
  return Date.parse(job?.createdAt || job?.updatedAt || 0) || 0;
}

// The cut-off job to finish next and when, or null. A job the owner started
// after it ends the chain, and so does the last try.
function nextResume(jobs, { unfinished }) {
  const known = jobs.filter(Boolean);
  if (!unfinished || known.some(isActive)) return null;
  const latest = known.sort((left, right) => startedAt(right) - startedAt(left))[0];
  if (latest?.status !== 'failed') return null;
  const cutOffId = latest.resumes || (latest.cutOff ? latest.id : null);
  if (!cutOffId) return null;
  const attempts = known.filter((job) => job.resumes === cutOffId).length;
  if (attempts >= RESUME_DELAYS_MS.length) return null;
  const endedAt = Date.parse(latest.completedAt || latest.updatedAt || 0) || 0;
  return { at: new Date(endedAt + RESUME_DELAYS_MS[attempts]), resumes: cutOffId };
}

function resumeDue(jobs, { now, unfinished }) {
  const next = nextResume(jobs, { unfinished });
  return next && next.at <= now ? next.resumes : null;
}

module.exports = { RESUME_DELAYS_MS, nextResume, resumeDue };
