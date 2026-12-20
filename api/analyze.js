// RejectProof — analysis API (v2, ESM).
// The LLM only READS the documents (document + coverage checks, and a raw
// extract of bill line items + policy figures). ALL deduction classification
// and arithmetic happen in code (classifier.js) — so the money is deterministic.
//
// Env vars (Vercel → Settings → Environment Variables):
//   GEMINI_API_KEY        (required)
//   GEMINI_MODEL          (optional) main model
//   GEMINI_MODEL_BACKUP   (optional) fallback model
//
// This is the ESM version (import / export default). The dictionary is embedded
// inside classifier.js, so there is no JSON file to add.

import { runDeductions } from './classifier.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

  const KEY = process.env.GEMINI_API_KEY;
  if (!KEY) { res.status(500).json({ error: 'Server not configured', detail: 'GEMINI_API_KEY is missing. Add it in Vercel → Settings → Environment Variables.' }); return; }

  const MODELS = [...new Set([
    process.env.GEMINI_MODEL || 'gemini-3.5-flash',
    process.env.GEMINI_MODEL_BACKUP
  ].filter(Boolean))];

  let payload;
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch (e) { res.status(400).json({ error: 'Bad request body' }); return; }

  const files = Array.isArray(payload.files) ? payload.files : [];
  if (!files.length) { res.status(400).json({ error: 'No files provided' }); return; }

  // Patient's relationship to the policyholder, chosen by the user in the UI.
  // self | spouse | child | parent | parent_in_law   ('' = not selected yet)
  const RELATIONSHIP = String(payload.relationship || '').trim().toLowerCase();

  const manifest = files.map((f, i) => `  ${i + 1}. (${f.group || 'document'}) ${f.name || 'file ' + (i + 1)}`).join('\n');
  const parts = [{ text: buildPrompt(manifest) }];
  for (const f of files) {
    if (!f.data) continue;
    parts.push({ text: `\n--- FILE: ${f.name} (${f.group}) ---` });
    parts.push({ inlineData: { mimeType: f.mimeType || 'application/pdf', data: f.data } });
  }
  // The model thinks freely — no thinking cap. The heartbeat (below) keeps the
  // connection alive during a long reply, so there's no need to cut the model's
  // thinking short, and no env variable to configure.
  const genConfig = { temperature: 0, responseMimeType: 'application/json' };  // temp 0 = steadier extraction
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: genConfig
  };

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  let last = { status: 0, raw: '' };

  // Keep the connection alive while the (slow) model thinks. We commit a 200 and
  // stream a whitespace "heartbeat" every few seconds so no proxy or mobile network
  // drops the reply before the real answer lands. JSON ignores leading whitespace,
  // so the body still parses cleanly on the client. Because the status is already
  // 200, errors are reported in the JSON body as { error, detail } and the client
  // checks for that instead of the HTTP status.
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no'      // ask proxies not to buffer, so heartbeats get through
  });
  const heartbeat = setInterval(() => { try { res.write(' '); } catch (e) {} }, 5000);
  const send = (obj) => { clearInterval(heartbeat); try { res.write(JSON.stringify(obj)); } catch (e) {} res.end(); };

  for (const model of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let r, raw;
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${KEY}`;
        r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        raw = await r.text();
      } catch (e) { last = { status: 502, raw: String((e && e.message) || e) }; await sleep(700); continue; }

      if (r.ok) {
        try {
          const j = JSON.parse(raw);
          const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
          if (!text) { last = { status: 502, raw: 'finishReason: ' + (j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || 'empty') }; break; }

          let data;
          try { data = JSON.parse(text); }
          catch (e) { const a = text.indexOf('{'), b = text.lastIndexOf('}'); data = JSON.parse(text.slice(a, b + 1)); }

          // ---------- deterministic deductions, IN CODE ----------
          const extract = {
            policy: data.policy || {},
            roomCharge: data.roomCharge || {},
            bills: Array.isArray(data.bills) ? data.bills : []
          };

          // ---------- co-pay decided IN CODE from the user-stated relationship ----------
          // The LLM only READS the co-pay RATES from the policy; it never decides whether
          // a co-pay applies. The app knows the relationship (user picked it), so the
          // decision is deterministic — same inputs, same co-pay, every time.
          const isParent = RELATIONSHIP === 'parent' || RELATIONSHIP === 'parent_in_law' || RELATIONSHIP === 'parent-in-law';
          const parentPct = extract.policy.copayParentPercent;
          const allPct = extract.policy.copayAllPercent;
          let copayPct = 0;
          if (isParent && parentPct != null) copayPct = Number(parentPct);
          else if (allPct != null) copayPct = Number(allPct);
          extract.policy.copayPercent = copayPct;   // classifier.js does the arithmetic

          const result = runDeductions(extract);

          const nonPayableItems = result.classified
            .filter(c => c.status === 'np' || c.status === 'cond')
            .map(c => ({ item: c.description, amount: c.amount }));

          const payout = {
            billTotal: result.billTotal,
            nonPayableItems,
            nonPayable: result.nonPayable,
            otherDeductions: result.roomExcess,
            copayPercent: copayPct || null,
            deductible: extract.policy.deductible != null ? extract.policy.deductible : 0,
            relationship: RELATIONSHIP || null
          };

          // ---------- policy active-period check, IN CODE ----------
          // The LLM only read the dates; code decides if the treatment date is inside the policy period.
          const coverage = Array.isArray(data.coverage) ? data.coverage : [];
          const admDate = parseDMY(data.admission);
          const polStart = parseDMY(extract.policy.policyStartDate);
          const polEnd = parseDMY(extract.policy.policyEndDate);
          if (admDate && polEnd && admDate > polEnd) {
            coverage.unshift({ s:'bad', t:'Policy not active on treatment date', amt:null, dir:'bad',
              p:`The hospitalisation date (${data.admission}) is after the policy end date (${extract.policy.policyEndDate}). An expired policy is a common rejection reason — confirm the policy was active for this admission.`,
              basis:'Policy period vs admission date', conf:'High confidence' });
          } else if (admDate && polStart && admDate < polStart) {
            coverage.unshift({ s:'bad', t:'Policy not yet active on treatment date', amt:null, dir:'bad',
              p:`The hospitalisation date (${data.admission}) is before the policy start date (${extract.policy.policyStartDate}).`,
              basis:'Policy period vs admission date', conf:'High confidence' });
          }

          // ---------- diagnostic reports: the MODEL identifies, CODE verifies & always surfaces ----------
          // Recognising which lines are report-bearing tests is open-ended medical knowledge, so the
          // MODEL lists every investigation it sees charged and whether each report is attached. CODE
          // then reliably turns that into findings every run — and falls back to a keyword scan of the
          // bill lines only if the model returned nothing, so the check is never silently skipped.
          const documents = Array.isArray(data.documents) ? data.documents : [];
          const inv = Array.isArray(data.investigations) ? data.investigations : [];

          // (a) Model says these tests are billed but their report is NOT attached -> surface as missing.
          const missing = inv.filter(x => x && x.name && x.reportAttached === false).map(x => String(x.name).trim()).filter(Boolean);
          if (missing.length) {
            documents.push({ s:'warn', t:'Confirm these reports are attached', amt:null, dir:'bad',
              p:`We couldn't locate the report for ${missing.join(', ')} in the attached files — please confirm each is attached. It may be there but we couldn't match it, so check before submitting.`,
              basis:'Bill vs attached reports', conf:'Needs your check' });
          }

          // (b) Fallback only if the model listed no investigations at all: keyword-scan the bill lines
          //     for the common report-bearing tests, skipping consumables (e.g. "ECG electrodes").
          if (inv.length === 0) {
            const REPORT_TESTS = [
              { re: /\bx[\s-]?ray\b/i, label:'X-ray' }, { re: /\becho|echocardio/i, label:'2D Echo' },
              { re: /\bu\.?s\.?g\b|ultrasound|sonograph|doppler/i, label:'Ultrasound / USG' },
              { re: /\bct\b|cect/i, label:'CT scan' }, { re: /\bmri\b/i, label:'MRI' },
              { re: /biopsy|histopath|cytolog|\bf\.?n\.?a\.?c\b/i, label:'Biopsy / Histopathology' },
              { re: /mammograph|mammogram/i, label:'Mammography' }, { re: /\bpet[\s-]*ct\b|\bpet\s*scan\b/i, label:'PET scan' },
              { re: /angiograph|angiogram/i, label:'Angiography' }, { re: /\be\.?c\.?g\b|\bekg\b/i, label:'ECG' },
              { re: /\be\.?e\.?g\b/i, label:'EEG' }, { re: /\bt\.?m\.?t\b|treadmill|stress test/i, label:'TMT / Stress test' }
            ];
            const CONSUMABLE = /electrode|glove|\bkit\b|\bset\b|cannula|syringe|needle|\bpad\b|gown|\bmug\b|lancet|swab|tegaderm|wipe|\bline\b|strip|catheter|\btube\b|mask|film|\bgel\b|paper/i;
            const found = new Set();
            for (const bill of (extract.bills || [])) for (const li of (bill.lineItems || [])) {
              const desc = String(li.description || '');
              if (!(Number(li.amount) > 0) || CONSUMABLE.test(desc)) continue;
              for (const t of REPORT_TESTS) if (t.re.test(desc)) found.add(t.label);
            }
            if (found.size) {
              documents.push({ s:'warn', t:'Confirm diagnostic reports are attached', amt:null, dir:'bad',
                p:`The bill charges for ${Array.from(found).join(', ')} — make sure each test's report is attached.`,
                basis:'Bill line items', conf:'Needs your check' });
            }
          }

          const response = {
            insured: data.insured ?? null, age: data.age ?? null,
            insurer: data.insurer ?? null, plan: data.plan ?? null,
            sumInsured: data.sumInsured ?? null,
            admission: data.admission ?? null, discharge: data.discharge ?? null,
            hospital: data.hospital ?? null,
            coverage,
            documents,
            unrecognizedFiles: Array.isArray(data.unrecognizedFiles) ? data.unrecognizedFiles.filter(f => f && f.name) : [],
            amounts: buildAmounts(payout, extract),
            payout,
            assumptions: result.assumptions,
            flags: result.flags,
            _model: model
          };
          send(response);
          return;
        } catch (e) { last = { status: 502, raw: 'Could not parse analysis: ' + String(e && e.message) }; break; }
      }

      last = { status: r.status, raw };
      if (r.status === 503 || r.status === 429) { await sleep(800 * (attempt + 1)); continue; }
      break;
    }
  }

  const tried = MODELS.join(' , ');
  if (last.status === 429) send({ error: 'Free-tier limit reached', detail: 'Rate limit hit on: ' + tried + '. Wait a bit, or set GEMINI_MODEL / GEMINI_MODEL_BACKUP to a different model.' });
  else if (last.status === 503) send({ error: 'The AI is busy right now', detail: 'Model overloaded (' + tried + '). Wait a minute and try again.' });
  else send({ error: 'Analysis failed', detail: 'Models tried: ' + tried + '. ' + safe(last.raw) });
}

