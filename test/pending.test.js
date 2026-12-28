// Dal pagamento in sospeso al registrato: le scelte a mano non si perdono e nessun pagamento conta due volte.
import test from 'node:test';
import assert from 'node:assert/strict';
import { syncConnection } from '../src/banks.js';
import { changeChoices } from '../src/pending.js';

const DAY = 86400000;
const T0 = Date.parse('2026-09-10T10:00:00Z');
const row = (id, date, name, amount, extra = {}) => ({ transaction_id: id, credit_debit_indicator: 'DBIT', transaction_amount: { amount: String(amount), currency: 'EUR' }, creditor: { name }, ...(date ? { booking_date: date } : {}), ...extra });

/** Una banca di cui si decide a ogni lettura che cosa risponde: `pend` null = i sospesi danno errore. */
function setup() {
  const bank = { book: [], pend: [] };
  const client = { transactions: async (uid, q) => {
    if (q.transaction_status !== 'PDNG') return { transactions: bank.book };
    if (!bank.pend) throw new Error('sospesi non disponibili');
    return { transactions: bank.pend };
  } };
  const conn = { id: 's', bank: 'revolut', accounts: [{ uid: 'u1' }], validUntil: '2027-06-01T00:00:00Z', calls: [], lastSync: null };
  const db = { settings: { cutoff: '2026-01-01' }, banking: { connections: [conn], pending: {}, names: {} }, transactions: {}, overrides: {}, unsorted: {}, renames: {}, recurringLinks: {} };
  const read = (days, book, pend) => { bank.book = book; bank.pend = pend; return syncConnection({ client, db, conn, now: T0 + days * DAY }); };
  const list = () => Object.values(db.transactions);
  const only = () => { assert.equal(list().length, 1); return list()[0]; };
  const sort = (t, tag, name, link) => { db.overrides[t.id] = tag; delete db.unsorted[t.id]; if (name) db.renames[t.id] = name; if (link) db.recurringLinks[t.id] = link; };
  return { db, read, list, only, sort };
}

test('sospeso sparito prima che arrivi il registrato: resta salvato, non conta, e poi passa tutte le scelte', async () => {
  const { db, read, list, only, sort } = setup();
  await read(0, [], [row('P1', '2026-09-10', 'Netflix', 8)]);
  sort(only(), 'ricorrente', 'Film', 'm-1');
  await read(1, [], []);                                   // la banca non lo manda più e il registrato non c'è ancora
  assert.equal(list().length, 0);
  await read(3, [row('B1', '2026-09-13', 'Netflix', 8)], []);
  const t = only();
  assert.equal(t.pending, undefined);
  assert.equal(db.overrides[t.id], 'ricorrente');
  assert.equal(db.renames[t.id], 'Film');
  assert.equal(db.recurringLinks[t.id], 'm-1');
  assert.equal(db.unsorted[t.id], undefined);
  assert.deepEqual(db.heldPending, {});
});

test('sospeso sparito per una lettura e poi tornato: ritrova le scelte', async () => {
  const { db, read, only, sort } = setup();
  const p = row('P1', '2026-09-10', 'Bar', 8);
  await read(0, [], [p]); sort(only(), 'svago', 'Caffè');
  await read(1, [], []);
  await read(2, [], [p]);
  assert.equal(db.overrides[only().id], 'svago');
  assert.equal(db.renames[only().id], 'Caffè');
  assert.equal(db.unsorted[only().id], undefined);
});

test('la banca manda insieme registrato e sospeso: si conta una volta sola, anche alle letture dopo', async () => {
  const { db, read, only, sort } = setup();
  const p = row('P1', '2026-09-10', 'Bar', 8), b = row('B1', '2026-09-11', 'Bar', 8);
  await read(0, [], [p]); sort(only(), 'svago');
  for (const d of [1, 2, 3]) {
    await read(d, [b], [p]);
    assert.equal(only().pending, undefined);
    assert.equal(db.overrides[only().id], 'svago');
  }
});

test('lettura dei sospesi non riuscita: il sospeso già registrato non resta come doppione', async () => {
  const { db, read, only, sort } = setup();
  await read(0, [], [row('P1', '2026-09-10', 'Bar', 8)]); sort(only(), 'svago');
  await read(1, [row('B1', '2026-09-11', 'Bar', 8)], null);
  assert.equal(only().pending, undefined);
  assert.equal(db.overrides[only().id], 'svago');
});

test('nome scritto in un altro modo, nome generico o importo ritoccato: il sospeso si riconosce', async () => {
  for (const [pend, book] of [
    [row('P1', '2026-09-10', 'ESSELUNGA S.P.A. MILANO', 30), row('B1', '2026-09-12', 'Esselunga', 30)],
    [row('P1', '2026-09-10', 'Pagamento carta', 30), row('B1', '2026-09-12', 'Trattoria da Gino', 30)],
    [row('P1', '2026-09-10', 'Diner New York', 30), row('B1', '2026-09-12', 'Diner New York', 33.5)],
  ]) {
    const { db, read, only, sort } = setup();
    await read(0, [], [pend]); sort(only(), 'svago');
    await read(2, [book], []);
    assert.equal(db.overrides[only().id], 'svago', pend.creditor.name);
    assert.equal(db.unsorted[only().id], undefined);
  }
});

