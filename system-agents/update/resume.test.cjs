const assert = require('node:assert/strict');
const test = require('node:test');

const { RESUME_DELAYS_MS, nextResume, resumeDue } = require('./resume.cjs');

const now = new Date('2026-12-29T12:00:00.000Z');
const minutesAgo = (minutes) => new Date(now.getTime() - minutes * 60_000).toISOString();
const cutOff = { completedAt: minutesAgo(0), createdAt: minutesAgo(20), cutOff: true, id: 'job-1', status: 'failed' };
const attempt = (n, endedMinutesAgo) => ({ completedAt: minutesAgo(endedMinutesAgo), createdAt: minutesAgo(endedMinutesAgo + 1 - n / 10), id: `resume-${n}`, resumes: 'job-1', status: 'failed' });

test('an update a restart cut off is finished at once, and tried again later while it stays unfinished', () => {
  assert.equal(resumeDue([cutOff], { now, unfinished: true }), 'job-1');
  assert.equal(resumeDue([cutOff, attempt(1, 0.5)], { now, unfinished: true }), null);
  assert.equal(resumeDue([cutOff, attempt(1, 2)], { now, unfinished: true }), 'job-1');
  assert.equal(nextResume([cutOff, attempt(1, 0.5)], { unfinished: true }).at.toISOString(), new Date(now.getTime() + 30_000).toISOString());
});

test('nothing is resumed when the platform is finished, a job runs, the owner started a later job, or the tries are used up', () => {
  assert.equal(resumeDue([cutOff], { now, unfinished: false }), null);
  assert.equal(resumeDue([cutOff, { createdAt: minutesAgo(0), id: 'job-2', status: 'running' }], { now, unfinished: true }), null);
  assert.equal(resumeDue([cutOff, { completedAt: minutesAgo(5), createdAt: minutesAgo(6), id: 'job-2', status: 'failed' }], { now, unfinished: true }), null);
  assert.equal(resumeDue([{ ...cutOff, cutOff: undefined }], { now, unfinished: true }), null);
  const used = RESUME_DELAYS_MS.map((_, index) => attempt(index + 1, 200 - index));
  assert.equal(resumeDue([cutOff, ...used], { now, unfinished: true }), null);
});