function safe(s){ return String(s || '').slice(0, 600); }
// Parse a date in the formats Indian policies actually print:
// 31-10-2026, 31/10/2026, 2026-10-31 (ISO), 01-Apr-2026, 1 April 2026, April 1 2026.
// Time suffixes are ignored. Returns a Date, or null if it can't read it confidently.
function parseDMY(s){
  s = String(s || '').trim();
  if (!s) return null;
  const MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
  const mk = (y, mo, d) => { if (mo < 0 || mo > 11 || d < 1 || d > 31) return null; const dt = new Date(y, mo, d); return isNaN(dt.getTime()) ? null : dt; };
  let m;
  // ISO first: YYYY-MM-DD (so 2026-04-01 isn't misread as a day-first date)
  if ((m = s.match(/\b(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})\b/))) return mk(+m[1], +m[2] - 1, +m[3]);
  // Numeric day-first: DD-MM-YYYY / DD/MM/YYYY
  if ((m = s.match(/\b(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})\b/))) { let y = +m[3]; if (y < 100) y += 2000; if (+m[2] >= 1 && +m[2] <= 12) return mk(y, +m[2] - 1, +m[1]); }
  // Month name day-first: 01-Apr-2026 / 1 April 2026
  if ((m = s.match(/\b(\d{1,2})[\s\-.]+([A-Za-z]{3,9})[\s\-.,]+(\d{4})\b/))) { const mo = MONTHS[m[2].slice(0,3).toLowerCase()]; if (mo != null) return mk(+m[3], mo, +m[1]); }
  // Month name first: April 1, 2026 / Apr 1 2026
  if ((m = s.match(/\b([A-Za-z]{3,9})[\s\-.]+(\d{1,2})[\s\-.,]+(\d{4})\b/))) { const mo = MONTHS[m[1].slice(0,3).toLowerCase()]; if (mo != null) return mk(+m[3], mo, +m[2]); }
  return null;
}
function rupee(n){ return '\u20B9' + Number(n || 0).toLocaleString('en-IN'); }

