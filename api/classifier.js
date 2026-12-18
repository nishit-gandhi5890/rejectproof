// RejectProof v2 — deterministic deduction engine (ESM, dictionary embedded).
// The LLM only READS the documents; this module CLASSIFIES each line and does
// ALL the maths in code, so the same input always produces the same output.
//
//   import { runDeductions } from './classifier.js';
//   const result = runDeductions(extract);   // extract = LLM's raw output

const DICTIONARY = {
  "meta": { "source": "IRDAI circular 146/07/2016", "engineVersion": "v2.0", "default": "payable" },

  "abbreviations": {
    "regn": "registration", "reg": "registration", "admn": "admission", "adm": "admission",
    "dr": "doctor", "tab": "tablet", "tabs": "tablet", "inj": "injection", "disp": "disposable", "cons": "consumable", "consum": "consumable",
    "chg": "charges", "chgs": "charges", "chrg": "charges", "surg": "surgical",
    "misc": "miscellaneous", "cath": "catheter", "dressng": "dressing", "exam": "examination",
    "qty": "", "nos": "", "pcs": "", "pkt": "", "ml": "", "mg": "", "gm": "", "unit": ""
  },

  "guardAlwaysPayable": [
    "room rent", "room charge", "bed charge", "icu", "ccu", "ot charge", "theatre charge", "ward charge",
    "surgeon fee", "surgeon charge", "surgery charge", "operation charge", "anaesthesia", "anesthesia", "anaesthetist", "consultant", "consultation", "doctor fee", "doctor visit", "visit charge",
    "implant", "stent", "mesh", "plate", "screw", "prosthesis",
    "investigation", "laboratory", "pathology", "scan", "mri", "ct scan",
    "ecg", "echo", "usg", "ultrasound", "biopsy", "blood test", "histopathology", "culture",
    "blood sugar", "rbs", "fbs", "ppbs", "hba1c", "glucometer", "glucometry", "doctor visit", "dr visit",
    "medicine", "pharmacy", "drug", "tablet", "capsule", "syrup", "ointment", "injection", "infusion",
    "oxygen charge", "physiotherapy", "dialysis", "chemotherapy", "nursing charge",
    "gst", "cgst", "sgst", "igst"
  ],

  "items": [
    { "id": "gloves", "status": "cond", "keywords": ["gloves","glove","hand gloves","examination gloves","exam gloves","surgical gloves","latex gloves","sterile gloves","paper gloves","disposable gloves"] },
    { "id": "mask", "status": "np", "keywords": ["mask","face mask","surgical mask","flexi mask","oxygen mask","n95","nebuliser mask"] },
    { "id": "gown_apron", "status": "np", "keywords": ["gown","surgeon gown","patient gown","apron","disposable apron"] },
    { "id": "cap", "status": "np", "keywords": ["surgical cap","surgeon cap","theatre cap"] },
    { "id": "cotton_gauze_bandage", "status": "np", "keywords": ["cotton","cotton bandage","gauze","gause","crepe bandage","adhesive bandage","band aid","hansaplast","micropore","surgical tape","cliniplast","curapore","tegaderm","vasofix","dressing pad","eye pad"] },
    { "id": "syringe_needle_cannula", "status": "np", "keywords": ["syringe","needle","iv cannula","cannula","branula","iv set","infusion set","scalp vein set","sterile injection"] },
    { "id": "blade_razor", "status": "np", "keywords": ["surgical blade","scalpel","razor","disposable razor","harmonic scalpel","shaver"] },
    { "id": "underpad_bedpan", "status": "np", "keywords": ["under pad","underpad","bed under pad","diaper","bed pan","sanitary pad","draw sheet","clean sheet"] },
    { "id": "antiseptic_spirit", "status": "cond", "keywords": ["antiseptic","disinfectant","spirit","betadine","hydrogen peroxide","alcohol swab","sterillium","savlon","scrub solution"] },
    { "id": "covers", "status": "np", "keywords": ["shoe cover","foot cover","camera cover","trolly cover","microscope cover","microshield"] },
    { "id": "toiletries", "status": "np", "keywords": ["toothpaste","toothbrush","soap","comb","powder","slippers","leggings","hand wash","tissue","tissue paper","buds","moisturiser","oil charges","room freshener","eau-de-cologne","cosy towel","hair removal cream"] },
    { "id": "baby_items", "status": "np", "keywords": ["baby food","infant food","baby set","baby bottles","baby utilities","baby charges","cradle charges"] },
    { "id": "food_comfort", "status": "np", "keywords": ["food charges","mineral water","extra diet","guest services","barber","beauty services","blanket","warmer"] },
    { "id": "attendant_laundry", "status": "np", "keywords": ["attendant charges","attendant food","attendant meal","attendant","bystander","laundry","washing charges"] },
    { "id": "registration_admin", "status": "np", "keywords": ["registration","admission charges","admission kit","file opening","documentation charges","administrative","preparation charges","discharge procedure"] },
    { "id": "records_certificates", "status": "np", "keywords": ["medical records","medical certificate","birth certificate","certificate charges","mlc","medico legal","daily chart","diabetic chart","photocopies","prescription on discharge"] },
    { "id": "misc_admin_charges", "status": "np", "keywords": ["courier","conveyance","telephone","email","internet","entrance pass","visitors pass","incidental","miscellaneous","surcharges","maintenance charges"] },
    { "id": "room_elements", "status": "np", "keywords": ["luxury tax","hvac","housekeeping","television","air conditioner","service charge","name tag","identification band"] },
    { "id": "gels_analgesic", "status": "cond", "keywords": ["digestion gel","gelusil","volini","analgesic gel","zytee","mouth paint","sugar free tablet","lozenges"] },
    { "id": "mouthwash", "status": "cond", "keywords": ["listerine","antiseptic mouthwash","mouthwash"] },
    { "id": "ecg_electrodes", "status": "cond", "keywords": ["ecg electrode","electrode"] },
    { "id": "nebuliser_inhaler", "status": "np", "keywords": ["nebuliser kit","nebulizer kit","nebulisation kit","spacer","steam inhaler"] },
    { "id": "oxygen_monitoring", "status": "np", "keywords": ["oxygen cylinder","spo2 probe","pulse oximeter","pulseoxymeter","bipap","cpap","capd","boyles apparatus"] },
    { "id": "mobility_support", "status": "np", "keywords": ["walking aid","commode","armsling","sling","cervical collar","splint","knee brace","knee immobilizer","shoulder immobilizer","lumbo sacral belt","abdominal binder","pelvic traction belt","visco belt","diabetic footwear","thermometer"] },
    { "id": "urine_sputum", "status": "np", "keywords": ["urine container","urine bag","urometer","urine jug","kidney tray","sputum cup","ounce glass","pan can"] },
    { "id": "nursing_dietician", "status": "cond", "keywords": ["private nurse","special nursing","dietician charges","nutrition planning","diet charges"] },
    { "id": "kits", "status": "np", "keywords": ["delivery kit","orthokit","recovery kit","orthobundle","gynaec bundle","hiv kit","eye kit"] },
    { "id": "fees_referral_outstation", "status": "np", "keywords": ["referral doctor","outstation surgeon","outstation consultant","home visit charges"] },
    { "id": "xray_film", "status": "np", "keywords": ["x-ray film","xray film"] },
    { "id": "ambulance", "status": "cond", "note": "many policies cover ambulance up to a sub-limit", "keywords": ["ambulance","ambulance collar","ambulance equipment"] },
    { "id": "vaccination", "status": "cond", "note": "some vaccines are payable", "keywords": ["vaccination charges","vaccine"] },
    { "id": "misc_brands", "status": "np", "keywords": ["sofnet","softovac","stockings","ahd","trolly cover"] },
    { "id": "consumables_bundle", "status": "cond", "note": "a bundled consumables line mixes payable and non-payable items — ask the hospital for an itemised break-up and confirm the split with your insurer", "keywords": ["consumable","disposable","surgical consumable","consumable charges","disposable item","sundry","sundries"] }
  ]
};

