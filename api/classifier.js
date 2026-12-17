'use strict';
/*
 * RejectProof v2 — deterministic deduction engine.
 * The LLM only READS the documents (extract-only). This module CLASSIFIES
 * each line and does ALL the maths in code, so the same input always
 * produces the same output.
 *
 * Usage:
 *   const { prepareDict, analyzeDeductions } = require('./classifier');
 *   const dict = prepareDict(require('./nonpayable-dictionary.json'));
 *   const result = analyzeDeductions(extractFromLLM, dict);
 */

// ---------- 1. normalisation ----------
const NOISE = new Set(['ml','mg','gm','nos','pcs','pkt','unit','units','no','x','amt','rs','inr']);

function singularize(w){ return (w.length > 3 && w.endsWith('s')) ? w.slice(0, -1) : w; }

function normalize(text, abbrev){
  abbrev = abbrev || {};
  const s = String(text || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
  return s.split(/\s+/).filter(Boolean)
    .map(t => (t in abbrev) ? abbrev[t] : t)   // expand abbreviations ('' removes the token)
    .filter(t => t && !NOISE.has(t))
    .map(singularize)
    .join(' ');
}

// ---------- 2. fuzzy match (Levenshtein, tight threshold) ----------
function lev(a, b){
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  const d = Array.from({ length: m + 1 }, (_, i) => { const r = new Array(n + 1).fill(0); r[0] = i; return r; });
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return d[m][n];
}
function fuzzyEqual(a, b){
  if (Math.abs(a.length - b.length) > 2) return false;
  const dist = lev(a, b), maxLen = Math.max(a.length, b.length);
  return dist <= 1 || (maxLen >= 6 && dist <= 2);   // tight: catches mild typos only
}

// ---------- 3. prepare the dictionary once (normalise keywords + guard) ----------
function prepareDict(raw){
  const ab = raw.abbreviations || {};
  raw._ab = ab;
  raw._guard = (raw.guardAlwaysPayable || []).map(g => normalize(g, ab)).filter(Boolean);
  (raw.items || []).forEach(it => { it._kw = (it.keywords || []).map(k => normalize(k, ab)).filter(Boolean); });
  return raw;
}

// ---------- 4. classify ONE line ----------
function phraseIn(hay, needle){ return (' ' + hay + ' ').indexOf(' ' + needle + ' ') !== -1; }

function classifyLine(description, dict){
  const n = normalize(description, dict._ab);
  if (!n) return { status: 'payable', via: 'empty' };

  // (a) guard — core medical charges are always payable
  for (const g of dict._guard) if (phraseIn(n, g)) return { status: 'payable', via: 'guard' };

  // (b) keyword / synonym (whole-phrase containment)
  for (const it of dict.items)
    for (const kw of it._kw) if (phraseIn(n, kw)) return { status: it.status, id: it.id, via: 'keyword' };

  // (c) fuzzy (per-token, mild typos only)
  const nTok = n.split(' ').filter(Boolean);
  for (const it of dict.items)
    for (const kw of it._kw){
      const kwTok = kw.split(' ').filter(Boolean);
      if (kwTok.length && kwTok.every(kt => nTok.some(nt => fuzzyEqual(nt, kt))))
        return { status: it.status, id: it.id, via: 'fuzzy' };
    }

  // (d) default — unknown lines are payable
  return { status: 'payable', via: 'default' };
}

// ---------- 5. full engine: classify everything + compute payout ----------
function rupee(n){ return '₹' + Number(n || 0).toLocaleString('en-IN'); }

function analyzeDeductions(extract, dict){
  const flags = [], assumptions = [], classified = [];
  let nonPayable = 0, billTotal = 0;
  const FLAG_UNMATCHED_OVER = 1000;   // only warn about *large* unclassified lines

  for (const bill of extract.bills || []){
    let lineSum = 0;
    for (const li of bill.lineItems || []){
      const amt = Number(li.amount) || 0, tax = Number(li.taxOnLine) || 0;
      lineSum += amt + tax; billTotal += amt + tax;

      const r = classifyLine(li.description, dict);
      classified.push({ bill: bill.billName, description: li.description, amount: amt, status: r.status, via: r.via, id: r.id });

      if (r.status === 'np') {
        nonPayable += amt;                                   // confirmed deduction
      } else if (r.status === 'cond') {
        nonPayable += amt;                                   // deduct (conservative, don't over-promise)
        assumptions.push(`We've kept ${li.description} (${rupee(amt)}) out of your estimate for now. Your insurer may still pay it, so your final amount could be higher than shown.`);
      } else if (r.via === 'default' && amt >= FLAG_UNMATCHED_OVER) {
        assumptions.push(`We've included ${li.description} (${rupee(amt)}) in your estimate. Your insurer may deduct it, so your final amount could be lower than shown.`);
      }
    }
    // reconciliation: do the lines add up to the printed total?
    if (bill.printedTotal != null && Math.abs(lineSum - bill.printedTotal) > 5)
      flags.push(`Bill "${bill.billName}" doesn't reconcile: lines ${rupee(lineSum)} vs printed ${rupee(bill.printedTotal)} — verify.`);
  }

  // room-rent excess — IN CODE, not the LLM
  let roomExcess = 0;
  const rc = extract.roomCharge || {}, pol = extract.policy || {};
  if (rc.perDayAmount != null && pol.roomRentCapPerDay != null && rc.daysCharged)
    roomExcess = Math.max(0, Number(rc.perDayAmount) - Number(pol.roomRentCapPerDay)) * Number(rc.daysCharged);

  // final maths — all deterministic
  const admissible = billTotal - nonPayable - roomExcess;
  const copayPct   = pol.copayPercent != null ? Number(pol.copayPercent) : 0;
  const copayAmt   = Math.round(admissible * copayPct / 100);
  const deductible = Number(pol.deductible) || 0;
  const payable    = admissible - copayAmt - deductible;

  return { billTotal, nonPayable, roomExcess, admissible, copayPct, copayAmt, deductible, payable, flags, assumptions, classified };
}

module.exports = { normalize, fuzzyEqual, prepareDict, classifyLine, analyzeDeductions };