function buildAmounts(payout, extract){
  const a = [];
  const rc = (extract && extract.roomCharge) || {}, pol = (extract && extract.policy) || {};

  // Room rent — show the deduction if over cap, else confirm it was within the limit
  if (payout.otherDeductions > 0)
    a.push({ s:'warn', t:'Room rent above policy cap', amt: payout.otherDeductions, dir:'bad',
      p:`Your room charge is above the policy limit, so about ${rupee(payout.otherDeductions)} may be deducted.`,
      basis:'Policy room-rent cap', conf:'Estimate — verify with insurer' });
  else if (rc.perDayAmount != null && pol.roomRentCapPerDay != null)
    a.push({ s:'ok', t:'Room rent within limit', amt: null, dir:'ok',
      p:`Your room was ${rupee(rc.perDayAmount)}/day, within your ${rupee(pol.roomRentCapPerDay)}/day limit — fully covered.`,
      basis:'Policy room-rent cap', conf:'High confidence' });

  // Non-payable items
  if (payout.nonPayable > 0)
    a.push({ s:'warn', t:'Non-payable / consumable items', amt: payout.nonPayable, dir:'bad',
      p:`About ${rupee(payout.nonPayable)} of consumable / non-medical items are usually not reimbursed.`,
      basis:'IRDAI non-payable list', conf:'Estimate — verify with insurer' });

  // Co-pay — decided from the patient's relationship (user-selected)
  const relLabel = { self:'your own', spouse:'spouse', child:'child',
                     parent:'parent', parent_in_law:'parent-in-law', 'parent-in-law':'parent-in-law' }[payout.relationship] || null;
  if (payout.copayPercent){
    const admissible = payout.billTotal - payout.nonPayable - payout.otherDeductions;
    a.push({ s:'warn', t:`Co-pay ${payout.copayPercent}% applies`, amt: Math.round(admissible * payout.copayPercent / 100), dir:'bad',
      p:`Because this is a ${relLabel || 'parent'} claim, your policy applies a ${payout.copayPercent}% co-pay to the admissible amount.`,
      basis:'Policy co-pay clause', conf:'Estimate — verify with insurer' });
  } else if (!payout.relationship){
    a.push({ s:'warn', t:'Tell us who the patient is', amt: null, dir:'bad',
      p:`Select the patient's relationship (self, spouse, child or parent). Policies often add a co-pay for a parent's claim.`,
      basis:'Policy co-pay terms', conf:'Needs your input' });
  } else {
    a.push({ s:'ok', t:'No co-pay', amt: null, dir:'ok',
      p:`No co-pay applies to a ${relLabel || 'this'} claim under your policy.`,
      basis:'Policy co-pay terms', conf:'High confidence' });
  }
  return a;
}