// ---------- normalisation ----------
const NOISE = new Set(['ml','mg','gm','nos','pcs','pkt','unit','units','no','x','amt','rs','inr']);
function singularize(w){ return (w.length > 3 && w.endsWith('s')) ? w.slice(0, -1) : w; }
function normalize(text, abbrev){
  abbrev = abbrev || {};
  const s = String(text || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
  return s.split(/\s+/).filter(Boolean)
    .map(t => (t in abbrev) ? abbrev[t] : t)
    .filter(t => t.length >= 2 && !NOISE.has(t))
    .map(singularize)
    .join(' ');
}

// ---------- fuzzy match (Levenshtein, tight) ----------
function lev(a, b){
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  const d = Array.from({ length: m + 1 }, (_, i) => { const r = new Array(n + 1).fill(0); r[0] = i; return r; });
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++)
    d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return d[m][n];
}
function fuzzyEqual(a, b){
  if (a.length < 4 || b.length < 4) return false;     // never fuzzy-match short tokens (iv ~ ip, dr ~ dx)
  if (Math.abs(a.length - b.length) > 2) return false;
  return lev(a, b) <= 1;   // only single-character typos (administration !~ administrative)
}

// ---------- prepare dictionary once ----------
function prepareDict(raw){
  const ab = raw.abbreviations || {};
  raw._ab = ab;
  raw._guard = (raw.guardAlwaysPayable || []).map(g => normalize(g, ab)).filter(Boolean);
  (raw.items || []).forEach(it => { it._kw = (it.keywords || []).map(k => normalize(k, ab)).filter(Boolean); });
  return raw;
}
const DICT = prepareDict(DICTIONARY);

