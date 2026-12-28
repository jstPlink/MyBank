// Dal pagamento in sospeso a quello registrato. La banca li manda come due movimenti diversi (un altro identificativo, a volte un altro nome, un'altra
// data o un importo ritoccato), non sempre nella stessa lettura. Perché le scelte fatte a mano non si perdano:
//  · un sospeso che la banca smette di mandare si sposta in `db.heldPending` con le sue scelte: non si mostra e non conta, ma si ricorda;
//  · quando arriva il registrato corrispondente, le scelte passano a lui e il sospeso si scarta; `db.settledPending` ricorda chi è diventato chi, così
//    il sospeso non ricompare se la banca lo manda ancora (e una scelta fatta su una pagina non aggiornata arriva al movimento giusto);
//  · un sospeso mai registrato (per esempio un'autorizzazione annullata) si butta dopo HOLD_DAYS.
const DAY = 86400000;
export const HOLD_DAYS = 30;
const MATCH_DAYS = 14;      // stesso importo e stesso nome (o simile): quanto possono distare le date
const LOOSE_DAYS = 7;       // nome generico o importo ritoccato
const AMOUNT_TOLERANCE = 0.25; // cambio valuta, mancia

const MAPS = { tag: 'overrides', name: 'renames', link: 'recurringLinks', unsorted: 'unsorted' };
const held = (db) => (db.heldPending ??= {});
const settled = (db) => (db.settledPending ??= {});

const choicesOf = (db, id) => Object.fromEntries(Object.entries(MAPS).filter(([, m]) => db[m]?.[id]).map(([k, m]) => [k, db[m][id]]));
const giveChoices = (db, id, c) => { for (const [k, m] of Object.entries(MAPS)) if (c[k]) (db[m] ??= {})[id] = c[k]; };
const dropChoices = (db, id) => { for (const m of Object.values(MAPS)) if (db[m]) delete db[m][id]; };
const signature = (c) => JSON.stringify(Object.keys(MAPS).map((k) => c[k] ?? null));

// ------------------------------------------------------------------ somiglianza

const GENERIC = new Set('pagamento pagamenti carta carte pos movimento bancario operazione autorizzazione acquisto acquisti transazione addebito sospeso contabilizzare corso debito credito visa mastercard card payment pending purchase spa srl the del della con presso euro eur'.split(' '));
const words = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\b(s\.?p\.?a|s\.?r\.?l)\b\.?/g, ' ')
  .split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^\d+$/.test(w) && !GENERIC.has(w));
const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const sameName = (a, b) => same(a.description, b.description) || Boolean(a.party && same(a.party, b.party));
/** Tutte le parole di un nome si ritrovano nell'altro movimento (anche troncate): «ESSELUNGA MILANO» e «Esselunga». */
function similarName(a, b) {
  const within = (x, y) => {
    const name = words(x.party || x.description), text = words(`${y.party ?? ''} ${y.description} ${y.remittance ?? ''}`);
    return name.length > 0 && name.every((w) => text.some((v) => v === w || (Math.min(v.length, w.length) >= 4 && (v.startsWith(w) || w.startsWith(v)))));
  };
  return sameName(a, b) || within(a, b) || within(b, a);
}
const genericName = (t) => !words(`${t.party ?? ''} ${t.description}`).length;
const gap = (a, b) => Math.abs(Date.parse(`${a.date}T12:00:00Z`) - Date.parse(`${b.date}T12:00:00Z`)) / DAY;
const sameAmount = (a, b) => Math.round(a.amount * 100) === Math.round(b.amount * 100);
const closeAmount = (a, b) => a.amount * b.amount > 0 && Math.abs(a.amount - b.amount) <= Math.abs(a.amount) * AMOUNT_TOLERANCE;

// Dal criterio più sicuro al più debole: un abbinamento debole non toglie mai un sospeso a uno sicuro. `gone` = la banca non lo manda più.
// Un sospeso ancora in elenco è lo stesso pagamento solo se tutto coincide e non è successivo al registrato (sarebbe un altro acquisto uguale).
// Con `unique` il sospeso deve somigliare a un solo registrato nuovo.
const RULES = [
  { fits: (p, t) => p.gone && sameAmount(p.t, t) && sameName(p.t, t) && gap(p.t, t) <= MATCH_DAYS },
  { fits: (p, t) => p.gone && sameAmount(p.t, t) && similarName(p.t, t) && gap(p.t, t) <= MATCH_DAYS, unique: true },
  { fits: (p, t) => !p.gone && sameAmount(p.t, t) && sameName(p.t, t) && gap(p.t, t) <= MATCH_DAYS && (p.t.undated || p.t.date <= t.date) },
  { fits: (p, t) => p.gone && sameAmount(p.t, t) && genericName(p.t) !== genericName(t) && gap(p.t, t) <= LOOSE_DAYS, unique: true },
  { fits: (p, t) => p.gone && closeAmount(p.t, t) && similarName(p.t, t) && gap(p.t, t) <= LOOSE_DAYS, unique: true },
];

/** Tra più sospesi possibili: se le scelte sono uguali va bene il più vicino; se sono diverse decide solo la data dell'operazione, altrimenti nessuno. */
function choose(list, t, opDate) {
  const uniform = (l) => l.length > 0 && new Set(l.map((p) => signature(p.choices))).size === 1;
  const nearest = (l) => [...l].sort((a, b) => gap(a.t, t) - gap(b.t, t))[0];
  if (uniform(list)) return nearest(list);
  const sameDay = opDate ? list.filter((p) => !p.t.undated && p.t.date === opDate) : [];
  return uniform(sameDay) ? nearest(sameDay) : null;
}

// ------------------------------------------------------------------ letture della banca