function buildPrompt(manifest){
  return `You are RejectProof, pre-checking an Indian health-insurance REIMBURSEMENT claim BEFORE submission.

You are given the patient's POLICY and CLAIM DOCUMENTS as attached files (PDFs and/or photos). Read EVERY page of EVERY file carefully and at full detail.

Return ONLY a JSON object matching exactly this schema:
{"insured":string,"age":string,"insurer":string,"plan":string,"sumInsured":number|null,"admission":string,"discharge":string,"hospital":string,
"coverage":[F],"documents":[F],"investigations":[{"name":string,"reportAttached":boolean}],"unrecognizedFiles":[{"name":string,"reason":string}],
"policy":{"roomRentCapPerDay":number|null,"copayParentPercent":number|null,"copayAllPercent":number|null,"deductible":number|null,"policyStartDate":string|null,"policyEndDate":string|null},
"roomCharge":{"perDayAmount":number|null,"daysCharged":number|null},
"bills":[{"billName":string,"printedTotal":number|null,"lineItems":[{"description":string,"amount":number,"taxOnLine":number|null}]}]}
where F = {"s":"ok"|"warn"|"bad","t":short title,"amt":number|null,"dir":"ok"|"bad","p":one plain sentence a layperson understands,"basis":the exact policy clause/section or bill line it is based on,"conf":"High confidence"|"Estimate — verify with insurer"}

FILES PROVIDED (these are ALL the documents the patient attached — treat every one as ATTACHED):
${manifest}

YOUR JOB IS TO READ AND TRANSCRIBE — NOT TO JUDGE MONEY.
- Do NOT decide which items are payable or non-payable.
- Do NOT total, sum, deduct, apply co-pay, or compute any payout. The application does ALL of that in code.
- Only raise a coverage/document issue you can actually SEE evidence for. If something is not visible, do not invent it.

documents (completeness check):
- Go through the standard reimbursement set ONE BY ONE and return a finding for each: (1) signed claim form, (2) photo ID / KYC, (3) discharge summary, (4) final hospital bill(s) with break-up, (5) pharmacy bills / prescription, (6) investigation & lab reports, (7) hospital registration certificate.
- For each, mark s:"ok" if ANY attached file is that document (judge by content, else filename); mark s:"bad" (missing) only if NONE of the attached files is that document.
- Do NOT add per-test "report missing" entries in documents — the investigations list below handles charged tests, and the app surfaces any missing report from it. Avoid duplicating.

investigations (EVERY test that produces its own report — this list MUST be complete; the app relies on it):
- List EVERY diagnostic test, scan or investigation charged on ANY bill: imaging (X-ray, USG, CT, MRI, 2D echo, mammography, PET, angiography…), cardiac (ECG, TMT, Holter…), neuro (EEG, NCV, EMG), pulmonary (PFT), endoscopy/colonoscopy, and every biopsy / histopathology / cytology / culture. "name" = the test as printed. You MAY group routine blood/biochemistry panels into a single entry named "Blood/lab tests".
- EXCLUDE consumables/materials (e.g. "ECG electrodes", "X-ray film"), medicines, room/bed charges, surgeon/OT/anaesthesia/admission/registration fees, AND the main surgical or therapeutic procedure itself and its parts (e.g. the operation, PEG tube placement, or an endoscopy/gastroscopy performed to carry out that procedure) — those live in the discharge summary / operative notes, not a separate test report. List ONLY diagnostic tests whose own report (readings/findings/impression) would be a separate document.
- reportAttached = true if ANY page in ANY attached file shows that test's result — its readings, findings, impression, or a radiologist's / pathologist's report — even briefly or bundled with other results. Reports are often grouped in one PDF, so check EVERY page of EVERY file before deciding. Mark false ONLY if, after checking every page, there is genuinely no such page. When in doubt, prefer true (a page may be the report even if the heading differs).

unrecognizedFiles (anything that is NOT part of a health claim):
- A valid bundle contains only: an insurance policy, hospital/pharmacy bills, a discharge summary, investigation / lab / imaging reports, prescriptions, a claim form, and KYC / photo ID.
- If an attached file is CLEARLY none of these — e.g. a selfie or personal photo, a bank statement, a random unrelated document, a blank or unreadable page, or anything not about this hospitalisation — list it: "name" = the file name shown above, "reason" = one short plain reason.
- Only list a file you are confident does not belong. When unsure, treat it as valid and do NOT list it. If every file belongs, return [].

coverage:
- Inpatient hospitalisation needs >=24 hours admission (read admission & discharge date/time). A dependent parent on the policy is eligible. Is the treatment covered? Any waiting period — is it cleared or waived? Any exclusion? Cite the clause in "basis". Do not flag what you can't substantiate.

EXTRACTION (the important part — read exactly, judge nothing):
- policy.roomRentCapPerDay: the per-day room-rent limit from the policy's benefits table (e.g. "Room rent limit: INR 6,500 per day" -> 6500). Scan EVERY policy page — it is usually in a "what your policy covers" / benefits table. null only if truly absent.
- policy.copayParentPercent: the co-pay % the policy states for a PARENT / PARENT-IN-LAW (or senior-citizen) claim — e.g. a line like "Parental co-pay: you bear 20% of the admissible claim for parents" -> 20. Scan EVERY policy page (usually a benefits / co-pay table or a parental-cover section). Read the RATE only; do NOT decide whether this patient is a parent — the app already knows the relationship. null only if the policy truly states no parental co-pay.
- policy.copayAllPercent: a co-pay % that applies to EVERY insured member regardless of relationship (e.g. a flat 10% on all claims), or null. If the only co-pay is for parents/seniors, leave this null.
- policy.policyStartDate / policy.policyEndDate: the policy period — coverage start date and end/expiry date — exactly as printed (e.g. "01-04-2026", "31-03-2027"). null if not shown. Read the dates only; do NOT judge whether the policy is active — the app checks that.
- policy.deductible: any fixed rupee deductible under the policy (null/0 if none).
- roomCharge.perDayAmount: the per-day room/bed charge AS PRINTED on the bill (null if not visible).
- roomCharge.daysCharged: the number of room days AS PRINTED on the bill (null if not visible).
- bills: for EACH hospital/pharmacy bill, return billName, printedTotal (the final total AS PRINTED on that bill), and lineItems.
- lineItems: EVERY line on the bill, VERBATIM. "description" = the exact text as printed — do NOT rename, translate, group, merge, round or reorder; one entry per printed line. "amount" = the net amount for that single line as printed. If tax (GST) is a SEPARATE line, list it as its own lineItem (description "GST") — do not fold it into item amounts. "taxOnLine" = tax shown on that same line, else null or 0.
- If a value is not clearly visible, use null. NEVER guess a number. Preserve original spelling even if it looks like a typo.

Amounts are Indian rupees. Keep every "p" under 40 words. Return ONLY the JSON object.`;
}