test('un pagamento diverso non eredita: altro negozio o importo troppo lontano', async () => {
  for (const book of [row('B1', '2026-09-12', 'Farmacia Rossi', 30), row('B1', '2026-09-12', 'Esselunga', 80)]) {
    const { db, read, only, sort } = setup();
    await read(0, [], [row('P1', '2026-09-10', 'Esselunga', 30)]); sort(only(), 'spesa');
    await read(2, [book], []);
    assert.equal(db.overrides[only().id], undefined);
    assert.equal(db.unsorted[only().id], true);
  }
});

test('due pagamenti uguali: ogni sospeso vale per un solo registrato e quello ancora in sospeso tiene il suo tag', async () => {
  const { db, read, list, sort } = setup();
  const p1 = row('P1', '2026-09-10', 'Bar', 8), p2 = row('P2', '2026-09-12', 'Bar', 8);
  await read(0, [], [p1]); sort(list()[0], 'svago');
  await read(2, [], [p1, p2]); sort(list().find((t) => t.date === '2026-09-12'), 'altro');
  await read(3, [row('B1', '2026-09-12', 'Bar', 8)], [p2]);       // registrato il primo: il secondo è ancora in sospeso
  assert.equal(list().length, 2);
  assert.equal(db.overrides[list().find((t) => !t.pending).id], 'svago');
  assert.equal(db.overrides[list().find((t) => t.pending).id], 'altro');
  await read(4, [row('B1', '2026-09-12', 'Bar', 8), row('B2', '2026-09-14', 'Bar', 8)], []);
  assert.deepEqual(list().map((t) => db.overrides[t.id]).sort(), ['altro', 'svago']);
  assert.ok(list().every((t) => !t.pending));
});

test('abbinamento ambiguo tra sospesi con scelte diverse: non si indovina, a meno che lo dica la data dell\'operazione', async () => {
  const start = async () => {
    const s = setup();
    await s.read(0, [], [row('P1', '2026-09-09', 'Bar', 8), row('P2', '2026-09-10', 'Bar', 8)]);
    s.sort(s.list().find((t) => t.date === '2026-09-09'), 'svago');
    s.sort(s.list().find((t) => t.date === '2026-09-10'), 'altro');
    return s;
  };
  const a = await start();
  await a.read(2, [row('B1', '2026-09-12', 'Bar', 8)], []);
  assert.equal(a.db.overrides[a.only().id], undefined);
  assert.equal(a.db.unsorted[a.only().id], true);
  const b = await start();
  await b.read(2, [row('B1', '2026-09-12', 'Bar', 8, { transaction_date: '2026-09-09' })], []);
  assert.equal(b.db.overrides[b.only().id], 'svago');
});

test('un registrato già smistato a mano non si tocca', async () => {
  const { db, read, only, list, sort } = setup();
  const b = row('B1', '2026-09-10', 'Bar', 8);
  await read(0, [b], []); sort(only(), 'spesa');
  await read(1, [b], [row('P2', '2026-09-11', 'Bar', 8)]); sort(list().find((t) => t.pending), 'svago');
  await read(2, [b], []);
  assert.equal(db.overrides[only().id], 'spesa');
});

test('un sospeso mai registrato non conta nei totali e dopo 30 giorni si butta', async () => {
  const { db, read, list, only, sort } = setup();
  await read(0, [], [row('P1', '2026-09-10', 'Bar', 8)]); sort(only(), 'svago');
  await read(1, [], []);
  assert.equal(list().length, 0);
  assert.equal(Object.keys(db.heldPending).length, 1);
  await read(33, [], []);
  assert.deepEqual(db.heldPending, {});
});

test('sospeso senza data né identificativo: cambia identificativo ogni giorno ma resta lo stesso', async () => {
  const { db, read, only, sort } = setup();
  const p = row(undefined, '', 'Bar', 8);
  await read(0, [], [p]); sort(only(), 'svago');
  await read(1, [], [p]);
  assert.equal(db.overrides[only().id], 'svago');
  await read(2, [row('B1', '2026-09-11', 'Bar', 8)], []);
  assert.equal(db.overrides[only().id], 'svago');
  assert.deepEqual(db.heldPending, {});
});

test('scelta fatta da una pagina non aggiornata: arriva al sospeso messo da parte o al suo registrato', async () => {
  const { db, read, only } = setup();
  await read(0, [], [row('P1', '2026-09-10', 'Bar', 8)]);
  const id = only().id;
  await read(1, [], []);                                   // il sospeso è sparito, ma la pagina lo mostra ancora
  assert.equal(changeChoices(db, id, (m, x) => { m.overrides[x] = 'svago'; delete m.unsorted[x]; }), true);
  await read(2, [row('B1', '2026-09-12', 'Bar', 8)], []);
  assert.equal(db.overrides[only().id], 'svago');
  assert.equal(db.unsorted[only().id], undefined);
  assert.equal(changeChoices(db, id, (m, x) => { m.renames[x] = 'Caffè'; }), true);
  assert.equal(db.renames[only().id], 'Caffè');
  assert.equal(changeChoices(db, 'mai-visto', () => {}), false);
});