/**
 * I registrati nuovi di un conto (`fresh`: [{ t, opDate }], già nei dati) prendono le scelte del loro sospeso, che si scarta; gli altri restano da smistare.
 * `listed` = gli identificativi dei sospesi che la banca manda adesso (null se non li ha dati).
 */
export function settleBooked(db, account, fresh, listed, now) {
  const pool = [
    ...Object.values(db.transactions).filter((t) => t.pending && t.account === account).map((t) => ({ t, gone: !listed?.has(t.id), choices: choicesOf(db, t.id) })),
    ...Object.values(held(db)).filter((h) => h.t.account === account).map((h) => ({ t: h.t, gone: true, choices: h.choices })),
  ];
  let left = [...fresh];
  const ambiguous = new Set();
  for (const rule of RULES) {
    const options = (t) => pool.filter((p) => rule.fits(p, t));
    const distance = ({ t }) => Math.min(Infinity, ...options(t).map((p) => gap(p.t, t)));
    const rivals = new Map(pool.map((p) => [p, left.filter(({ t }) => rule.fits(p, t)).length])); // contati prima di abbinare
    for (const item of [...left].sort((a, b) => distance(a) - distance(b))) {
      if (ambiguous.has(item)) continue;
      const list = options(item.t);
      if (!list.length) continue;
      const p = choose(list, item.t, item.opDate);
      if (!p || (rule.unique && rivals.get(p) > 1)) { ambiguous.add(item); continue; } // non si indovina: lo smisti tu
      pool.splice(pool.indexOf(p), 1);
      left = left.filter((x) => x !== item);
      giveChoices(db, item.t.id, p.choices);
      forget(db, p.t.id);
      settled(db)[p.t.id] = { to: item.t.id, at: now };
    }
  }
  for (const { t } of left) (db.unsorted ??= {})[t.id] = true;
}

const forget = (db, id) => { delete db.transactions[id]; dropChoices(db, id); delete held(db)[id]; };

/** I sospesi che la banca manda adesso per un conto prendono il posto di quelli di prima; gli spariti si mettono da parte. Restituisce quanti sono. */
export function refreshPending(db, account, list, now) {
  const listed = new Set(list.map((t) => t.id));
  const vanished = Object.values(db.transactions).filter((t) => t.pending && t.account === account && !listed.has(t.id));
  let count = 0;
  for (const t of list) {
    if (db.transactions[settled(db)[t.id]?.to]) { settled(db)[t.id].at = now; continue; } // già registrato: la banca lo manda ancora
    count++;
    const back = held(db)[t.id];
    if (back) { giveChoices(db, t.id, back.choices); delete held(db)[t.id]; }
    else if (!db.transactions[t.id]) {
      // un identificativo mai visto può essere un sospeso di prima che ha cambiato identificativo: stesso giorno, oppure senza data (e allora cambia ogni giorno)
      const old = vanished.filter((p) => sameAmount(p, t) && sameName(p, t) && (t.undated ? gap(p, t) <= MATCH_DAYS : p.date === t.date)).map((p) => ({ t: p, choices: choicesOf(db, p.id) }));
      const p = old.length ? choose(old, t, '') : null;
      if (p) {
        vanished.splice(vanished.indexOf(p.t), 1);
        giveChoices(db, t.id, p.choices);
        // senza data è di certo lo stesso; con la data potrebbe essere un secondo acquisto uguale, quindi il primo si tiene da parte
        if (t.undated) forget(db, p.t.id); else hold(db, p.t, now);
      } else (db.unsorted ??= {})[t.id] = true;
    }
    db.transactions[t.id] = t;
  }
  for (const t of vanished) hold(db, t, now);
  return count;
}

function hold(db, t, now) {
  const choices = choicesOf(db, t.id);
  forget(db, t.id);
  held(db)[t.id] = { t, choices, goneAt: now };
}

/** Butta i sospesi mai registrati e gli abbinamenti che la banca non nomina più da HOLD_DAYS. */
export function prunePending(db, now) {
  for (const [id, h] of Object.entries(held(db))) if (now - h.goneAt > HOLD_DAYS * DAY) delete held(db)[id];
  for (const [id, s] of Object.entries(settled(db))) if (now - s.at > HOLD_DAYS * DAY) delete settled(db)[id];
}

/** Scollegando una banca si dimenticano anche i suoi sospesi. */
export function dropPendingOf(db, bank) {
  for (const [id, h] of Object.entries(held(db))) if (h.t.bank === bank) delete held(db)[id];
}

// ------------------------------------------------------------------ scelte a mano

/** Il movimento a cui si riferisce un identificativo, anche se la pagina mostra ancora un sospeso ormai registrato o messo da parte. */
export const findTransaction = (db, id) => db.transactions[id] ?? db.transactions[settled(db)[id]?.to] ?? held(db)[id]?.t ?? null;

/** Applica una scelta a mano (`change(mappe, id)`, con overrides, renames, recurringLinks e unsorted) al movimento giusto; false se non esiste. */
export function changeChoices(db, id, change) {
  const t = findTransaction(db, id);
  if (!t) return false;
  if (db.transactions[t.id]) { change(db, t.id); return true; }
  const maps = Object.fromEntries(Object.values(MAPS).map((m) => [m, {}]));
  const h = held(db)[t.id];
  giveChoices(maps, t.id, h.choices);
  change(maps, t.id);
  h.choices = choicesOf(maps, t.id);
  return true;
}

/** Un ricorrente tolto non resta assegnato ai sospesi messi da parte. */
export function unlinkPending(db, key) {
  for (const h of Object.values(held(db))) if (h.choices.link === key) delete h.choices.link;
}