// ---------- classify ONE line ----------
function phraseIn(hay, needle){ return (' ' + hay + ' ').indexOf(' ' + needle + ' ') !== -1; }
function classifyLine(description){
  const n = normalize(description, DICT._ab);
  if (!n) return { status: 'payable', via: 'empty' };
  for (const g of DICT._guard) if (phraseIn(n, g)) return { status: 'payable', via: 'guard' };
  for (const it of DICT.items) for (const kw of it._kw) if (phraseIn(n, kw)) return { status: it.status, id: it.id, via: 'keyword' };
  const nTok = n.split(' ').filter(Boolean);
  for (const it of DICT.items) for (const kw of it._kw){
    const kwTok = kw.split(' ').filter(Boolean);
    if (kwTok.length && kwTok.every(kt => nTok.some(nt => fuzzyEqual(nt, kt)))) return { status: it.status, id: it.id, via: 'fuzzy' };
  }
  return { status: 'payable', via: 'default' };
}

// ---------- full engine ----------
function rupee(n){ return '₹' + Number(n || 0).toLocaleString('en-IN'); }
function runDeductions(extract){
  const flags = [], assumptions = [], classified = [];
  let nonPayable = 0, billTotal = 0;
  const FLAG_UNMATCHED_OVER = 1000;
  for (const bill of extract.bills || []){
    let lineSum = 0;
    for (const li of bill.lineItems || []){
      const amt = Number(li.amount) || 0, tax = Number(li.taxOnLine) || 0;
      lineSum += amt + tax;
      const r = classifyLine(li.description);
      classified.push({ bill: bill.billName, description: li.description, amount: amt, status: r.status, via: r.via, id: r.id });
      if (r.status === 'np') { nonPayable += amt; }
      else if (r.status === 'cond') {
        nonPayable += amt;
        assumptions.push(`We've kept ${li.description} (${rupee(amt)}) out of your estimate for now. Your insurer may still pay it, so your final amount could be higher than shown.`);
      } else if (r.via === 'default' && amt >= FLAG_UNMATCHED_OVER) {
        assumptions.push(`We've included ${li.description} (${rupee(amt)}) in your estimate. Your insurer may deduct it, so your final amount could be lower than shown.`);
      }
    }
    // Use the bill's NET printed total (after any discount) when available; else the line sum.
    const netTotal = (bill.printedTotal != null) ? Number(bill.printedTotal) : lineSum;
    billTotal += netTotal;
    // Flag only when the lines fall SHORT of the printed total (a line may be missing).
    // A line sum ABOVE the printed total just means a discount was applied — not an error.
    if (bill.printedTotal != null && (bill.printedTotal - lineSum) > Math.max(5, bill.printedTotal * 0.01))
      flags.push(`Bill "${bill.billName}": lines add to ${rupee(lineSum)} but the total says ${rupee(bill.printedTotal)} — a line may be missing, verify.`);
  }
  let roomExcess = 0;
  const rc = extract.roomCharge || {}, pol = extract.policy || {};
  if (rc.perDayAmount != null && pol.roomRentCapPerDay != null && rc.daysCharged)
    roomExcess = Math.max(0, Number(rc.perDayAmount) - Number(pol.roomRentCapPerDay)) * Number(rc.daysCharged);
  const admissible = billTotal - nonPayable - roomExcess;
  const copayPct = pol.copayPercent != null ? Number(pol.copayPercent) : 0;
  const copayAmt = Math.round(admissible * copayPct / 100);
  const deductible = Number(pol.deductible) || 0;
  const payable = admissible - copayAmt - deductible;
  return { billTotal, nonPayable, roomExcess, admissible, copayPct, copayAmt, deductible, payable, flags, assumptions, classified };
}

export { runDeductions, classifyLine };
