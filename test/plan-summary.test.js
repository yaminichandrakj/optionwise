// The strategy builder's one-paragraph summary: the numbers in plain words, for every shape of risk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planSummary } from '../public/js/payoff.js';

test('a capped debit trade says what you pay, the most either way and the odds', () => {
  const { text, risky } = planSummary({ maxP: 6806, maxL: -6195, pop: 0.451 }, -6195);
  assert.match(text, /You pay ₹6,195 upfront\./);
  assert.match(text, /the most you can lose is ₹6,195, and the most you can make is ₹6,806/);
  assert.match(text, /about 45 times in 100/);
  assert.match(text, /not a forecast/);
  assert.equal(risky, false);
});

test('a credit trade says money comes in and margin stays blocked', () => {
  const { text } = planSummary({ maxP: 3000, maxL: -9000, pop: 0.7 }, 3000);
  assert.match(text, /You receive ₹3,000 upfront, and margin stays blocked/);
});

test('unlimited loss is flagged and never shown as a rupee figure', () => {
  const { text, risky } = planSummary({ maxP: 5000, maxL: -Infinity, pop: 0.8 }, 5000);
  assert.match(text, /no limit to what you can lose/);
  assert.doesNotMatch(text, /Infinity/);
  assert.equal(risky, true);
});

test('unlimited profit reads as no ceiling', () => {
  const { text } = planSummary({ maxP: Infinity, maxL: -8000, pop: 0.35 }, -8000);
  assert.match(text, /no ceiling on what you can make/);
  assert.doesNotMatch(text, /Infinity/);
});

test('a trade with no loss or no profit in the range says so instead of showing a minus or zero limit', () => {
  assert.match(planSummary({ maxP: 500, maxL: 100, pop: 1 }, 100).text, /it shows no loss/);
  assert.match(planSummary({ maxP: -50, maxL: -900, pop: 0 }, -900).text, /it shows no profit at any index level/);
});

test('legs on different expiries are described at the first expiry', () => {
  assert.match(planSummary({ maxP: 900, maxL: -700, pop: 0.5 }, -700, { mixedExpiry: true }).text, /At the first expiry,/);
});
