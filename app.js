'use strict';
const API = 'https://marcopeli.app.n8n.cloud/webhook/gestionale-api';
const API_GOOGLE = 'https://marcopeli.app.n8n.cloud/webhook/gestionale-google-api';
const GOOGLE_ID = '66967288856-e1miqijanfu93hjsgobhlvcb8lsp6jie.apps.googleusercontent.com';
const GOOGLE_RITORNO = 'https://marcopeli.app.n8n.cloud/webhook/gestionale-google';
const FASI = ['appuntamento', 'rilievo', 'preventivo', 'confermato', 'ordinato', 'in arrivo', 'in magazzino', 'lavorazione', 'consegnato', 'saldo', 'chiuso'];
const NOMI_FASE = { confermato: 'confermato e acconto' };

// ---------- memoria sul dispositivo ----------
const memoria = {
  leggi(k) { try { return JSON.parse(localStorage.getItem('gest.' + k)); } catch (e) { return null; } },
  scrivi(k, v) { try { v == null ? localStorage.removeItem('gest.' + k) : localStorage.setItem('gest.' + k, JSON.stringify(v)); } catch (e) {} },
};
// coda delle assistenze fatte senza segnale (IndexedDB: tiene anche le foto)
const coda = {
  db: null,
  apri() {
    return this.db || (this.db = new Promise((ok, no) => {
      const r = indexedDB.open('gestionale', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('coda', { keyPath: 'k' });
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    }));
  },
  async op(modo, fn) {
    const db = await this.apri();
    return new Promise((ok, no) => { const t = db.transaction('coda', modo); const r = fn(t.objectStore('coda')); t.oncomplete = () => ok(r.result); t.onerror = () => no(t.error); });
  },
  metti(x) { return this.op('readwrite', s => s.put(x)); },
  togli(k) { return this.op('readwrite', s => s.delete(k)); },
  tutte() { return this.op('readonly', s => s.getAll()).catch(() => []); },
  svuota() { return this.op('readwrite', s => s.clear()).catch(() => {}); },
};

let token = memoria.leggi('token');
let S = memoria.leggi('stato');          // ultimo stato ricevuto (serve anche senza segnale)
let vista = 'home', tutto = false, cerca = '', filtro = '', inCoda = 0, offline = false;

const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = v => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const isoOggi = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
const piu = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const giorno = iso => iso ? new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(iso.slice(0, 10) + 'T12:00:00Z')) : '';
const ora = x => x.length > 10 ? new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Rome' }).format(new Date(x)) : '';
const dataDi = x => x.length > 10 ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date(x)) : x;
const puo = p => S.utente.permessi.includes(p);
const nuovoNid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);   // un doppio invio non crea doppioni

let tAvviso;
function avvisa(testo, errore, azione) {
  const a = $('#avviso');
  a.className = errore ? 'errore' : '';
  a.innerHTML = `<span>${esc(testo)}</span>`;
  if (azione) { const b = document.createElement('button'); b.textContent = azione[0]; b.onclick = () => { a.hidden = true; azione[1](); }; a.append(b); }
  a.hidden = false;
  clearTimeout(tAvviso); tAvviso = setTimeout(() => a.hidden = true, azione || errore ? 8000 : 3000);
}

async function chiama(azione, dati, extra) {
  const lento = dati && (dati.audio || (dati.file && dati.file.length));
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), lento ? 120000 : 60000);
  try {
    const r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ azione, token, dati, ...extra }), signal: stop.signal });
    if (!r.ok) throw new Error('server ' + r.status);
    const j = await r.json();
    if (j.errore === 'accesso') { esciLocale(); throw new Error('accesso'); }
    return j;
  } finally { clearTimeout(t); }
}
function ricevi(j) { S = j; memoria.scrivi('stato', S); offline = false; disegna(); }

// esegue un'azione sul server; restituisce true se è andata
let occupato = false;
async function fai(azione, dati, messaggio, annulla) {
  if (occupato) { avvisa('Un attimo, sto salvando…'); return false; }
  occupato = true; document.body.style.cursor = 'progress';
  let j;
  try {
    j = await chiama(azione, dati);
  } catch (e) {
    if (e.message !== 'accesso') avvisa(navigator.onLine ? 'Il server non ha risposto: aggiorna e controlla prima di riprovare.' : 'Sei senza segnale: riprova quando torna.', true);
    return false;
  } finally { occupato = false; document.body.style.cursor = ''; }
  if (!j.ok) {
    if (j.doppione && confirm(j.errore + '\nLo registro lo stesso?')) return fai(azione, { ...dati, forza: true }, messaggio, annulla);
    avvisa(j.errore || 'Non riuscito', true); return false;
  }
  ricevi(j);
  if (messaggio) avvisa(messaggio, false, annulla);
  return true;
}
async function aggiorna() {
  if (!token) return;
  try { const j = await chiama('dati'); if (j.ok) ricevi(j); }
  catch (e) { if (e.message !== 'accesso') { offline = true; disegna(); } }
}
// spedisce le assistenze salvate sul telefono; quella rifiutata resta in elenco e non blocca le altre
let spedendo = false, ancora = false, bloccate = 0, daInviare = '';
async function contaCoda() { const l = await coda.tutte(); inCoda = l.length; bloccate = l.filter(x => x.errore).length; return l; }
async function spedisciCoda(riprova) {
  if (!token) return;
  if (spedendo) { ancora = true; return; }   // ripasso quando ho finito
  spedendo = true; ancora = false;
  try {
    for (const x of await contaCoda()) {
      if (x.errore && !riprova) continue;
      let j;
      try { j = await chiama(x.azione, x.dati); } catch (e) { break; }
      if (!j.ok) { await coda.metti({ ...x, errore: j.errore || 'rifiutata' }); avvisa('Assistenza di ' + x.dati.assistenza.cliente + ' non salvata: ' + j.errore, true); continue; }
      await coda.togli(x.k); ricevi(j);
      avvisa('Assistenza di ' + x.dati.assistenza.cliente + ' salvata');
    }
  } finally {
    spedendo = false;
    await contaCoda();
    if (S && token) disegna();
    const n = daInviare && S && trova('assistenze', daInviare);
    const subito = n && !aperto();
    if (!ancora) daInviare = '';   // solo appena salvata: più tardi non deve comparire da sola
    if (subito) { daInviare = ''; nota = 'Salvata. Ora puoi mandarla al fornitore, oppure chiudi e lo fai dopo.'; assistenza(n); }
    if (ancora) spedisciCoda();
  }
}
async function mostraCoda() {
  const l = await contaCoda();
  apri('In attesa di invio', l.map(x => `<div class="riga"><div class="corpo"><b>${esc(x.dati.assistenza.cliente)}</b><small>${esc(x.dati.assistenza.descrizione)}${x.errore ? ' · ' + esc(x.errore) : ''}</small></div><div class="azioni"><button data-butta="${esc(x.k)}">Elimina</button></div></div>`).join('') + '<div class="fine"><button class="primo" id="riprovacoda">Riprova a spedire</button></div>', f => {
    f.querySelector('#riprovacoda').onclick = () => { chiudi(); spedisciCoda(true); };
    f.querySelectorAll('[data-butta]').forEach(b => b.onclick = async () => { if (!confirm('La elimino dal telefono? Non sarà salvata.')) return; await coda.togli(b.dataset.butta); await contaCoda(); chiudi(); disegna(); });
  });
}

// ---------- accesso ----------
function esciLocale() { token = null; S = null; R = vuota(); memoria.scrivi('token', null); memoria.scrivi('stato', null); memoria.scrivi('rubrica', null); chiudi(); disegna(); }

// ---------- Google: accesso e rubriche ----------
const vuota = () => ({ account: [], contatti: [], quando: 0 });
let R = memoria.leggi('rubrica') || vuota();      // contatti Google, tenuti sul dispositivo
let leggendo = false;
const esadecimale = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
// il segreto resta su questo dispositivo: a Google va solo la sua impronta, così il ritorno vale solo qui
async function vaiGoogle(scopo) {
  const segreto = esadecimale(crypto.getRandomValues(new Uint8Array(32)));
  const stato = esadecimale(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(segreto)));
  memoria.scrivi('google', { segreto, scopo, quando: Date.now() });
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: GOOGLE_ID, redirect_uri: GOOGLE_RITORNO, response_type: 'code', scope: 'openid email profile https://www.googleapis.com/auth/contacts', access_type: 'offline', prompt: 'consent select_account', state: stato });
}
async function google(azione, dati, extra) {
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), 90000);
  try {
    const r = await fetch(API_GOOGLE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ azione, token, dati, ...extra }), signal: stop.signal });
    if (!r.ok) throw new Error('server ' + r.status);
    const j = await r.json();
    if (j.errore === 'accesso' && token) { esciLocale(); throw new Error('accesso'); }
    return j;
  } finally { clearTimeout(t); }
}
const salvaRubrica = () => { memoria.scrivi('rubrica', R); if (S && token) disegna(); };
async function caricaRubrica(seVecchiaDi = 0) {
  if (!token || leggendo || Date.now() - R.quando < seVecchiaDi) return true;
  leggendo = true;
  try {
    const j = await google('rubrica');
    if (!j.ok) return false;
    // un account che non ha risposto tiene i contatti di prima
    const fermi = j.account.filter(a => a.errore).map(a => a.email);
    R = { account: j.account, contatti: [...R.contatti.filter(c => fermi.includes(c.a)), ...j.contatti], quando: Date.now() };
    salvaRubrica(); return true;
  } catch (e) { return false; }
  finally { leggendo = false; }
}
async function ritornoGoogle() {
  const h = location.hash;
  if (!h.startsWith('#g=')) return false;
  history.replaceState(history.state, '', location.pathname + location.search);
  const esito = h.slice(3), a = memoria.leggi('google');
  memoria.scrivi('google', null);
  if (esito === 'annullato') { avvisa('Accesso con Google annullato', true); return false; }
  if (esito === 'errore') { avvisa('Google non ha completato l’accesso: riprova.', true); return false; }
  if (!a || Date.now() - a.quando > 900000) { avvisa('Richiesta scaduta: premi di nuovo il pulsante Google.', true); return false; }
  if (!token) $('#app').innerHTML = '<div class="accesso">Entro con Google…</div>';
  try {
    const j = await google('ritira', null, { biglietto: esito, segreto: a.segreto, scopo: a.scopo, dispositivo: navigator.userAgent });
    if (!j.ok) { avvisa(j.errore === 'accesso' ? 'Entra di nuovo, poi aggiungi l’account.' : j.errore, true); disegna(); return false; }
    if (j.token) { token = j.token; memoria.scrivi('token', token); R = vuota(); } else { vista = 'contatti'; }
    disegna();
    avvisa(j.token ? 'Sei dentro come ' + j.account : 'Collegato ' + j.account);
    return true;
  } catch (e) { if (e.message !== 'accesso') avvisa('Il server non risponde: riprova fra poco.', true); disegna(); return false; }
}
function gestisciAccount() {
  apri('Account Google', (R.account.map((a, i) => `<div class="riga"><div class="corpo"><b>${esc(a.email)}</b><small>${esc([a.errore ? 'da ricollegare' : a.n + ' contatti', a.mio ? (a.condiviso ? 'lo vedono tutti gli utenti' : 'li vedi solo tu') : 'condiviso con te'].join(' · '))}</small></div><div class="azioni">${a.errore && a.mio ? '<button data-ricollega>Ricollega</button>' : ''}${a.mio ? `<button data-condividi="${i}">${a.condiviso ? 'Solo per me' : 'Condividi'}</button><button data-scollega="${i}">Scollega</button>` : ''}</div></div>`).join('') || '<p>Nessun account collegato.</p>')
    + '<div class="fine"><button type="button" id="rileggi">Rileggi i contatti</button><button class="primo" data-ricollega>+ Account</button></div>', f => {
    const fai_ = async (azione, dati, testo) => {
      try { const j = await google(azione, dati); if (!j.ok) return avvisa(j.errore, true); } catch (e) { return avvisa('Il server non risponde: riprova.', true); }
      avvisa(testo); await caricaRubrica(); if (aperto()) gestisciAccount();
    };
    f.querySelectorAll('[data-ricollega]').forEach(b => b.onclick = () => vaiGoogle('account'));
    f.querySelectorAll('[data-condividi]').forEach(b => b.onclick = () => { const a = R.account[b.dataset.condividi]; R.quando = 0; fai_('account_condividi', { account: a.email, condiviso: !a.condiviso }, a.condiviso ? 'Ora li vedi solo tu' : 'Condivisi con gli altri utenti'); });
    f.querySelectorAll('[data-scollega]').forEach(b => b.onclick = () => { const a = R.account[b.dataset.scollega]; if (!confirm(`Scollego ${a.email}? I contatti restano in Google, spariscono solo da qui.`)) return; R.contatti = R.contatti.filter(c => c.a !== a.email); R.quando = 0; fai_('account_rimuovi', { account: a.email }, 'Account scollegato'); });
    f.querySelector('#rileggi').onclick = async () => { avvisa('Leggo i contatti…'); avvisa(await caricaRubrica() ? 'Contatti aggiornati' : 'Non sono riuscito a leggerli', false); if (aperto()) gestisciAccount(); };
  });
}
// salva o elimina un contatto in Google e aggiorna la copia sul dispositivo
async function inGoogle(azione, account, contatto, testo) {
  let j;
  try { j = await google(azione, { account, contatto }); } catch (e) { if (e.message !== 'accesso') avvisa('Il server non ha risposto: aggiorna e controlla prima di riprovare.', true); return false; }
  if (!j.ok) { avvisa(j.errore, true); return false; }
  R.contatti = R.contatti.filter(c => !(c.a === account && c.id === (j.eliminato || j.contatto.id)));
  if (j.contatto) R.contatti.push(j.contatto);
  salvaRubrica(); avvisa(testo); return true;
}
function contattoGoogle(g) {
  const altri = [...(g.telefoni || []).slice(1), ...(g.mails || []).slice(1)];
  modulo(g.nome, `<p><small>In Google: ${esc(g.a)}</small></p><div class="due"><div>${campo('nome', 'Nome', g.nomeProprio)}</div><div>${campo('cognome', 'Cognome o ditta', g.cognome)}</div></div>`
    + campo('telefono', 'Telefono', g.telefono, 'type="tel"') + campo('mail', 'Mail', g.mail, 'inputmode="email" autocapitalize="off"')
    + (g.indirizzi ? bloccoIndirizzi('Indirizzi', g.indirizzi) : `<div class="due"><div>${campo('indirizzo', 'Indirizzo', g.via)}</div><div>${campo('citta', 'Città', g.citta)}</div></div>`) + area('note', 'Note', g.note)
    + (altri.length ? `<p><small>Restano anche: ${esc(altri.join(' · '))}</small></p>` : '')
    + (puo('modifica') ? '<div class="fine"><button type="button" class="piatto" id="elimina">Elimina da Google</button></div>' : ''),
    'Salva in Google', (d, f_) => inGoogle('contatto_salva', g.a, { id: g.id, ...d, ...(g.indirizzi ? { indirizzi: leggiIndirizzi(f_) } : {}) }, 'Salvato in Google'),
    form => {
      attivaIndirizzi(form);
      const b = form.querySelector('#elimina');
      if (b) b.onclick = async () => {
        if (!confirm(`Elimino «${g.nome}» dai contatti Google di ${g.a}? Sparisce anche dal telefono.`)) return;
        b.disabled = true;
        if (await inGoogle('contatto_elimina', g.a, { id: g.id }, 'Contatto eliminato')) chiudi(); else b.disabled = false;
      };
    });
}
function paginaAccesso(email) {
  $('#app').innerHTML = email ? `<div class="accesso"><h1>Controlla la mail</h1><p>Ho mandato un codice a <b>${esc(email)}</b> (se è un indirizzo abilitato).</p>
    <form id="f2"><label>Codice di 6 cifre</label><input id="codice" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>
    <div class="fine"><button class="primo">Entra</button></div></form><button class="piatto" id="indietro">Cambia mail</button></div>`
    : `<div class="accesso"><h1>Gestionale Giovannini</h1><p>Entra con il tuo account: niente password da ricordare.</p>
    <div class="fine"><button type="button" class="primo" id="congoogle">Accedi con Google</button></div><p class="oppure">oppure con un codice via mail</p>
    <form id="f1"><label>La tua mail</label><input id="email" type="email" autocomplete="email" required>
    <div class="fine"><button>Mandami il codice</button></div></form></div>`;
  if ($('#congoogle')) $('#congoogle').onclick = () => vaiGoogle('accesso');
  const invia = (f, fn) => f && (f.onsubmit = async ev => {
    ev.preventDefault(); const b = f.querySelector('button'); b.disabled = true;
    try { await fn(); } catch (e) { avvisa('Il server non risponde: riprova fra poco.', true); }
    b.disabled = false;
  });
  invia($('#f1'), async () => { const m = $('#email').value.trim(); const j = await chiama('login_codice', null, { email: m }); if (j.ok) paginaAccesso(m); });
  invia($('#f2'), async () => {
    const j = await chiama('login_verifica', null, { email, codice: $('#codice').value.trim(), dispositivo: navigator.userAgent });
    if (!j.ok) return avvisa(j.errore, true);
    token = j.token; memoria.scrivi('token', token);
    $('#app').innerHTML = '<div class="accesso">Carico i dati…</div>';
    await aggiorna(); spedisciCoda(); caricaRubrica();
  });
  if ($('#indietro')) $('#indietro').onclick = () => paginaAccesso();
}

// ---------- cose da fare ----------
const ordineAperto = o => o.stato !== 'arrivato' && o.stato !== 'annullato';
function daFare() {
  const oggi = isoOggi(), io = S.utente.nome, fino = tutto ? piu(oggi, 14) : oggi, out = [];
  const mio = chi => tutto || !chi || chi === io;
  const metti = (x, tipo, rec, testo, sotto, bottone) => { if ((x || oggi) <= fino && mio(rec.chi)) out.push({ quando: x || oggi, tipo, id: rec.id, testo, sotto, bottone }); };
  for (const a of S.assistenze) if (a.stato !== 'risolta') {
    const [t, b] = a.stato === 'da inviare' ? ['Invia richiesta assistenza', puo('invio') ? ['Controlla e invia', 'ass-invia'] : null]
      : a.stato === 'arrivato' ? ['Ricambio arrivato: da montare', ['Montato', 'ass-risolta']] : ['Controlla arrivo ricambio', ['Arrivato', 'ass-arrivato']];
    metti(a.entro, 'assistenza', a, `${a.cliente} · ${t}`, a.descrizione, b);
  }
  for (const p of S.pratiche) if (p.fase !== 'chiuso') metti(p.entro, 'pratica', p, `${p.cliente} · ${p.prossima || 'MANCA la prossima azione'}`, [p.titolo, NOMI_FASE[p.fase] || p.fase, tutto ? p.chi : ''].filter(Boolean).join(' · '), ['Fatto', 'pratica-fatto']);
  for (const o of S.ordini) if (ordineAperto(o)) metti(o.entro, 'ordine', o, `${o.cliente} · ${o.stato === 'da ordinare' ? 'Ordina da' : 'In arrivo da'} ${o.fornitore}`, o.descrizione, o.stato === 'da ordinare' ? ['Ordinato', 'ord-ordinato'] : ['Arrivato', 'ord-arrivato']);
  for (const q of S.preventivi) if (q.stato === 'da inviare' || q.stato === 'inviato') metti(q.entro, 'preventivo', q, `${q.cliente} · ${q.stato === 'inviato' ? 'Richiama per il preventivo' : 'Preventivo da inviare'}`, q.titolo, ['Apri', 'preventivo']);
  return out.sort((a, b) => a.quando.localeCompare(b.quando));
}
const eventiDi = (da, a) => S.agenda.filter(e => { const d = dataDi(e.inizio); return d >= da && d <= a; });
const eConsegna = e => /consegn|posa|montagg/i.test(e.titolo);
const NOMI = new Set('adele alessandro alessia alberto anna andrea angelo antonio arianna carla carlo claudia claudio daniela davide elena eliana enrico francesca franca franco gabriella giada gianna giorgio giovanna giovanni giulia giuseppe giustina ignazia irma laura luca luciano luigi luisa marco maria marianna mario marta martino matteo mattia maurizio michele nicolo orazio paola paolo piero pietro rachele roberta roberto sara sergio silvia simona simone stefano sylwia valentina'.split(' '));
const PARTICELLE = new Set(['de', 'di', 'del', 'della', 'la', 'lo', 'da']);
const parole = v => norm(v).replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
function chiaviCliente(nome) {
  const p = parole(nome), k = new Set([p.join('')]);
  if (p.length > 1 && !p.some(x => PARTICELLE.has(x))) p.filter(x => x.length >= 4 && !NOMI.has(x)).forEach(x => k.add(x));
  return k;
}
function citato(cliente, testo) {
  const k = chiaviCliente(cliente), t = parole(testo);
  for (let i = 0; i < t.length; i++) for (let n = 1; n <= 3; n++) if (k.has(t.slice(i, i + n).join(''))) return true;
  return false;
}
const merceAperta = () => S.magazzino.filter(r => norm(r.Stato) !== 'consegnato' && r.Cliente);
const merceDi = e => merceAperta().filter(r => citato(r.Cliente, e.titolo));

function rigaFare(x) {
  const oggi = isoOggi(), tardi = x.quando < oggi;
  return `<div class="riga ${tardi ? 'tardi' : ''}"><div class="corpo" data-a="apri-${x.tipo}" data-id="${esc(x.id)}">${tardi ? `<span class="tag rosso">${esc(giorno(x.quando))}</span>` : x.quando > oggi ? `<span class="tag">${esc(giorno(x.quando))}</span>` : ''}<b>${esc(x.testo)}</b><small>${esc(x.sotto)}</small></div>
  ${puo('modifica') ? `<div class="azioni">${x.bottone ? `<button class="primo" data-a="${x.bottone[1]}" data-id="${esc(x.id)}">${x.bottone[0]}</button>` : ''}<button class="piatto" data-a="rimanda" data-tipo="${x.tipo}" data-id="${esc(x.id)}">Rimanda</button></div>` : ''}</div>`;
}
function rigaEvento(e, sopra) {
  const oggi = isoOggi(), d = dataDi(e.inizio), merce = d <= oggi && eConsegna(e) ? merceDi(e) : [];
  return `<div class="riga"><div class="corpo" data-a="apri-evento" data-id="${esc(e.id)}"><span class="tag ${eConsegna(e) ? 'ambra' : ''}">${d !== (typeof sopra === 'string' ? sopra : oggi) ? esc(giorno(d)) + ' ' : ''}${esc(ora(e.inizio) || 'tutto il giorno')}</span><i class="punto" style="${tinta(e.chi)}"></i><b>${esc(e.titolo)}</b><small>${esc([e.chi.join(', '), e.luogo].filter(Boolean).join(' · '))}</small></div>
  <div class="azioni">${merce.length && puo('modifica') ? `<button class="primo" data-a="consegna-evento" data-id="${esc(e.id)}">Consegnato</button>` : ''}${e.luogo ? `<button data-a="mappa" data-id="${esc(e.luogo)}">Mappa</button>` : ''}</div></div>`;
}
const blocco = (titolo, righe, vuoto, extra = '') => `<section class="scheda"><h2>${titolo}</h2>${righe.join('') || `<div class="vuoto">${vuoto}</div>`}${extra}</section>`;

// ---------- calendario ----------
const CALENDARI = { negozio: 'Negozio', familywall: 'FamilyWall', personale: 'Mio' };
let calModo = memoria.leggi('calModo') || 'mese', calData = isoOggi(), calNascosti = memoria.leggi('calNascosti') || [];
const lunediDi = iso => piu(iso, -((new Date(iso + 'T12:00:00Z').getUTCDay() + 6) % 7));
const meseAccanto = (iso, n) => { const d = new Date(iso.slice(0, 7) + '-01T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };
const dico = (iso, opz) => new Intl.DateTimeFormat('it-IT', { ...opz, timeZone: 'UTC' }).format(new Date(iso + 'T12:00:00Z'));
// ultimo giorno occupato: per le giornate intere Google indica il giorno dopo
function fineDi(e) {
  const a = dataDi(e.inizio);
  if (!e.fine) return a;
  const b = e.inizio.length <= 10 ? piu(e.fine, -1) : dataDi(new Date(Date.parse(e.fine) - 1).toISOString());
  return b > a ? b : a;
}
const calVisibili = () => S.agenda.filter(e => !calNascosti.includes(e.cal));
const delGiorno = (ev, d) => ev.filter(e => dataDi(e.inizio) <= d && fineDi(e) >= d)
  .sort((a, b) => (a.inizio.length > 10) - (b.inizio.length > 10) || Date.parse(a.inizio) - Date.parse(b.inizio));
// ---------- colori per persona e per gruppo, uguali per tutti ----------
const API_COLORI = 'https://marcopeli.app.n8n.cloud/webhook/gestionale-colori';
const TAVOLOZZA = ['#0f6e56', '#185fa5', '#993556', '#854f0b', '#534ab7', '#993c1d', '#3b6d11', '#0b7a8c', '#b3261e', '#2c2c2c'];
let colori = memoria.leggi('colori') || {}, nuoviGruppi = [], scritture = 0;
const chiaveDi = nomi => [...new Set(nomi.map(norm).filter(Boolean))].sort().join('+');
// le persone del gestionale e quelle scritte a mano negli appuntamenti
function tuttePersone() {
  const m = new Map();
  for (const n of [...S.persone, ...S.agenda.flatMap(e => e.chi)]) if (n && !m.has(norm(n))) m.set(norm(n), n);
  return [...m.values()];
}
const colorePersona = n => colori[norm(n)] || TAVOLOZZA[Math.max(0, tuttePersone().findIndex(x => norm(x) === norm(n))) % TAVOLOZZA.length];
function tinta(nomi) {
  const k = chiaveDi(nomi), velo = c => c + '26';
  if (!k) return '--c:#878787;--cbg:#8787871f';
  const parti = k.split('+');
  if (colori[k] || parti.length === 1) { const c = colori[k] || colorePersona(parti[0]); return `--c:${c};--cbg:${velo(c)}`; }
  // gruppo senza colore: strisce con i colori delle persone
  const cc = parti.map(colorePersona), fasce = (l, passo) => l.map((c, i) => `${c} ${i * passo}px ${(i + 1) * passo}px`).join(',');
  return `--c:${cc[0]};--cbg:repeating-linear-gradient(135deg,${fasce(cc.map(velo), 10)});border-image:linear-gradient(${cc.map((c, i) => `${c} ${i * 100 / cc.length}% ${(i + 1) * 100 / cc.length}%`).join(',')}) 1`;
}
async function chiamaColori(extra) {
  const r = await fetch(API_COLORI, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...extra }) });
  if (!r.ok) throw new Error('server ' + r.status);
  const j = await r.json();
  if (!j.ok) throw new Error(j.errore);
  return j.colori;
}
async function leggiColori() {
  if (!token) return;
  const prima = scritture;
  try {
    const c = await chiamaColori();
    if (prima !== scritture || JSON.stringify(c) === JSON.stringify(colori)) return;
    colori = c; memoria.scrivi('colori', colori); if (S && !aperto()) disegna();
  } catch (e) {}   // restano i colori già salvati
}
let codaColori = Promise.resolve();
function scegliColore(k, c) {
  const prima = colori[k];
  colori = { ...colori, [k]: c }; scritture++; memoria.scrivi('colori', colori); disegna();
  // uno alla volta, nell’ordine dei tocchi
  codaColori = codaColori.then(() => chiamaColori({ azione: 'salva', chiave: k, colore: c })).then(j => {
    if (j[k] !== c) throw new Error('non salvato');
  }).catch(() => {
    if (colori[k] !== c) return;
    colori = { ...colori, [k]: prima }; memoria.scrivi('colori', colori); disegna(); avvisa('Colore non salvato: riprova.', true);
  });
}
function rigaColore(nomi) {
  const k = chiaveDi(nomi), scelto = colori[k] || (nomi.length === 1 ? colorePersona(nomi[0]) : '');
  return `<div class="colore"><button class="voce" style="${tinta(nomi)}" tabindex="-1"><b>${esc(nomi.join(' + '))}</b></button><div class="tinte">${TAVOLOZZA.map((c, i) => `<button style="background:${c}" data-a="colore" data-tipo="${esc(k)}" data-id="${c}" aria-label="Colore ${i + 1} per ${esc(nomi.join(' e '))}" aria-pressed="${c === scelto}" ${puo('modifica') ? '' : 'disabled'}></button>`).join('')}</div></div>`;
}
function gruppiColore() {
  const nome = new Map(tuttePersone().map(n => [norm(n), n]));
  const chiavi = [...S.agenda.map(e => chiaveDi(e.chi)), ...Object.keys(colori).filter(k => colori[k]), ...nuoviGruppi].filter(k => k.includes('+'));
  return [...new Set(chiavi)].sort().map(k => k.split('+').map(n => nome.get(n) || n));
}
function nuovoGruppo() {
  modulo('Aggiungi combinazione', `<p>Tocca le persone che vanno insieme.</p>${tuttePersone().map(n => `<label class="scegli"><input type="checkbox" name="g" value="${esc(n)}"> ${esc(n)}</label>`).join('')}`,
    'Aggiungi', () => {
      const k = chiaveDi([...document.querySelectorAll('#foglio input[name=g]:checked')].map(x => x.value));
      if (!k.includes('+')) { avvisa('Scegli almeno due persone.', true); return false; }
      nuoviGruppi.push(k); setTimeout(disegna); return true;
    });
}

const chip = e => `<button style="${tinta(e.chi)}" class="voce\" data-a="apri-evento" data-id="${esc(e.id)}">${e.inizio.length > 10 ? `<b>${esc(ora(e.inizio))}</b> ` : ''}${esc(e.titolo)}</button>`;

function calMese(ev) {
  const oggi = isoOggi(), dopo = meseAccanto(calData, 1), giorni = [];
  for (let g = lunediDi(calData.slice(0, 7) + '-01'); g < dopo || giorni.length % 7; g = piu(g, 1)) giorni.push(g);
  const cella = d => {
    const l = delGiorno(ev, d);
    return `<button class="cella ${d.slice(0, 7) !== calData.slice(0, 7) ? 'fuori' : ''} ${d === oggi ? 'oggi' : ''} ${d === calData ? 'su' : ''}" data-a="cal-giorno" data-id="${d}" aria-label="${esc(giorno(d))}, ${l.length} appuntamenti"><span>${Number(d.slice(8))}</span>${l.slice(0, 3).map(e => `<i class="voce" style="${tinta(e.chi)}">${esc(e.titolo)}</i>`).join('')}${l.length > 3 ? `<em>+${l.length - 3}</em>` : ''}</button>`;
  };
  return `<div class="mese">${['lun', 'mar', 'mer', 'gio', 'ven', 'sab', 'dom'].map(x => `<div class="nome">${x}</div>`).join('')}${giorni.map(cella).join('')}</div>`
    + blocco(esc(giorno(calData)), delGiorno(ev, calData).map(e => rigaEvento(e, calData)), 'Nessun appuntamento.');
}
function calSettimana(ev) {
  const oggi = isoOggi(), da = lunediDi(calData);
  return `<div class="settimana">${[0, 1, 2, 3, 4, 5, 6].map(i => {
    const d = piu(da, i);
    return `<div class="gsett ${d === oggi ? 'oggi' : ''}"><button class="gtesta" data-a="cal-apri" data-id="${d}">${esc(dico(d, { weekday: 'short' }))}<b>${Number(d.slice(8))}</b></button><div>${delGiorno(ev, d).map(chip).join('')}</div></div>`;
  }).join('')}</div>`;
}
function calOre(ev) {
  const H = 52, minuti = h => Number(h.slice(0, 2)) * 60 + Number(h.slice(3, 5)), l = delGiorno(ev, calData);
  const interi = l.filter(e => e.inizio.length <= 10 || dataDi(e.inizio) !== calData || fineDi(e) !== calData);
  const orari = l.filter(e => !interi.includes(e)).map(e => {
    const a = minuti(ora(e.inizio)), f = e.fine ? minuti(ora(e.fine)) : a + 60;
    return { e, a, b: f <= a && e.fine && Date.parse(e.fine) > Date.parse(e.inizio) ? 1440 : Math.max(f, a + 30) };
  });
  // gli appuntamenti che si accavallano stanno affiancati
  let gruppo = [], colonne = [], limite = -1;
  const chiudiGruppo = () => { gruppo.forEach(x => x.n = colonne.length); gruppo = []; colonne = []; };
  for (const x of orari) {
    if (x.a >= limite) chiudiGruppo();
    let i = colonne.findIndex(f => f <= x.a);
    if (i < 0) i = colonne.length;
    colonne[i] = x.b; x.col = i; gruppo.push(x); limite = Math.max(limite, x.b);
  }
  chiudiGruppo();
  const da = Math.min(7, ...orari.map(x => Math.floor(x.a / 60))), a = Math.max(20, ...orari.map(x => Math.ceil(x.b / 60)));
  const nuovo = puo('modifica') && calData >= isoOggi();
  const righe = [];
  for (let h = da; h < a; h++) { const t = String(h).padStart(2, '0') + ':00'; righe.push(`<div class="ora" style="height:${H}px" ${nuovo ? `data-a="cal-ora" data-id="${t}"` : ''}><span>${t}</span></div>`); }
  return (interi.length ? `<div class="interi">${interi.map(chip).join('')}</div>` : '')
    + `<div class="giornata">${righe.join('')}<div class="eventi">${orari.map(x => `<button class="voce" data-a="apri-evento" data-id="${esc(x.e.id)}" style="${tinta(x.e.chi)};top:${(x.a - da * 60) / 60 * H}px;height:${(x.b - x.a) / 60 * H - 2}px;left:${x.col / x.n * 100}%;width:${100 / x.n - 1}%"><span><b>${esc(ora(x.e.inizio))}</b> ${esc(x.e.titolo)}</span></button>`).join('')}</div></div>`;
}
function calElenco(ev) {
  const oggi = isoOggi(), perGiorno = {};
  for (const e of ev) { const d = dataDi(e.inizio); if (d >= oggi && d <= piu(oggi, 45)) (perGiorno[d] ||= []).push(e); }
  return Object.keys(perGiorno).sort().map(d => blocco(esc(giorno(d)), perGiorno[d].map(e => rigaEvento(e, d)), '')).join('') || blocco('Prossimi giorni', [], 'Nessun appuntamento.');
}
function calTitolo() {
  if (calModo === 'mese') return dico(calData, { month: 'long', year: 'numeric' });
  if (calModo === 'giorno') return dico(calData, { weekday: 'long', day: 'numeric', month: 'long' });
  const a = lunediDi(calData), b = piu(a, 6);
  return `${dico(a, { day: 'numeric', ...(a.slice(5, 7) === b.slice(5, 7) ? {} : { month: 'short' }) })} – ${dico(b, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}
function sposta(n) {
  if (calModo === 'mese') { calData = meseAccanto(calData, n); if (calData.slice(0, 7) === isoOggi().slice(0, 7)) calData = isoOggi(); }
  else if (calModo !== 'elenco') calData = piu(calData, n * (calModo === 'settimana' ? 7 : 1));
  disegna();
}
// sul telefono si cambia mese, settimana o giorno anche scorrendo col dito
let tocco = null;
document.addEventListener('touchstart', ev => { tocco = ev.target.closest('#calendario') && ev.touches.length === 1 ? [ev.touches[0].clientX, ev.touches[0].clientY] : null; }, { passive: true });
document.addEventListener('touchend', ev => {
  if (!tocco) return;
  const x = ev.changedTouches[0].clientX - tocco[0], y = ev.changedTouches[0].clientY - tocco[1];
  tocco = null;
  if (Math.abs(x) > 70 && Math.abs(x) > Math.abs(y) * 2) sposta(x < 0 ? 1 : -1);
}, { passive: true });

// ---------- viste ----------
const VISTE = {
  home() {
    const oggi = isoOggi(), fare = daFare(), ev = eventiDi(oggi, tutto ? piu(oggi, 14) : oggi).filter(e => tutto || !e.chi.length || e.chi.includes(S.utente.nome) || eConsegna(e));
    const nCons = eventiDi(oggi, piu(oggi, 7)).filter(eConsegna).length;
    const nAss = S.assistenze.filter(a => a.stato !== 'risolta').length;
    const nArr = S.ordini.filter(o => o.stato === 'ordinato').length;
    const nPrev = S.preventivi.filter(q => q.stato === 'da inviare' || q.stato === 'inviato').length;
    const conta = (n, t, a) => `<button data-a="vai" data-id="${a}"><b>${n}</b><span>${t}</span></button>`;
    const ufficio = [
      ...S.assistenze.filter(a => a.stato === 'da inviare').map(a => ({ tipo: 'assistenza', id: a.id, testo: `${a.cliente} · mail al fornitore da inviare`, sotto: a.descrizione })),
      ...S.ordini.filter(o => o.stato === 'da ordinare').map(o => ({ tipo: 'ordine', id: o.id, testo: `${o.cliente} · ordine a ${o.fornitore}`, sotto: o.descrizione })),
      ...S.preventivi.filter(q => q.stato === 'inviato').map(q => ({ tipo: 'preventivo', id: q.id, testo: `${q.cliente} · preventivo senza risposta`, sotto: q.titolo })),
      ...S.pratiche.filter(p => p.fase === 'saldo').map(p => ({ tipo: 'pratica', id: p.id, testo: `${p.cliente} · saldo aperto`, sotto: p.titolo })),
    ].map(x => `<div class="riga"><div class="corpo" data-a="apri-${x.tipo}" data-id="${esc(x.id)}"><b>${esc(x.testo)}</b><small>${esc(x.sotto)}</small></div></div>`);
    const fasi = FASI.slice(0, -1).map(f => ({ f, n: S.pratiche.filter(p => p.fase === f).length })).filter(x => x.n);
    return `<div class="testa"><h1>Ciao ${esc(S.utente.nome)} · ${esc(giorno(oggi))}</h1>${puo('modifica') ? '<button class="solo-grande legno" data-a="nuovo">+ Nuovo</button>' : ''}</div>
    ${puo('modifica') ? `<form class="parla" id="parla"><input id="frase" autocomplete="off" enterkeyhint="send" placeholder="Scrivi o detta cosa fare…" value="${esc(bozza)}"><button type="button" id="mic" aria-label="Detta a voce">🎤</button><button class="primo" aria-label="Invia">➤</button></form>
    <div class="rapide solo-piccolo"><button data-a="nuova-assistenza">📷 Assistenza</button><button data-a="nuovo-appuntamento">📅 Appuntamento</button><button data-a="arrivo">📦 Arrivo merce</button><button data-a="intermittente">👷 Intermittente</button></div>` : ''}
    <div class="conta">${conta(nCons, 'consegne 7 gg', 'agenda')}${conta(nAss, 'assistenze', 'assistenze')}${conta(nArr, 'in arrivo', 'magazzino')}${puo('preventivi') ? conta(nPrev, 'preventivi', 'preventivi') : conta(S.pratiche.filter(p => p.fase !== 'chiuso').length, 'pratiche', 'pratiche')}</div>
    <div class="colonne casa">${blocco(tutto ? 'Tutte le attività' : 'Da fare oggi', [...fare.filter(x => x.quando < oggi).map(rigaFare), ...ev.map(e => rigaEvento(e)), ...fare.filter(x => x.quando >= oggi).map(rigaFare)], 'Niente in sospeso.', `<button class="piatto" data-a="tutto">${tutto ? 'Mostra solo oggi' : 'Mostra tutte le attività'}</button>`)}
    <div class="solo-grande">${blocco('Da fare in ufficio', ufficio, 'Niente in attesa.')}${blocco('Pratiche', fasi.map(x => `<div class="riga"><div class="corpo" data-a="fase" data-id="${x.f}">${esc(NOMI_FASE[x.f] || x.f)}</div><span class="tag">${x.n}</span></div>`), 'Nessuna pratica aperta.')}</div></div>`;
  },
  pratiche() {
    return testa('Pratiche', 'nuova-pratica', '+ Pratica') + barra() + `<div class="filtri"><button data-a="filtro" data-id="" class="${filtro ? '' : 'su'}">Aperte</button>${FASI.map(f => `<button data-a="filtro" data-id="${f}" class="${filtro === f ? 'su' : ''}">${NOMI_FASE[f] || f}</button>`).join('')}</div><div id="lista">${LISTE.pratiche()}</div>`;
  },
  agenda() {
    const ev = calVisibili(), presenti = Object.keys(CALENDARI).filter(c => S.agenda.some(e => e.cal === c));
    const mio = (S.calendari || {}).personale;
    return testa('Agenda', 'nuovo-appuntamento', '+ Appuntamento')
      + `<div class="modi">${[['giorno', 'Giorno'], ['settimana', 'Settimana'], ['mese', 'Mese'], ['elenco', 'Elenco']].map(([v, t]) => `<button data-a="cal-modo" data-id="${v}" class="${calModo === v ? 'su' : ''}">${t}</button>`).join('')}</div>`
      + (presenti.length > 1 ? `<div class="filtri">${presenti.map(c => `<button data-a="cal-filtro" data-id="${c}" class="${calNascosti.includes(c) ? 'spento' : ''}" aria-pressed="${!calNascosti.includes(c)}">${CALENDARI[c]}</button>`).join('')}</div>` : '')
      + (mio && !mio.collegato ? '<div class="banda" data-a="cal-aiuto">Il tuo Google Calendar non è ancora collegato: tocca qui.</div>' : '')
      + (calModo === 'elenco' ? calElenco(ev) : `<div class="scorri"><button data-a="cal-passo" data-id="-1" aria-label="Indietro">‹</button><button data-a="cal-oggi">Oggi</button><button data-a="cal-passo" data-id="1" aria-label="Avanti">›</button><h2>${esc(calTitolo())}</h2></div><div id="calendario">${calModo === 'mese' ? calMese(ev) : calModo === 'settimana' ? calSettimana(ev) : calOre(ev)}</div>`);
  },
  magazzino() { return testa('Magazzino', 'arrivo', '+ Arrivo merce') + barra() + `<div id="lista">${LISTE.magazzino()}</div>`; },
  intermittenti() {
    const I = S.intermittenti;
    if (!puo('intermittenti')) return '<div class="testa"><h1>Intermittenti</h1></div>' + nonAbilitato('gli intermittenti');
    if (!I) return '<div class="testa"><h1>Intermittenti</h1></div>' + blocco('Non disponibile', [], 'Premi Aggiorna i dati.');
    const oggi = isoOggi(), periodo = c => c.al === c.dal ? giorno(c.dal) : giorno(c.dal) + ' → ' + giorno(c.al);
    const riga = c => `<div class="riga"><div class="corpo"><span class="tag ${c.stato === 'inviata' ? 'ok' : c.stato === 'da inviare' ? 'ambra' : ''}">${esc(c.stato)}</span><b>${esc(periodo(c))}</b><small>${esc(c.lavoratore)}</small></div>${puo('modifica') && ['da inviare', 'non confermata'].includes(c.stato) ? `<div class="azioni"><button data-a="int-annulla" data-id="${esc(c.id)}">Annulla</button></div>` : ''}</div>`;
    const avanti = I.chiamate.filter(c => c.al >= oggi && !c.stato.startsWith('annullata')).sort((a, b) => a.dal.localeCompare(b.dal));
    const passate = I.chiamate.filter(c => c.al < oggi || c.stato.startsWith('annullata')).slice(-8).reverse();
    const mese = I.ore.filter(o => o.data.slice(0, 7) === oggi.slice(0, 7));
    const tot = Math.round(mese.reduce((t, o) => t + (Number(String(o.ore).replace(',', '.')) || 0), 0) * 100) / 100;
    return testa('Intermittenti', 'intermittente', '+ Chiamata') + (I.disponibile ? '' : '<div class="banda">Il foglio non è leggibile in questo momento: usa il bot Telegram.</div>')
      + '<div class="banda">L’invio al Ministero lo confermi come sempre dal bot Telegram. Anche le ore si inseriscono lì.</div>'
      + '<div class="colonne">' + blocco('In programma', avanti.map(riga), 'Nessuna chiamata in programma.')
      + blocco(`Ore di questo mese: ${String(tot).replace('.', ',')}`, mese.map(o => `<div class="riga"><div class="corpo"><b>${esc(giorno(o.data))}</b><small>${esc(o.lavoratore)} · ${o.ore ? esc(String(o.ore).replace('.', ',')) + ' h' : 'ore da inserire'}</small></div></div>`), 'Nessuna ora registrata.')
      + blocco('Passate e annullate', passate.map(riga), 'Nessuna.') + '</div>';
  },
  assistenze() {
    // su PC e tablet: una colonna per stato, sempre visibile; sul telefono solo quelle con qualcosa dentro
    const stati = ['da inviare', 'inviata', 'in arrivo', 'arrivato', 'risolta'], fissi = ['da inviare', 'inviata', 'arrivato'];
    return testa('Assistenze', 'nuova-assistenza', '+ Assistenza') + '<div class="colonne">' + stati.map(st => {
      const l = S.assistenze.filter(a => a.stato === st).slice(st === 'risolta' ? -30 : 0);
      if (!l.length && !fissi.includes(st)) return '';
      const b = blocco(st, l.map(a => `<div class="riga"><div class="corpo" data-a="apri-assistenza" data-id="${esc(a.id)}"><b>${esc(a.cliente)}</b> ${a.foto ? '📷' : ''}<small>${esc(a.descrizione)}${a.fornitore ? ' · ' + esc(a.fornitore) : ''}</small><small>${esc(a.inviata ? 'inviata ' + giorno(a.inviata) : 'aperta ' + giorno(a.creata))}${a.da ? ' · ' + esc(a.da) : ''}</small></div>${st === 'da inviare' && puo('invio') ? `<div class="azioni"><button class="legno" data-a="apri-assistenza" data-id="${esc(a.id)}">Invia al fornitore</button></div>` : ''}</div>`), 'Nessuna.');
      return l.length ? b : `<div class="solo-grande">${b}</div>`;
    }).join('') + '</div>' + (S.assistenze.length ? '' : '<div class="solo-piccolo vuoto">Nessuna assistenza.</div>');
  },
  preventivi() {
    if (!puo('preventivi')) return '<div class="testa"><h1>Preventivi</h1></div>' + nonAbilitato('i preventivi');
    const st = filtro || 'da inviare', n = v => S.preventivi.filter(q => q.stato === v).length || '';
    return testa('Preventivi', 'nuovo-preventivo', '+ Preventivo') + barra()
      + `<div class="filtri">${[['da inviare', 'Da inviare'], ['inviato', 'Inviati'], ['accettato', 'Accettati'], ['rifiutato', 'Rifiutati']].map(([v, t]) => `<button data-a="filtro" data-id="${v}" class="${st === v ? 'su' : ''}">${t} ${n(v)}</button>`).join('')}</div><div id="lista">${LISTE.preventivi()}</div>`;
  },
  contatti() {
    const uso = R.account.length ? `Google: ${R.account.map(x => esc(x.email) + (x.errore ? ' (da ricollegare)' : '')).join(', ')}` : 'Nessun account Google collegato: premi + Account.';
    return `<div class="testa"><h1>Contatti</h1><button data-a="google-account">+ Account</button>${puo('modifica') ? '<button class="legno" data-a="contatto-nuovo">+ Contatto</button>' : ''}</div>` + barra()
      + `<div class="filtri">${[['', 'Tutti'], ['cliente', 'Clienti'], ['fornitore', 'Fornitori']].map(([v, n]) => `<button data-a="filtro" data-id="${v}" class="${filtro === v ? 'su' : ''}">${n}</button>`).join('')}</div>`
      + `<p><small>Foglio del negozio + ${uso}</small> <button class="piatto" data-a="google-gestisci">Gestisci</button></p>`
      + `<div id="lista">${LISTE.contatti()}</div>`;
  },
  colori() {
    const gruppi = gruppiColore();
    return '<div class="testa"><h1>Colori calendario</h1><button data-a="vai" data-id="agenda">Agenda</button></div>'
      + '<p><small>Valgono per tutti. Un gruppo senza colore si vede a strisce; senza «chi ci va» resta grigio.</small></p>'
      + '<div class="colonne">' + blocco('Persone', tuttePersone().map(n => rigaColore([n])), 'Nessuna persona.')
      + blocco('Insieme', gruppi.map(rigaColore), 'Nessuna combinazione.', puo('modifica') ? '<button class="piatto" data-a="colore-gruppo">+ Aggiungi combinazione</button>' : '') + '</div>';
  },
  altro() {
    const voce = (t, a) => `<div class="riga"><div class="corpo" data-a="${a[0]}" data-id="${a[1] || ''}"><b>${t}</b></div></div>`;
    return `<div class="testa"><h1>Altro</h1></div>` + blocco('Sezioni', [voce('Assistenze', ['vai', 'assistenze']), voce('Preventivi', ['vai', 'preventivi']), voce('Contatti', ['vai', 'contatti']), voce('Intermittenti', ['vai', 'intermittenti']), voce('Aggiorna i dati', ['aggiorna']), voce('Calendari', ['cal-aiuto']), voce('Colori calendario', ['vai', 'colori']), voce('Esci o cambia utente', ['esci'])], '', `<p><small>Sei entrato come <b>${esc(S.utente.nome)}</b> (${esc(S.utente.email)})</small></p>`)
      + (S.utente.admin ? blocco('Utenti', S.utenti.map(u => `<div class="riga"><div class="corpo" data-a="apri-utente" data-id="${esc(u.email)}"><b>${esc(u.nome)}</b> <span class="tag ${u.attivo ? 'ok' : ''}">${u.attivo ? u.ruolo : 'disattivato'}</span><small>${esc(u.email)}</small></div></div>`), '', '<button class="piatto" data-a="apri-utente" data-id="">+ Utente</button>') : '');
  },
};
const LISTE = {
  preventivi() {
    const q = norm(cerca), st = filtro || 'da inviare';
    // con la ricerca si guarda in tutti gli stati
    const l = S.preventivi.filter(p => (q ? !['sostituito', 'archiviato'].includes(p.stato) && norm([p.cliente, p.titolo, p.nomeFile].join(' ')).includes(q) : p.stato === st))
      .sort((a, b) => (b.creata || '').localeCompare(a.creata || ''));
    const tasti = p => !puo('modifica') ? '' : p.stato === 'da inviare' && p.pdf && puo('invio') ? `<button class="primo" data-a="prev-invia" data-id="${esc(p.id)}">Invia</button>`
      : p.stato === 'inviato' ? `<button data-a="prev-accettato" data-id="${esc(p.id)}">Accettato</button><button data-a="prev-rifiutato" data-id="${esc(p.id)}">Rifiutato</button>` : '';
    return blocco(q ? 'Trovati' : st, l.map(p => `<div class="riga"><div class="corpo" data-a="apri-preventivo" data-id="${esc(p.id)}">${q ? `<span class="tag">${esc(p.stato)}</span>` : ''}${p.stato === 'da inviare' && !p.pdf ? '<span class="tag ambra">manca il PDF</span>' : ''}<b>${esc(p.cliente)}</b> ${esc(p.titolo)}<small>${esc([p.nomeFile, p.importo && '€ ' + p.importo, p.inviato ? 'inviato ' + giorno(p.inviato) : p.creata && giorno(p.creata)].filter(Boolean).join(' · '))}</small></div><div class="azioni">${tasti(p)}</div></div>`),
      st === 'da inviare' && !q ? 'Nessuno. I file nuovi salvati in LAVORO\\PREVENTIVI compaiono qui.' : 'Nessuno.');
  },
  pratiche() {
    const q = norm(cerca);
    const lista = S.pratiche.filter(p => (filtro ? p.fase === filtro : p.fase !== 'chiuso') && norm(p.cliente + ' ' + p.titolo).includes(q));
    lista.sort((a, b) => FASI.indexOf(a.fase) - FASI.indexOf(b.fase) || (a.entro || '').localeCompare(b.entro || ''));
    return blocco(`${lista.length} pratiche`, lista.map(p => {
      const tardi = p.fase !== 'chiuso' && p.entro && p.entro < isoOggi();
      const ass = S.assistenze.some(a => a.praticaId === p.id && a.stato !== 'risolta');
      return `<div class="riga ${tardi ? 'tardi' : ''}"><div class="corpo" data-a="apri-pratica" data-id="${esc(p.id)}"><span class="tag">${esc(NOMI_FASE[p.fase] || p.fase)}</span>${ass ? '<span class="tag ambra">assistenza</span>' : ''}<b>${esc(p.cliente)}</b> ${esc(p.titolo)}<small>${p.fase === 'chiuso' ? '' : esc(`${p.prossima || 'MANCA la prossima azione'} · ${p.chi} · ${giorno(p.entro)}`)}</small></div></div>`;
    }), 'Nessuna pratica.');
  },
  magazzino() {
    const q = norm(cerca), per = {};
    for (const r of S.magazzino) if (norm(r.Stato) !== 'consegnato' && norm([r.Cliente, r.Riferimento, r.Fornitore, r.Descrizione].join(' ')).includes(q)) (per[r.Cliente || 'Senza cliente'] ||= []).push(r);
    const ordini = S.ordini.filter(o => ordineAperto(o) && norm(o.cliente + ' ' + o.fornitore).includes(q));
    return blocco('Ordini in corso', ordini.map(o => `<div class="riga"><div class="corpo" data-a="apri-ordine" data-id="${esc(o.id)}"><span class="tag">${esc(o.stato)}</span><b>${esc(o.cliente)}</b> ${esc(o.fornitore)}<small>${esc(o.descrizione)} · ${esc(giorno(o.entro))}</small></div>${puo('modifica') ? `<div class="azioni"><button data-a="${o.stato === 'da ordinare' ? 'ord-ordinato' : 'ord-arrivato'}" data-id="${esc(o.id)}">${o.stato === 'da ordinare' ? 'Ordinato' : 'Arrivato'}</button></div>` : ''}</div>`), 'Nessun ordine aperto.', puo('modifica') ? '<button class="piatto" data-a="nuovo-ordine">+ Ordine</button>' : '')
      + `<div class="colonne">${Object.keys(per).sort((a, b) => a.localeCompare(b)).map(c => blocco(esc(c), per[c].map(r => `<div class="riga"><div class="corpo" data-a="apri-merce" data-id="${r.riga}"><b>${esc(r.Ambiente || r.Riferimento || r.Descrizione || 'Merce')}</b><small>${esc([r.Fornitore, r.NColli && r.NColli + ' colli', r.DataArrivo && 'arrivo ' + r.DataArrivo, r.Ubicazione, r.DataConsegnaPrevista && 'consegna ' + r.DataConsegnaPrevista, r.Note].filter(Boolean).join(' · '))}</small></div>
        <div class="azioni">${puo('modifica') ? `<button class="primo" data-a="consegnato" data-id="${r.riga}">Consegnato</button><button data-a="manca" data-id="${r.riga}">Manca qualcosa</button><button data-a="apri-merce" data-id="${r.riga}">Modifica</button><button data-a="merce-elimina" data-id="${r.riga}">Elimina</button>` : ''}</div></div>`), '')).join('') || blocco('Merce', [], 'Magazzino vuoto.')}</div>`;
  },
  contatti() {
    const q = norm(cerca), l = tuttiContatti().filter(c => (!filtro || c.tipo === filtro) && c.testo.includes(q));
    const gruppi = new Map();
    for (const c of l) { const k = lettera(c.nome); (gruppi.get(k) || gruppi.set(k, []).get(k)).push(c); }
    // lettere in ordine; numeri e simboli in fondo. Mentre si cerca i gruppi sono già aperti
    const chiavi = [...gruppi.keys()].sort((a, b) => (a === '#') - (b === '#') || a.localeCompare(b));
    const gruppo = k => {
      const su = q ? true : aperte.has(k), righe = gruppi.get(k);
      return `<button class="capo" data-a="lettera" data-id="${k}" aria-expanded="${su}"><span>${su ? '▾' : '▸'}</span><b>${k === '#' ? 'Numeri e simboli' : k}</b><small>${righe.length}</small></button>`
        + (su ? righe.map(rigaContatto).join('') : '');
    };
    return `<section class="scheda rubrica"><h2>${l.length === 1 ? '1 contatto' : `${l.length} contatti`}</h2>${chiavi.map(gruppo).join('') || '<div class="vuoto">Nessun contatto.</div>'}</section>`;
  },
};
const lettera = nome => { const x = String(nome || '').trim().charAt(0).normalize('NFD').charAt(0).toUpperCase(); return /[A-Z]/.test(x) ? x : '#'; };
const aperte = new Set();   // lettere aperte in rubrica
function rigaContatto(c) {
  const apribile = puo('modifica') ? ` data-a="contatto" data-id="${esc(c.chiave)}"` : '';
  return `<div class="riga"><div class="corpo"${apribile}><b>${esc(c.nome)}</b>${c.tipo === 'fornitore' ? ' <span class="tag ambra">fornitore</span>' : ''}${c.google.length ? ' <span class="tag ok">Google</span>' : ''}<small>${esc([c.telefono, c.mail, c.indirizzo, /^(cliente|fornitore)$/i.test(c.note) ? '' : c.note].filter(Boolean).join(' · ') || 'solo il nome')}</small></div><div class="azioni">${c.telefono ? `<button data-a="chiama" data-id="${esc(c.telefono)}">Chiama</button>` : ''}${c.mail ? `<button data-a="scrivi" data-id="${esc(c.mail)}">Mail</button>` : ''}${c.indirizzo ? `<button data-a="mappa" data-id="${esc(c.indirizzo)}">Mappa</button>` : ''}${apribile ? `<button${apribile}>Modifica</button>` : ''}</div></div>`;
}
const nonAbilitato = cosa => `<section class="scheda"><p>Sei entrato come <b>${esc(S.utente.nome)}</b> (${esc(S.utente.email)}), che non gestisce ${cosa}.</p><div class="fine"><button data-a="esci">Entra con un altro utente</button></div></section>`;
const testa = (t, a, b) => `<div class="testa"><h1>${t}</h1>${puo('modifica') ? `<button class="legno" data-a="${a}">${b}</button>` : ''}</div>`;
const barra = () => `<input class="cerca" id="cerca" type="search" placeholder="Cerca…" value="${esc(cerca)}">`;

const MENU_GRANDE = [['home', 'Home'], ['pratiche', 'Pratiche'], ['agenda', 'Agenda'], ['magazzino', 'Magazzino'], ['assistenze', 'Assistenze'], ['preventivi', 'Preventivi'], ['intermittenti', 'Intermittenti'], ['contatti', 'Contatti'], ['altro', 'Altro']];
const MENU_PICCOLO = [['home', 'Home'], ['pratiche', 'Pratiche'], ['agenda', 'Agenda'], ['magazzino', 'Magazzino'], ['altro', 'Altro']];

function disegna() {
  if (!token) return paginaAccesso();
  if (!S) { $('#app').innerHTML = `<div class="accesso">${offline ? 'Non riesco a caricare i dati. <button id="riprova">Riprova</button>' : 'Carico i dati…'}</div>`; if ($('#riprova')) $('#riprova').onclick = aggiorna; return; }
  const menu = (voci) => voci.map(([v, t]) => `<button data-a="vai" data-id="${v}" class="${vista === v ? 'su' : ''}">${t}</button>`).join('');
  const fuoco = document.activeElement && document.activeElement.id === 'cerca';
  const scriveva = document.activeElement && document.activeElement.id === 'frase';
  if ($('#frase')) bozza = $('#frase').value;
  $('#app').innerHTML = `<nav class="lato"><b>Giovannini</b>${menu(MENU_GRANDE)}</nav><main>
    ${offline ? '<div class="banda">Senza segnale: vedi gli ultimi dati scaricati. Le assistenze vengono salvate e spedite dopo.</div>' : ''}
    ${inCoda ? `<div class="banda" data-a="coda">${inCoda === 1 ? '1 assistenza' : inCoda + ' assistenze'} sul telefono, ${bloccate ? 'da controllare: tocca qui.' : 'in attesa di segnale.'}</div>` : ''}
    ${VISTE[vista]()}</main><nav class="giu">${menu(MENU_PICCOLO)}</nav>`;
  const c = $('#cerca');
  if (c) { c.oninput = () => { cerca = c.value; $('#lista').innerHTML = LISTE[vista](); }; if (fuoco) { c.focus(); c.setSelectionRange(c.value.length, c.value.length); } }
  if ($('#parla')) { collegaParla(); if (scriveva) $('#frase').focus(); }
}
// ---------- finestre ----------
let voce = false, ignora = false, sporco = false, nota = '';
const aperto = () => !$('#foglio').hidden;
function apri(titolo, html, pronto) {
  const f = $('#foglio');
  f.innerHTML = `<div class="dentro" role="dialog" aria-label="${esc(titolo)}"><div class="titolo"><h1>${esc(titolo)}</h1><button class="piatto" data-a="chiudi">Chiudi</button></div>${nota ? `<div class="banda">${esc(nota)}</div>` : ''}${html}</div>`;
  nota = ''; sporco = false;
  f.hidden = false;
  if (!voce) { history.pushState({ foglio: 1 }, ''); voce = true; }
  if (pronto) pronto(f);
  f.querySelectorAll('[data-cerca]').forEach(el => { mostraScelto(el); caricaRubrica(600000); });
}
function chiudi() {
  if (registratore && registratore.nelFoglio) fermaRegistrazione();
  $('#foglio').hidden = true; $('#foglio').innerHTML = ''; sporco = false;
  // il passo indietro parte dopo, così se si apre subito un'altra finestra non la chiude
  setTimeout(() => { if (!aperto() && voce) { voce = false; ignora = true; history.back(); } }, 0);
}
const lascia = () => !sporco || confirm('Chiudo senza salvare?');
function richiudi() { if (lascia()) chiudi(); }
addEventListener('popstate', () => {
  if (ignora) { ignora = false; return; }
  if (!aperto()) return;
  voce = false;
  if (lascia()) chiudi(); else { history.pushState({ foglio: 1 }, ''); voce = true; }
});
document.addEventListener('input', ev => { if (ev.target.closest('#foglio form')) sporco = true; });
const campo = (n, etichetta, val = '', extra = '') => `<label for="c-${n}">${etichetta}</label><input id="c-${n}" name="${n}" value="${esc(val)}" ${extra}>`;
const area = (n, etichetta, val = '', extra = '') => `<label for="c-${n}">${etichetta}</label><textarea id="c-${n}" name="${n}" ${extra}>${esc(val)}</textarea>`;
const scelta = (n, etichetta, voci, val) => `<label for="c-${n}">${etichetta}</label><select id="c-${n}" name="${n}">${voci.map(v => `<option value="${esc(v)}" ${v === val ? 'selected' : ''}>${esc(NOMI_FASE[v] || v || '—')}</option>`).join('')}</select>`;
// campi cliente e fornitore: si scrive nome, numero o mail e si tocca la voce nell'elenco (i suggerimenti del telefono erano inaffidabili)
const campoCerca = (tipo, n, etichetta, val, extra = '') => campo(n, etichetta, val, `data-cerca="${tipo}" autocomplete="off" placeholder="Cerca per nome, numero o mail" ${extra}`)
  + '<div class="proposte" hidden></div><p class="scelto" hidden></p>';
const campoCliente = (val, n = 'cliente') => campoCerca('cliente', n, 'Cliente', val, 'required');
const campoFornitore = (val, n = 'fornitore', extra = '', etichetta = 'Fornitore') => campoCerca('fornitore', n, etichetta, val, extra);
// i contatti, più i nomi già usati ma non ancora in rubrica
function persone(tipo) {
  const tutti = tuttiContatti(), visti = new Set(tutti.map(c => norm(c.nome))), noti = new Set(S.fornitori.map(f => norm(f.nome)));
  const l = tutti.filter(c => tipo === 'fornitore' ? c.tipo !== 'cliente' || noti.has(norm(c.nome)) : c.tipo !== 'fornitore')
    .map(c => ({ ...c, prima: tipo === 'fornitore' && (c.tipo === 'fornitore' || noti.has(norm(c.nome))) ? 0 : 1 }));
  const usati = tipo === 'fornitore' ? [...S.ordini.map(o => o.fornitore), ...S.assistenze.map(a => a.fornitore), ...S.magazzino.map(r => r.Fornitore)] : [...S.pratiche.map(p => p.cliente), ...S.magazzino.map(r => r.Cliente)];
  for (const n of usati) if (n && !visti.has(norm(n))) { visti.add(norm(n)); l.push({ nome: String(n), testo: norm(n), telefono: '', indirizzo: '', mail: '', chiave: '', prima: tipo === 'fornitore' ? 0 : 1 }); }
  return l;
}
function cercaPersone(q, tipo) {
  const parole = norm(q).split(' ').filter(Boolean), cifre = String(q).replace(/\D/g, '');
  const peso = c => norm(c.nome).startsWith(parole[0]) ? 0 : norm(c.nome).split(' ').some(x => x.startsWith(parole[0])) ? 1 : 2;
  return persone(tipo).filter(c => parole.length && (parole.every(x => c.testo.includes(x)) || (cifre.length >= 3 && String(c.telefono).replace(/\D/g, '').includes(cifre))))
    .sort((a, b) => a.prima - b.prima || peso(a) - peso(b) || a.nome.localeCompare(b.nome));
}
const dettagli = (c, tipo) => (tipo === 'fornitore' ? [c.mail, c.telefono] : [c.telefono, c.indirizzo]).filter(Boolean).join(' · ');
// la persona toccata nell'elenco (due omonimi restano distinti); altrimenti la prima con quel nome
const personaDi = el => el.dataset.chiave === 'nuovo' ? {} : tuttiContatti().find(c => c.chiave === el.dataset.chiave && norm(c.nome) === norm(el.value)) || delContatto(el.value);
function mostraScelto(el) {
  const riga = el.parentElement.querySelector(`#${el.id} + .proposte + .scelto`), c = personaDi(el);
  const testo = dettagli(c, el.dataset.cerca) || (el.value.trim() && !persone(el.dataset.cerca).some(x => norm(x.nome) === norm(el.value)) ? 'Non è nei contatti: salvo solo il nome.' : '');
  riga.textContent = testo; riga.hidden = !testo;
}
function mostraProposte(el) {
  const box = el.nextElementSibling, l = cercaPersone(el.value, el.dataset.cerca);
  box.innerHTML = l.slice(0, 8).map(c => `<button type="button" data-nome="${esc(c.nome)}" data-chiave="${esc(c.chiave)}"><b>${esc(c.nome)}</b><small>${esc(dettagli(c, el.dataset.cerca))}</small></button>`).join('')
    + (l.length > 8 ? `<small>Altri ${l.length - 8}: scrivi qualche lettera in più.</small>` : '')
    + (el.hasAttribute('data-con-nuovo') && el.value.trim() ? `<button type="button" data-nome="${esc(el.value.trim())}" data-chiave="nuovo"><b>+ Nuovo cliente con questo nome</b><small>${esc(el.value.trim())}</small></button>`
      : !l.length && el.value.trim() ? '<small>Nessun contatto trovato: resta il nome che scrivi.</small>' : '');
  box.hidden = !box.innerHTML;
  el.parentElement.querySelector(`#${el.id} + .proposte + .scelto`).hidden = true;
}
const chiudiProposte = el => { el.nextElementSibling.hidden = true; mostraScelto(el); };
document.addEventListener('input', ev => { if (ev.target.matches('[data-cerca]')) { delete ev.target.dataset.chiave; mostraProposte(ev.target); } });
document.addEventListener('focusout', ev => { if (ev.target.matches('[data-cerca]')) chiudiProposte(ev.target); });
document.addEventListener('keydown', ev => {
  if (ev.key !== 'Enter' || !ev.target.matches('[data-cerca]') || ev.target.nextElementSibling.hidden) return;
  ev.preventDefault();
  const primo = ev.target.nextElementSibling.querySelector('button');
  if (primo) primo.click(); else chiudiProposte(ev.target);
});
document.addEventListener('mousedown', ev => { if (ev.target.closest('.proposte')) ev.preventDefault(); });   // il campo non perde il fuoco prima del tocco
document.addEventListener('click', ev => {
  const b = ev.target.closest('.proposte button');
  if (!b) return;
  const el = b.parentElement.previousElementSibling;
  el.value = b.dataset.nome; el.dataset.chiave = b.dataset.chiave; sporco = true;
  chiudiProposte(el); el.blur();
  el.dispatchEvent(new Event('change', { bubbles: true }));
});
function modulo(titolo, campi, bottone, salva, pronto) {
  apri(titolo, `<form>${campi}${puo('modifica') ? `<div class="fine"><button class="primo">${bottone}</button></div>` : ''}</form>`, f => {
    const form = f.querySelector('form');
    form.onsubmit = async ev => {
      ev.preventDefault();
      const b = form.querySelector('.fine .primo'); if (!b) return; b.disabled = true;
      const ok = await salva(Object.fromEntries(new FormData(form)), form);
      b.disabled = false;
      if (ok) chiudi();
    };
    if (pronto) pronto(form);
  });
}
function chiediData(titolo, fatto) {
  const oggi = isoOggi();
  apri(titolo, `<div class="fine"><button data-g="1">Domani</button><button data-g="3">Fra 3 giorni</button><button data-g="7">Fra una settimana</button></div>
    <label>Oppure scegli il giorno</label><input type="date" id="quando" min="${piu(oggi, 1)}"><div class="fine"><button class="primo" id="okdata">Rimanda</button></div>`, f => {
    const via = async d => { if (!d || d <= oggi) return avvisa('Scegli un giorno futuro', true); if (await fatto(d)) chiudi(); };
    f.querySelectorAll('[data-g]').forEach(b => b.onclick = () => via(piu(oggi, +b.dataset.g)));
    f.querySelector('#okdata').onclick = () => via(f.querySelector('#quando').value);
  });
}

const chiaveTel = t => { let n = String(t || '').replace(/\D/g, ''); if (n.startsWith('00')) n = n.slice(2); if (n.startsWith('39') && n.length > 10) n = n.slice(2); return n.length >= 6 ? n : ''; };
// foglio del negozio, fornitori di cui c'è solo la mail e rubriche Google: la stessa persona compare una volta
let unione = null, daS = null, daR = null, daQuando = 0, daQuanti = 0;
function tuttiContatti() {
  if (unione && daS === S && daR === R && daQuando === R.quando && daQuanti === R.contatti) return unione;
  const l = S.contatti.map(c => ({ ...c, tipo: c.tipo || 'cliente', chiave: String(c.riga), foglio: c, google: [] }));
  for (const f of S.fornitori) if (f.nome && !l.some(c => norm(c.nome) === norm(f.nome))) l.push({ nome: f.nome, cognome: f.nome, mail: f.email || '', telefono: '', indirizzo: '', note: '', tipo: 'fornitore', chiave: 'f:' + f.nome, google: [] });
  for (const c of l) if (!c.foglio) c.foglio = { ...c };
  const perNome = new Map(), perTel = new Map();
  const segna = c => { if (!perNome.has(norm(c.nome))) perNome.set(norm(c.nome), c); const t = chiaveTel(c.telefono); if (t && !perTel.has(t)) perTel.set(t, c); };
  const parole = n => norm(n).split(' ').filter(x => x.length > 2);
  l.forEach(segna);
  for (const g of R.contatti) {
    const t = chiaveTel(g.telefono), n = perNome.get(norm(g.nome)), p = t && perTel.get(t);
    // stesso nome con numeri diversi = persone diverse; stesso numero con nomi senza niente in comune, pure
    let c = n && (!t || !chiaveTel(n.telefono) || chiaveTel(n.telefono) === t) ? n : p && parole(g.nome).some(x => parole(p.nome).includes(x)) ? p : null;
    if (!c) { c = { nome: g.nome, telefono: '', mail: '', indirizzo: '', note: '', tipo: '', chiave: 'g:' + g.a + '|' + g.id, google: [] }; l.push(c); }
    c.google.push(g);
    for (const k of ['telefono', 'mail', 'indirizzo', 'note']) if (!c[k] && g[k]) c[k] = g[k];
    segna(c);
  }
  for (const c of l) c.testo = norm([c.nome, c.telefono, c.mail, c.note, ...c.google.flatMap(g => [g.nome, ...(g.telefoni || []), ...(g.mails || [])])].join(' '));
  daS = S; daR = R; daQuando = R.quando; daQuanti = R.contatti;
  return unione = l.sort((a, b) => a.nome.localeCompare(b.nome));
}
const NEGOZIO = 'giovannini.arredamenti@gmail.com';   // qui vanno i contatti nuovi
// tutti gli indirizzi di un contatto, da foglio e rubriche, senza ripetizioni
function indirizziDi(c) {
  const f = c.foglio || c, con = x => [x, f.citta && !norm(x).includes(norm(f.citta)) ? f.citta : ''].filter(Boolean).join(', ');
  const l = [f.via && { tipo: 'Fatturazione', testo: con(f.via) }, f.consegna && { tipo: 'Consegna', testo: con(f.consegna) },
    ...(c.google || []).flatMap(g => g.indirizzi || (g.indirizzo ? [{ tipo: 'Altro', testo: g.indirizzo }] : []))].filter(Boolean);
  return l.filter((x, i) => l.findIndex(y => norm(y.testo) === norm(x.testo)) === i);
}
const cifre = t => chiaveTel(t) || String(t || '').trim();
// un secondo numero già noto non sostituisce il principale
const numeroNuovo = (c, t) => !!t && ![c.telefono, ...(c.google || []).flatMap(g => g.telefoni || [])].some(x => cifre(x) === cifre(t));
// aggiunge l'indirizzo e aggiorna il telefono nel contatto, ovunque sia: il contatto è l'unica origine
async function salvaNelContatto(c, nome, ind, telefono) {
  const conG = c.google || [], g = conG.find(x => x.a === NEGOZIO) || conG[0], f = c.foglio || {};
  const tel = numeroNuovo(c, telefono) ? telefono : '';
  const campo_ = ind && (ind.tipo === 'Consegna' ? 'consegna' : 'indirizzo');
  const nelFoglio = extra => fai('contatto_salva', { contatto: { riga: c.riga, id: c.id, era: c.riga ? c.nome : '', eraTipo: c.riga ? c.tipo : '', nome: f.nomeProprio || '', cognome: f.cognome || (f.nomeProprio ? '' : nome), telefono: tel || c.telefono || '', tipo: c.tipo || 'cliente', mail: f.mail || c.mail || '', indirizzo: f.via || '', citta: f.citta || '', consegna: f.consegna || '', note: f.note || '', ...extra } }, 'Contatto salvato');
  // il numero del foglio comanda sugli altri: va aggiornato per primo
  if (c.riga && tel && !await nelFoglio({})) return false;
  if (g) {
    let ok = true;
    for (const x of conG) {
      const cambia = { ...(tel ? { telefono: tel } : {}), ...(x === g && ind ? { indirizzi: [...(x.indirizzi || (x.indirizzo ? [{ tipo: 'Altro', testo: x.indirizzo }] : [])), ind] } : {}) };
      if (Object.keys(cambia).length) ok = await inGoogle('contatto_salva', x.a, { id: x.id, ...cambia }, 'Contatto aggiornato in Google') && ok;
    }
    return ok;
  }
  if (c.riga && !ind) return true;
  if (R.account.some(a => a.email === NEGOZIO && !a.errore))
    return inGoogle('contatto_salva', NEGOZIO, { nome: f.nomeProprio || '', cognome: f.cognome || (f.nomeProprio ? '' : nome), telefono: telefono || c.telefono || '', mail: c.mail || '', indirizzi: [...indirizziDi(c), ...(ind ? [ind] : [])] }, 'Contatto salvato in Google');
  if (campo_ && (campo_ === 'consegna' ? f.consegna : f.via)) { avvisa('Per un secondo indirizzo serve l’account Google del negozio: premi + Account nei Contatti.', true); return false; }
  return nelFoglio(campo_ ? { [campo_]: ind.testo } : {});
}
const rigaIndirizzo = (x = { tipo: 'Consegna', testo: '' }) => `<div class="indirizzo"><select aria-label="Tipo di indirizzo">${['Consegna', 'Fatturazione', 'Altro'].map(t => `<option ${t === x.tipo ? 'selected' : ''}>${t}</option>`).join('')}</select><input value="${esc(x.testo)}" aria-label="Indirizzo" placeholder="Via, numero, città"><button type="button" class="piatto" data-togli aria-label="Togli">✕</button></div>`;
const bloccoIndirizzi = (titolo, l) => `<label>${titolo}</label><div id="indirizzi">${l.map(rigaIndirizzo).join('')}</div><button type="button" class="piatto" id="piu-indirizzo">+ Altro indirizzo</button>`;
const leggiIndirizzi = form => [...form.querySelectorAll('#indirizzi .indirizzo')].map(r => ({ tipo: r.querySelector('select').value, testo: r.querySelector('input').value.trim() })).filter(x => x.testo);
function attivaIndirizzi(form) {
  const b = form.querySelector('#piu-indirizzo'), box = form.querySelector('#indirizzi');
  if (!b) return;
  b.onclick = () => { box.insertAdjacentHTML('beforeend', rigaIndirizzo()); box.lastElementChild.querySelector('input').focus(); };
  box.onclick = ev => { const x = ev.target.closest('[data-togli]'); if (x) { x.parentElement.remove(); sporco = true; } };
}
const delContatto = nome => (norm(nome) && tuttiContatti().find(x => norm(x.nome) === norm(nome))) || {};
function contatto(voce) {
  // di una voce solo Google si modifica il contatto Google
  if (voce.google && !voce.foglio) return contattoGoogle(voce.google[0]);
  const c = voce.foglio ? { ...voce.foglio, tipo: voce.tipo } : voce, inG = voce.google || [];
  const nuovo = !c.nome, chi = { riga: c.riga, id: c.id, era: c.nome || '', eraTipo: nuovo ? '' : c.tipo };
  const mailBloccata = c.tipo === 'fornitore' && !puo('invio');
  modulo(nuovo ? 'Nuovo contatto' : c.nome, `<div class="due"><div>${campo('nome', 'Nome', c.nomeProprio)}</div><div>${campo('cognome', 'Cognome o ditta', c.cognome)}</div></div>`
    + `<div class="due"><div>${campo('telefono', 'Telefono', c.telefono, 'type="tel"')}</div><div>${scelta('tipo', 'È un', ['cliente', 'fornitore'], c.tipo || 'cliente')}</div></div>`
    + campo('mail', 'Mail', c.mail, mailBloccata ? 'readonly' : 'inputmode="email" autocapitalize="off"')
    + `<div class="due"><div>${campo('indirizzo', 'Indirizzo di fatturazione', c.via)}</div><div>${campo('citta', 'Città', c.citta)}</div></div>`
    + campo('consegna', 'Indirizzo di consegna (se diverso)', c.consegna)
    + inG.flatMap(g => g.indirizzi || []).map(x => `<p><small>${esc(x.tipo)}: ${esc(x.testo)} (in Google)</small></p>`).join('')
    + bloccoIndirizzi('Altri indirizzi', []) + area('note', 'Note', /^(cliente|fornitore)$/i.test(c.note || '') ? '' : c.note)
    + (nuovo && R.account.length ? scelta('dove', 'Salva in', ['Foglio del negozio', ...R.account.filter(a => !a.errore).map(a => a.email)], NEGOZIO) : '')
    + inG.map((g, i) => `<div class="riga"><div class="corpo"><span class="tag ok">Google</span>${esc(g.a)}<small>${esc([g.nome, g.telefono, g.mail].filter(Boolean).join(' · '))}</small></div><div class="azioni"><button type="button" data-g="${i}">Modifica lì</button></div></div>`).join('')
    + (nuovo || !puo('modifica') ? '' : '<div class="fine"><button type="button" class="piatto" id="elimina">Elimina contatto</button></div>'),
    'Salva', async ({ dove, ...d }, f_) => {
      const altri = leggiIndirizzi(f_), nome = [d.nome, d.cognome].filter(Boolean).join(' ').trim();
      // i fornitori restano nel foglio del negozio: è da lì che partono le mail
      if (dove && dove !== 'Foglio del negozio' && d.tipo !== 'fornitore') {
        const indirizzi = [d.indirizzo && { tipo: 'Fatturazione', testo: [d.indirizzo, d.citta].filter(Boolean).join(', ') }, d.consegna && { tipo: 'Consegna', testo: d.consegna }, ...altri].filter(Boolean);
        return inGoogle('contatto_salva', dove, { nome: d.nome, cognome: d.cognome, telefono: d.telefono, mail: d.mail, indirizzi, note: d.note }, 'Salvato in Google');
      }
      const ok = await fai('contatto_salva', { contatto: { ...d, ...chi } }, 'Contatto salvato');
      if (ok && altri.length) {
        const ora_ = delContatto(nome), g = (ora_.google || []).find(x => x.a === NEGOZIO) || (ora_.google || [])[0];
        if (g && g.indirizzi) await inGoogle('contatto_salva', g.a, { id: g.id, indirizzi: [...g.indirizzi, ...altri] }, 'Indirizzi aggiunti in Google');
        else if (R.account.some(a => a.email === NEGOZIO && !a.errore)) await inGoogle('contatto_salva', NEGOZIO, { nome: d.nome, cognome: d.cognome, telefono: d.telefono, mail: d.mail, indirizzi: [...indirizziDi(ora_), ...altri] }, 'Indirizzi salvati in Google');
        else avvisa('Gli altri indirizzi si salvano in Google: premi + Account nei Contatti.', true);
      }
      return ok;
    },
    form => {
      attivaIndirizzi(form);
      form.querySelectorAll('[data-g]').forEach(x => x.onclick = () => contattoGoogle(inG[x.dataset.g]));
      const b = form.querySelector('#elimina');
      if (b) b.onclick = async () => {
        if (!confirm(`Elimino «${c.nome}» dai contatti?`)) return;
        b.disabled = true;
        if (await fai('contatto_elimina', { contatto: chi }, 'Contatto eliminato')) chiudi(); else b.disabled = false;
      };
    });
}

function pratica(p = {}, avviso) {
  const nuovo = !p.id, nid = nuovo ? nuovoNid('P') : undefined;
  const colle = nuovo ? '' : [
    ...S.ordini.filter(o => o.praticaId === p.id).map(o => `<div class="riga"><div class="corpo" data-a="apri-ordine" data-id="${esc(o.id)}"><span class="tag">ordine ${esc(o.stato)}</span>${esc(o.fornitore)} ${esc(o.descrizione)}</div></div>`),
    ...S.assistenze.filter(a => a.praticaId === p.id).map(a => `<div class="riga"><div class="corpo" data-a="apri-assistenza" data-id="${esc(a.id)}"><span class="tag ambra">assistenza ${esc(a.stato)}</span>${esc(a.descrizione)}</div></div>`),
    ...S.preventivi.filter(q => q.praticaId === p.id && !['sostituito', 'archiviato'].includes(q.stato)).map(q => `<div class="riga"><div class="corpo" data-a="apri-preventivo" data-id="${esc(q.id)}"><span class="tag">preventivo ${esc(q.stato)}</span>${esc(q.titolo)}</div></div>`),
  ].join('') + `<div class="fine"><button type="button" data-a="nuovo-ordine" data-id="${esc(p.id)}">+ Ordine</button><button type="button" data-a="nuova-assistenza" data-id="${esc(p.id)}">+ Assistenza</button>${puo('preventivi') ? `<button type="button" data-a="nuovo-preventivo" data-id="${esc(p.id)}">+ Preventivo</button>` : ''}</div>`;
  modulo(nuovo ? 'Nuova pratica' : p.cliente, (avviso ? `<div class="banda">${esc(avviso)}</div>` : '') + campoCliente(p.cliente) + campo('titolo', 'Lavoro (es. cucina)', p.titolo)
    + `<div class="due"><div>${scelta('fase', 'Fase', FASI, p.fase || 'appuntamento')}</div><div>${scelta('chi', 'Chi fa la prossima azione', S.persone, p.chi || S.utente.nome)}</div></div>`
    + campo('prossima', 'Prossima azione', p.prossima, 'placeholder="es. prendere le misure"') + campo('entro', 'Entro il', p.entro, 'type="date"')
    + `<div class="due"><div>${campo('telefono', 'Telefono', delContatto(p.cliente).telefono || p.telefono, 'type="tel"')}</div><div>${campo('indirizzo', 'Indirizzo', delContatto(p.cliente).indirizzo || p.indirizzo)}</div></div>`
    + '<p id="dai-contatti" hidden><small>Questi dati vengono dai Contatti: si cambiano lì.</small></p>' + area('note', 'Note', p.note) + colle,
    'Salva', d => fai('pratica_salva', { pratica: { id: p.id, nid, ...d } }, 'Pratica salvata'),
    form => {
      const riempi = () => {
        const c = personaDi(form.elements.cliente);
        for (const k of ['telefono', 'indirizzo']) {
          const el = form.elements[k];
          if (c[k]) el.value = c[k]; else if (el.readOnly) el.value = '';
          el.readOnly = !!c[k];
        }
        form.querySelector('#dai-contatti').hidden = !(c.telefono || c.indirizzo);
      };
      form.elements.cliente.onchange = riempi;
      riempi();
    });
}

async function riduci(file) {       // foto a 1600 px per spedirle in fretta
  const img = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82).split(',')[1];
}
// miniatura con la ✕ per toglierla
const miniatura = (dati, id = '') => `<span class="mini" data-id="${esc(id)}"><img alt="foto" src="data:image/jpeg;base64,${esc(dati)}"><button type="button" aria-label="Togli la foto">✕</button></span>`;
function nuovaAssistenza(base = {}) {
  const foto = [], togli = new Set();
  const vecchie = String(base.foto || '').split(',').map(x => x.trim()).filter(Boolean);
  const nuovoIdAss = base.id || nuovoNid('A');
  modulo(base.id ? 'Modifica assistenza' : 'Nuova assistenza', campoCliente(base.cliente) + area('descrizione', 'Cosa è successo', base.descrizione, 'required placeholder="es. anta rigata, va riordinata"')
    + (vecchie.length ? '<label>Foto salvate (✕ per togliere, poi Salva)</label><div class="foto" id="salvate"><small>Carico le foto…</small></div>' : '')
    + `<label>${base.id ? 'Aggiungi foto' : 'Foto'}</label><input type="file" id="scatta" accept="image/*" multiple><div class="foto" id="nuove"></div>`
    + campoFornitore(base.fornitore, 'fornitore', '', 'Fornitore (se lo sai)'),
    'Salva', async d => {
      const id = nuovoIdAss, marca = Date.now().toString(36);
      const dati = { assistenza: { id, praticaId: base.praticaId || '', ...(base.id ? { modifica: true } : {}), ...(togli.size ? { togli: [...togli] } : {}), ...d }, file: foto.map((x, i) => ({ nome: `foto-${id}-${marca}-${i + 1}.jpg`, tipo: 'image/jpeg', dati: x })) };
      try { await coda.metti({ k: id + marca, azione: 'assistenza_salva', dati }); }   // prima sul telefono, poi spedisco
      catch (e) { return fai('assistenza_salva', dati, 'Assistenza salvata'); }
      if (!base.id && puo('invio') && navigator.onLine) daInviare = id;
      inCoda++; chiudi();
      avvisa(navigator.onLine ? 'Salvo l’assistenza…' : 'Salvata sul telefono: parte quando torna il segnale');
      disegna(); spedisciCoda();
      return false;
    },
    form => {
      form.querySelector('#scatta').onchange = async ev => {
        for (const f of [...ev.target.files].slice(0, 8 - foto.length)) {
          try { const b = await riduci(f); foto.push(b); sporco = true; form.querySelector('#nuove').insertAdjacentHTML('beforeend', miniatura(b)); }
          catch (e) { avvisa('Foto non leggibile', true); }
        }
        ev.target.value = '';
      };
      const nuove = form.querySelector('#nuove'), salvate = form.querySelector('#salvate');
      nuove.onclick = ev => {
        const m = ev.target.closest('button') && ev.target.closest('.mini');
        if (!m) return;
        foto.splice([...nuove.children].indexOf(m), 1); m.remove();
      };
      if (!salvate) return;
      salvate.onclick = ev => {
        const m = ev.target.closest('button') && ev.target.closest('.mini');
        if (m) { togli.add(m.dataset.id); sporco = true; m.remove(); }
      };
      (async () => {
        try {
          const j = await chiama('foto', { id: base.id });
          // le foto arrivano nello stesso ordine degli identificativi: se non tornano, non faccio togliere nulla
          if (!j.ok || j.file.length !== vecchie.length) throw new Error();
          salvate.innerHTML = j.file.map((x, i) => miniatura(x.dati, vecchie[i])).join('');
        } catch (e) { salvate.innerHTML = '<small>Non riesco a scaricare le foto salvate: riprova con il segnale.</small>'; }
      })();
    });
}
const oggettoMail = cliente => `Richiesta assistenza - ${cliente} - Giovannini Arredamenti`;
const testoMail = (cliente, descrizione, conFoto) => `Buongiorno,\n\nvi inviamo una richiesta di assistenza per il cliente ${cliente}:\n\n${descrizione}\n\n${conFoto ? 'In allegato le foto. ' : ''}Restiamo in attesa di un vostro riscontro.\n\nCordiali saluti,\n${S.utente.nome} - Giovannini Arredamenti`;
// se nel frattempo è partita da un altro dispositivo lo dico e mostro la scheda aggiornata
async function giaInviata(a, form) {
  try {
    const j = await chiama('dati');
    if (!j.ok) return;
    ultimo = Date.now(); ricevi(j);
    const n = trova('assistenze', a.id);
    if (n && n.stato !== a.stato && n.stato !== 'da inviare' && form.isConnected) { assistenza(n); avvisa('Questa richiesta è già stata inviata', true); }
  } catch (e) {}
}
// ultimo passaggio prima della mail: tutto in vista e modificabile
function riepilogo(a, b) {
  const cliente = b.cliente || a.cliente, descrizione = b.descrizione || a.descrizione;
  let auto = { oggetto: oggettoMail(cliente), testo: testoMail(cliente, descrizione, !!a.foto) };
  apri('Controlla prima di inviare', `<form>${campoCliente(cliente)}${area('descrizione', 'Cosa è successo', descrizione, 'required')}
    ${campoFornitore(b.fornitore, 'fornitore', 'required')}${campo('email', 'Mail del fornitore', b.email, 'type="email" required')}
    ${campo('oggetto', 'Oggetto', b.oggetto || auto.oggetto, 'required')}${area('testo', 'Testo della mail', b.testo || auto.testo, 'required style="min-height:270px"')}
    <label>Foto allegate</label><div class="foto" id="allegate"><small>${a.foto ? 'Carico le foto…' : 'Nessuna foto'}</small></div>
    <div class="fine"><button type="button" id="indietro">Indietro</button><button class="primo">Conferma e invia da info@</button></div></form>`, f => {
    const form = f.querySelector('form'), el = form.elements;
    const valori = () => Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, v.replace(/\r\n/g, '\n').trim()]));
    // oggetto e testo seguono cliente e problema, finché non li cambio a mano
    const segui = () => {
      const c = el.cliente.value.trim(), nuovo = { oggetto: oggettoMail(c), testo: testoMail(c, el.descrizione.value.trim(), !!a.foto) };
      for (const k of ['oggetto', 'testo']) if (el[k].value === auto[k]) el[k].value = nuovo[k];
      auto = nuovo;
    };
    for (const n of ['cliente', 'descrizione']) for (const t of ['input', 'change', 'blur']) el[n].addEventListener(t, segui);
    let proposta = el.email.value;
    el.fornitore.onchange = () => {
      const x = S.fornitori.find(y => norm(y.nome) === norm(el.fornitore.value)), mail = (x && x.email) || personaDi(el.fornitore).mail || '';
      if (mail || el.email.value === proposta) el.email.value = mail;
      proposta = mail;
    };
    if (a.foto) chiama('foto', { id: a.id }).then(j => { if (!j.ok) throw new Error(); f.querySelector('#allegate').innerHTML = j.file.map(x => `<img alt="foto" src="data:image/jpeg;base64,${esc(x.dati)}">`).join(''); })
      .catch(() => { const x = f.querySelector('#allegate'); if (x) x.innerHTML = '<small>Anteprima non disponibile: le foto partono lo stesso</small>'; });
    f.querySelector('#indietro').onclick = () => {
      const d = valori();
      // oggetto e testo li porto con me solo se li ho scritti io
      for (const k of ['oggetto', 'testo']) if (d[k] === auto[k]) delete d[k];
      assistenza(a, d);
    };
    if (a.stato === 'da inviare') giaInviata(a, form);
    form.onsubmit = async ev => {
      ev.preventDefault();
      const d = valori(), bt = form.querySelector('.primo');
      bt.disabled = true;
      // prima le correzioni alla scheda, poi la mail
      const corretta = d.cliente !== a.cliente || d.descrizione !== a.descrizione;
      if (corretta && !await fai('assistenza_salva', { assistenza: { id: a.id, modifica: true, cliente: d.cliente, descrizione: d.descrizione } }, '')) { bt.disabled = false; return; }
      if (await fai('assistenza_invia', { id: a.id, fornitore: d.fornitore, email: d.email, oggetto: d.oggetto, testo: d.testo, ...(a.stato === 'inviata' ? { rinvia: true } : {}) }, 'Mail inviata a ' + d.email)) chiudi();
      else { bt.disabled = false; if (a.stato === 'da inviare') giaInviata(a, form); }
    };
  });
}
function assistenza(a, bozza = {}) {
  const puoInviare = puo('invio') && a.stato === 'da inviare';
  const puoRinviare = puo('invio') && a.stato === 'inviata';
  const f0 = S.fornitori.find(f => norm(f.nome) === norm(a.fornitore));
  apri(a.cliente + ' · assistenza', `<p><span class="tag">${esc(a.stato)}</span> ${esc(a.descrizione)}<br><small>Aperta da ${esc(a.da)} il ${esc(giorno(a.creata))}${a.inviata ? ' · inviata il ' + esc(giorno(a.inviata)) + ' a ' + esc(a.email) : ''}${a.inviata && f0 && norm(f0.email) !== norm(a.email) ? '<br>Ora nei contatti: ' + esc(f0.email || 'nessuna mail') : ''}</small></p>
    <div class="foto">${a.foto ? '<button type="button" id="vedi">Vedi le foto</button>' : '<small>Nessuna foto</small>'}</div>
    ${a.stato === 'da inviare' && !puo('invio') ? `<div class="banda">Con l’utente ${esc(S.utente.nome)} non si possono inviare mail ai fornitori. <button type="button" data-a="esci">Cambia utente</button></div>` : ''}
    ${puoInviare || puoRinviare ? `<form${puoRinviare && !bozza.fornitore ? ' hidden' : ''}><h2>Mail al fornitore</h2>${campoFornitore(bozza.fornitore ?? a.fornitore, 'fornitore', 'required')}${campo('email', 'Mail del fornitore', bozza.email ?? ((f0 && f0.email) || delContatto(a.fornitore).mail || a.email), 'type="email" required')}<div class="fine"><button class="primo">${puoRinviare ? 'Controlla e rinvia' : 'Controlla e invia'}</button></div><div class="fine"><button type="button" id="salva-solo">Salva senza inviare</button></div></form>` : ''}
    ${puoRinviare && !bozza.fornitore ? '<div class="fine"><button type="button" id="cambia">Mail sbagliata? Cambia e rinvia</button></div>' : ''}
    ${delContatto(a.fornitore).telefono ? `<div class="fine"><button type="button" data-a="chiama" data-id="${esc(delContatto(a.fornitore).telefono)}">Chiama ${esc(a.fornitore)}</button></div>` : ''}
    ${puo('modifica') ? `<h2>Cosa vuoi fare?</h2><div class="fine"><button type="button" id="ritocca">Modifica / foto</button>${a.stato === 'risolta' ? `<button type="button" data-a="ass-riapri" data-id="${esc(a.id)}">Riapri</button>` : `${a.stato === 'da inviare' || a.stato === 'arrivato' ? '' : `<button type="button" data-a="ass-arrivato" data-id="${esc(a.id)}">Ricambio arrivato</button>`}<button type="button" data-a="ass-risolta" data-id="${esc(a.id)}">Risolta</button>`}<button type="button" class="piatto" data-a="ass-elimina" data-id="${esc(a.id)}">Elimina</button></div>` : ''}`, f => {
    const ritocca = f.querySelector('#ritocca');
    if (ritocca) ritocca.onclick = () => nuovaAssistenza({ id: a.id, cliente: a.cliente, descrizione: a.descrizione, fornitore: a.fornitore, praticaId: a.praticaId, foto: a.foto });
    const cambia = f.querySelector('#cambia');
    if (cambia) cambia.onclick = () => { cambia.parentElement.remove(); form.hidden = false; form.elements.email.select(); };
    const vedi = f.querySelector('#vedi');
    if (vedi) vedi.onclick = async () => {
      vedi.disabled = true;
      try { const j = await chiama('foto', { id: a.id }); if (!j.ok) throw new Error(); vedi.parentElement.innerHTML = j.file.map(x => `<img alt="foto" src="data:image/jpeg;base64,${esc(x.dati)}">`).join(''); }
      catch (e) { vedi.disabled = false; avvisa('Non riesco a scaricare le foto', true); }
    };
    const form = f.querySelector('form');
    if (form) {
      // prima di inviare rileggo dal server: può essere già partita da un altro dispositivo
      if (puoInviare) giaInviata(a, form);
      const solo = form.querySelector('#salva-solo');
      solo.onclick = async () => {
        const el = form.elements.fornitore, fornitore = el.value.trim(), email = form.elements.email.value.trim();
        if (email && !form.elements.email.checkValidity()) return avvisa('Controlla la mail del fornitore', true);
        const noto = (S.fornitori.find(y => norm(y.nome) === norm(fornitore)) || {}).email || delContatto(fornitore).mail || '';
        solo.disabled = true;
        let ok = await fai('assistenza_salva', { assistenza: { id: a.id, modifica: true, cliente: a.cliente, descrizione: a.descrizione, fornitore, email } }, 'Assistenza salvata, mail non inviata');
        // la scheda legge la mail dal fornitore: se l'ho cambiata qui va salvata anche lì
        if (ok && fornitore && email && email.toLowerCase() !== noto.toLowerCase()) ok = await fai('fornitore_salva', { nome: fornitore, email }, 'Assistenza e mail del fornitore salvate, niente inviato');
        if (ok) chiudi(); else solo.disabled = false;
      };
      // la mail segue il fornitore scelto: mai lasciare quella proposta per un altro
      let proposta = form.elements.email.value;
      form.elements.fornitore.onchange = () => {
        const el = form.elements.fornitore, x = S.fornitori.find(y => norm(y.nome) === norm(el.value)), mail = (x && x.email) || personaDi(el).mail || '';
        if (mail || form.elements.email.value === proposta) form.elements.email.value = mail;
        proposta = mail;
      };
      form.onsubmit = ev => {
        ev.preventDefault();
        riepilogo(a, { ...bozza, fornitore: form.elements.fornitore.value.trim(), email: form.elements.email.value.trim() });
      };
    }
  });
}
function ordine(o = {}) {
  const nid = o.id ? undefined : nuovoNid('O');
  const p = S.pratiche.find(x => x.id === o.praticaId) || {};
  modulo(o.id ? 'Ordine' : 'Nuovo ordine', campoCliente(o.cliente || p.cliente) + campoFornitore(o.fornitore, 'fornitore', 'required')
    + area('descrizione', 'Cosa', o.descrizione) + `<div class="due"><div>${scelta('stato', 'Stato', ['da ordinare', 'ordinato', 'arrivato', 'annullato'], o.stato || 'da ordinare')}</div><div>${campo('entro', 'Da fare / atteso entro', o.entro || isoOggi(), 'type="date" required')}</div></div>` + scelta('chi', 'Chi se ne occupa', S.persone, o.chi || S.utente.nome),
    'Salva', d => fai('ordine_salva', { ordine: { id: o.id, nid, praticaId: o.praticaId || '', ...d } }, 'Ordine salvato'));
}
// ---------- preventivi ----------
async function statoPreventivo(id, stato, messaggio) {
  return fai('preventivo_salva', { preventivo: { id, stato } }, messaggio);
}
// contatti che possono essere lo stesso cliente del file (spesso c'è solo il cognome)
function contattiSimili(nome) {
  const uguali = tuttiContatti().filter(c => norm(c.nome) === norm(nome));
  if (uguali.length) return uguali;
  const parole = norm(nome).split(' ').filter(x => x.length > 2);
  return tuttiContatti().filter(c => { const p = norm(c.nome).split(' '); return parole.some(x => p.includes(x)); });
}
async function filePdf(q) {
  const j = await chiama('foto', { id: q.id });
  if (!j.ok || !j.file.length) throw new Error('niente file');
  const byte = Uint8Array.from(atob(j.file[0].dati), c => c.charCodeAt(0));
  return new File([byte], (q.nomeFile || 'Preventivo ' + q.cliente) + '.pdf', { type: 'application/pdf' });
}
function collegaPdf(bottone, q) {
  bottone.onclick = async () => {
    bottone.disabled = true; bottone.textContent = 'Scarico il PDF…';
    let file;
    try { file = await filePdf(q); } catch (e) { bottone.disabled = false; bottone.textContent = 'Riprova il PDF'; return avvisa('Non riesco a scaricare il PDF', true); }
    const riga = document.createElement('div'); riga.className = 'fine';
    riga.innerHTML = `<a class="tasto" href="${URL.createObjectURL(file)}" download="${esc(file.name)}">Apri il PDF</a>`;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      const c = document.createElement('button'); c.type = 'button'; c.className = 'primo'; c.textContent = 'Condividi (WhatsApp…)';
      c.onclick = async () => {
        try { await navigator.share({ files: [file] }); } catch (e) { return; }
        if (q.stato === 'da inviare' && puo('modifica') && confirm('Lo segno come inviato?') && await statoPreventivo(q.id, 'inviato', 'Segnato come inviato')) chiudi();
      };
      riga.prepend(c);
    }
    bottone.replaceWith(riga);
  };
}
function schedaPreventivo(q) {
  if (!q) return;
  const vecchi = [], raccogli = id => S.preventivi.filter(x => x.sostituitoDa === id).forEach(x => { vecchi.push(x); raccogli(x.id); });
  raccogli(q.id);
  const t = (id, testo, primo) => `<button type="button" id="${id}" class="${primo ? 'primo' : ''}">${testo}</button>`;
  const modifica = puo('modifica') && q.stato !== 'sostituito';
  let azioni = '';
  if (modifica && q.stato === 'da inviare') azioni = (q.pdf && puo('invio') ? t('pinvia', 'Invia per mail', true) : '') + t('pinviato', 'Segna inviato');
  else if (modifica && q.stato === 'inviato') azioni = t('paccettato', 'Accettato', true) + t('prifiutato', 'Rifiutato') + t('pdainviare', 'Da rimandare');
  else if (modifica) azioni = t('pinviato', 'Torna a “inviato”');
  apri(q.cliente, `<p><span class="tag ${q.stato === 'accettato' ? 'ok' : q.stato === 'da inviare' ? 'ambra' : ''}">${esc(q.stato)}</span>${esc([q.titolo, q.importo && '€ ' + q.importo].filter(Boolean).join(' · '))}<br><small>${esc([q.nomeFile, q.creata && 'del ' + giorno(q.creata), q.inviato && `inviato ${giorno(q.inviato)}${q.mail ? ' a ' + q.mail : ''}`].filter(Boolean).join(' · '))}</small></p>`
    + (!q.pdf && q.stato === 'da inviare' ? '<div class="banda">Manca il PDF: salvalo con lo stesso nome nella cartella PREVENTIVI, poi tocca “Aggiorna i dati”.</div>' : '')
    + (azioni ? `<div class="fine">${azioni}</div>` : '')
    + (q.pdf ? `<div class="fine">${t('ppdf', 'PDF / WhatsApp')}</div>` : '')
    + (modifica ? `<div class="fine">${t('psost', 'Sostituisce un altro preventivo')}</div><div class="fine">${t('pmod', 'Modifica')}${t('ptogli', 'Togli dall’elenco')}</div>` : '')
    + (vecchi.length ? '<h2>Versioni sostituite</h2>' + vecchi.map(v => `<div class="riga"><div class="corpo" data-a="apri-preventivo" data-id="${esc(v.id)}">${esc(v.nomeFile || v.titolo || v.cliente)}<small>${esc([v.creata && giorno(v.creata), v.importo && '€ ' + v.importo, v.inviato && 'inviato ' + giorno(v.inviato)].filter(Boolean).join(' · '))}</small></div></div>`).join('') : ''), f => {
    const su = (id, fn) => { const b = f.querySelector('#' + id); if (b) b.onclick = fn; };
    const stato = (id, st, msg) => su(id, async () => { if (await statoPreventivo(q.id, st, msg)) chiudi(); });
    stato('pinviato', 'inviato', 'Segnato come inviato'); stato('paccettato', 'accettato', 'Accettato'); stato('prifiutato', 'rifiutato', 'Rifiutato'); stato('pdainviare', 'da inviare', 'Rimesso tra quelli da inviare');
    su('pinvia', () => inviaPreventivo(q));
    su('pmod', () => preventivo(q));
    su('psost', () => sostituisci(q));
    su('ptogli', async () => { if (confirm('Lo tolgo dall’elenco? Il file su Drive resta.') && await statoPreventivo(q.id, 'archiviato', 'Tolto dall’elenco')) chiudi(); });
    const pdf = f.querySelector('#ppdf'); if (pdf) collegaPdf(pdf, q);
  });
}
function sostituisci(q) {
  const simile = p => norm(p.cliente).split(' ').some(x => x.length > 2 && norm(q.cliente).split(' ').includes(x));
  const altri = S.preventivi.filter(p => p.id !== q.id && !['sostituito', 'archiviato'].includes(p.stato))
    .sort((a, b) => simile(b) - simile(a) || (b.creata || '').localeCompare(a.creata || ''));
  apri('Quale sostituisce?', `<p><small>${esc(q.nomeFile || q.cliente)} prende il posto di quello che scegli e torna “da inviare”.</small></p>`
    + (altri.map(p => `<div class="riga"><div class="corpo" data-v="${esc(p.id)}"><span class="tag">${esc(p.stato)}</span><b>${esc(p.cliente)}</b><small>${esc([p.nomeFile || p.titolo, p.creata && giorno(p.creata)].filter(Boolean).join(' · '))}</small></div></div>`).join('') || '<p>Non ci sono altri preventivi in elenco.</p>'), f => {
    f.querySelectorAll('[data-v]').forEach(el => el.onclick = async () => {
      const v = altri.find(p => p.id === el.dataset.v);
      if (confirm(`Sostituisco “${v.nomeFile || v.cliente}”?`) && await fai('preventivo_sostituisce', { id: q.id, vecchio: v.id }, 'Sostituito')) chiudi();
    });
  });
}
function inviaPreventivo(q) {
  if (!q || !q.pdf) return schedaPreventivo(q);
  const simili = contattiSimili(q.cliente), nuovo = `Nuovo contatto: ${q.cliente}`;
  const primo = simili.length === 1 ? simili[0] : null;
  const nomi = [...new Set([...simili.map(c => c.nome), ...tuttiContatti().map(c => c.nome)])];
  const testo = `Buongiorno,\n\nin allegato il preventivo.\nRestiamo a disposizione per qualsiasi chiarimento.\n\nCordiali saluti\n${S.utente.nome}\nGiovannini Arredamenti\nTangenziale Sud 50, Vercelli - Tel. 0161 392726`;
  apri('Invia preventivo', `<form><p><small>Allegato: ${esc((q.nomeFile || q.cliente) + '.pdf')}</small></p>`
    + `<label for="c-contatto">Contatto in rubrica</label><select id="c-contatto" name="contatto"><option value="">${esc(nuovo)}</option>${nomi.map(n => `<option value="${esc(n)}" ${primo && primo.nome === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`
    + campo('email', 'Mail del cliente', (primo && primo.mail) || q.mail || '', 'type="email" required autocomplete="off"')
    + campo('oggetto', 'Oggetto', 'Preventivo Giovannini Arredamenti', 'required') + area('testo', 'Testo', testo, 'required rows="9"')
    + '<div class="fine"><button class="primo">Invia</button></div></form>', f => {
    const form = f.querySelector('form'), el = form.elements;
    el.contatto.onchange = () => { const c = tuttiContatti().find(x => x.nome === el.contatto.value); if (c && c.mail) el.email.value = c.mail; };
    // prima di inviare rileggo dal server: può essere già partito da un altro dispositivo
    const controlla = async () => {
      try {
        const j = await chiama('dati');
        if (!j.ok) return;
        ultimo = Date.now(); ricevi(j);
        const n = trova('preventivi', q.id);
        if (n && n.stato !== 'da inviare' && form.isConnected) { schedaPreventivo(n); avvisa('Questo preventivo non è più da inviare', true); }
      } catch (e) {}
    };
    controlla();
    form.onsubmit = async ev => {
      ev.preventDefault();
      const d = Object.fromEntries(new FormData(form));
      if (!confirm(`Invio il preventivo a ${d.email}?`)) return;
      const c = S.contatti.find(x => x.nome === d.contatto);
      if (!c) d.contatto = '';   // chi è solo in Google, per il foglio del negozio è nuovo
      if (!c || norm(c.mail) !== norm(d.email)) d.rubrica = confirm(c ? `Salvo questa mail nel contatto ${c.nome}?` : `Salvo ${q.cliente} in rubrica con questa mail?`);
      const b = form.querySelector('.primo'); b.disabled = true;
      if (await fai('preventivo_invia', { id: q.id, ...d }, 'Preventivo inviato a ' + d.email)) chiudi(); else { b.disabled = false; controlla(); }
    };
  });
}
function preventivo(q = {}) {
  const nid = q.id ? undefined : nuovoNid('Q');
  const p = S.pratiche.find(x => x.id === q.praticaId) || {};
  modulo(q.id ? 'Preventivo' : 'Nuovo preventivo', campoCliente(q.cliente || p.cliente) + campo('titolo', 'Oggetto', q.titolo || p.titolo)
    + `<div class="due"><div>${campo('importo', 'Importo €', q.importo, 'inputmode="decimal"')}</div><div>${scelta('stato', 'Stato', ['da inviare', 'inviato', 'accettato', 'rifiutato'], q.stato || 'da inviare')}</div></div>`
    + campo('entro', 'Ricontattare il', q.entro, 'type="date"') + `<label>PDF già fatto ${q.pdf ? '(ce n’è già uno: sceglilo solo per sostituirlo)' : ''}</label><input type="file" id="pdf" accept="application/pdf">` + (q.pdf ? '<div class="fine"><button type="button" id="vedipdf">Scarica il PDF allegato</button></div>' : ''),
    'Salva', async (d, form) => {
      const f = form.querySelector('#pdf').files[0], file = [];
      if (f) {
        if (f.size > 8e6) { avvisa('PDF troppo grande (massimo 8 MB)', true); return false; }
        const b = await new Promise(ok => { const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1]); r.readAsDataURL(f); });
        file.push({ nome: f.name, tipo: 'application/pdf', dati: b });
      }
      return fai('preventivo_salva', { preventivo: { id: q.id, nid, praticaId: q.praticaId || '', ...d }, file }, 'Preventivo salvato');
    }, form => {
      const b = form.querySelector('#vedipdf');
      if (b) b.onclick = async () => {
        b.disabled = true;
        try {
          const j = await chiama('foto', { id: q.id });
          if (!j.ok || !j.file.length) throw new Error();
          const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(j.file[0].dati), c => c.charCodeAt(0))], { type: j.file[0].tipo }));
          b.outerHTML = `<a href="${url}" download="preventivo.pdf">Tocca qui per aprire il PDF</a>`;
        } catch (e) { b.disabled = false; avvisa('Non riesco a scaricare il PDF', true); }
      };
    });
}
function arrivo(o = {}) {
  modulo('Arrivo merce', campoCliente(o.cliente, 'Cliente') + campoFornitore(o.fornitore, 'Fornitore') + campo('NColli', 'Colli', o.colli, 'inputmode="numeric"')
    + campo('Ambiente', 'Ambiente (cucina, camera…)', o.ambiente) + campo('Riferimento', 'Riferimento', o.riferimento) + campo('Descrizione', 'Descrizione', o.descrizione) + campo('Ubicazione', 'Dove l’hai messo', o.ubicazione) + campo('Note', 'Note', o.note),
    'Registra arrivo', d => fai('merce_arrivo', { merce: d, ordineId: o.id }, 'Arrivo registrato'), dettaArrivo);
}
const CAMPI_VOCE = { cliente: 'Cliente', fornitore: 'Fornitore', colli: 'NColli', ambiente: 'Ambiente', riferimento: 'Riferimento', descrizione: 'Descrizione', ubicazione: 'Ubicazione', note: 'Note' };
function dettaArrivo(form) {
  const fine = form.querySelector('.fine'); if (!fine) return;   // sola lettura
  fine.insertAdjacentHTML('beforebegin', '<p class="sentito"><small></small></p><div class="fine"><button type="button" id="detta">🎤 Detta l’arrivo</button></div>');
  const b = form.querySelector('#detta'), ok = fine.querySelector('.primo'), dice = form.querySelector('.sentito small');
  b.onclick = () => registra(su => {
    ok.disabled = su; b.classList.toggle('registra', su); b.textContent = su ? '⏹ Ho finito' : '🎤 Detta l’arrivo';
    dice.textContent = su ? 'Ti ascolto: di’ cliente, fornitore, colli e dove l’hai messo.' : '';
  }, async audio => {
    if (!form.isConnected) return;
    ok.disabled = b.disabled = true; dice.textContent = 'Sto capendo…';
    try {
      const j = await chiama('capisci', { audio, solo: 'arrivo', contesto: contesto() });
      if (!form.isConnected) return;
      if (!j.ok) { dice.textContent = j.errore || 'Non ho capito: riprova.'; return; }
      let messi = 0;
      for (const [k, nome] of Object.entries(CAMPI_VOCE)) {
        const el = form.elements[nome], v = String((j.campi || {})[k] || '').trim();
        if (!el || !v) continue;
        el.value = v; messi++; sporco = true;
        if (el.dataset.cerca) { delete el.dataset.chiave; mostraScelto(el); }
      }
      dice.textContent = messi ? `Ho capito: «${j.testo}». Controlla e tocca Registra arrivo.` : `Ho sentito «${j.testo}», ma non ho trovato dati da inserire: riprova.`;
    } catch (e) { if (e.message !== 'accesso') dice.textContent = navigator.onLine ? 'Non riesco a capire adesso: riprova.' : 'Per la voce serve il segnale: scrivi a mano.'; }
    finally { ok.disabled = b.disabled = false; }
  }, true);
}
const rifMerce = r => ({ riga: r.riga, id: r.ID, cliente: r.Cliente });
function merce(r) {
  modulo('Merce in magazzino', campoCliente(r.Cliente, 'Cliente') + campoFornitore(r.Fornitore, 'Fornitore') + campo('NColli', 'Colli', r.NColli, 'inputmode="numeric"')
    + campo('Ambiente', 'Ambiente', r.Ambiente) + campo('Riferimento', 'Riferimento', r.Riferimento) + campo('Descrizione', 'Descrizione', r.Descrizione) + campo('Ubicazione', 'Dove si trova', r.Ubicazione) + campo('Note', 'Note', r.Note),
    'Salva', d => fai('merce_modifica', { riga: rifMerce(r), merce: d }, 'Magazzino aggiornato'));
}
const piuOre = (hm, n) => { const [h, m] = hm.split(':').map(Number); return h + n > 23 ? '23:59' : String(h + n).padStart(2, '0') + ':' + String(m).padStart(2, '0'); };
const MOTIVI = ['Appuntamento in negozio', 'Rilievo misure', 'Consegna', 'Posa', 'Assistenza', 'A casa del cliente'];
const fuoriNegozio = m => !!m && m !== MOTIVI[0];
const rigaDi = (testo, chiave) => { const r = String(testo || '').split('\n').find(x => x.startsWith(chiave + ': ')); return r ? r.slice(chiave.length + 2).trim() : ''; };
function appuntamento(e, bozzaEv = {}) {
  const conOra = e && e.inizio.length > 10, testo = e ? e.descrizione : '';
  const [cliente, telefono] = rigaDi(testo, 'Cliente').split(' · ');
  const v = e ? {
    titolo: e.titolo, data: dataDi(e.inizio), dalle: conOra ? ora(e.inizio) : '09:30', alle: conOra ? ora(e.fine) : '11:30', chi: e.chi, luogo: e.luogo,
    cliente: cliente || '', telefono: telefono || '', motivo: rigaDi(testo, 'Motivo'),
    note: testo.split('\n').filter(r => !/^(aggiunto|modificato) da |^(cliente|motivo|chi ci va): /i.test(r.trim())).join('\n'),
  } : { ...bozzaEv, data: bozzaEv.data || isoOggi(), dalle: bozzaEv.dalle || '09:30', alle: bozzaEv.alle || piuOre(bozzaEv.dalle || '09:30', bozzaEv.dalle ? 1 : 2), chi: [bozzaEv.chi || S.utente.nome], luogo: bozzaEv.luogo || bozzaEv.indirizzo || '' };
  const spunta = (n, su) => `<label class="spunta"><input type="checkbox" name="chi" value="${esc(n)}" ${su ? 'checked' : ''}> ${esc(n)}</label>`;
  const nomi = [...S.persone, ...v.chi.filter(n => n && !S.persone.includes(n))];
  modulo(e ? 'Modifica appuntamento' : 'Nuovo appuntamento',
    campoCerca('cliente', 'cliente', 'Cliente', v.cliente || '', 'data-con-nuovo')
    + campo('telefono', 'Telefono', v.telefono || '', 'type="tel"')
    + scelta('motivo', 'Motivo (facoltativo)', ['', ...MOTIVI], v.motivo || '')
    + campo('titolo', 'Titolo (cliente + cosa)', v.titolo, 'required placeholder="es. Rossi sopralluogo"') + campo('data', 'Giorno', v.data, `type="date" required min="${isoOggi()}"`)
    + `<div class="due"><div>${campo('dalle', 'Dalle', v.dalle, 'type="time" required')}</div><div>${campo('alle', 'Alle', v.alle, 'type="time" required')}</div></div>`
    + (!e && ((S.calendari || {}).personale || {}).scrive ? '<label for="c-cal">Salva in</label><select id="c-cal" name="cal"><option value="negozio">Calendario del negozio</option><option value="personale">Il mio personale (lo vedi solo tu)</option></select>' : '')
    + `<label>Chi ci va</label><div class="spunte">${nomi.map(n => spunta(n, v.chi.includes(n))).join('')}</div>`
    + '<div class="aggiungi"><input id="altra" placeholder="Altra persona" aria-label="Altra persona"><button type="button" id="piu-persona">+ Aggiungi</button></div>'
    + campo('luogo', 'Indirizzo', v.luogo, 'autocomplete="off"') + '<div class="spunte" id="suggeriti"></div>'
    + '<div id="tipo-ind" hidden><label>Salvalo nel contatto come</label><div class="spunte"><label class="spunta"><input type="radio" name="tipoInd" value="Consegna"> Consegna</label><label class="spunta"><input type="radio" name="tipoInd" value="Fatturazione"> Fatturazione</label></div></div>'
    + area('note', 'Note', v.note),
    e ? 'Salva le modifiche' : 'Metti in calendario', async (d, form) => {
      if (d.alle <= d.dalle) { avvisa('L’ora di fine è prima dell’inizio', true); return false; }
      const chi = [...form.querySelectorAll('[name=chi]:checked')].map(x => x.value);
      const el = form.elements.cliente, nome = el.value.trim(), c = nome ? personaDi(el) : {}, nuovo = !!nome && !c.chiave;
      const tel = d.telefono.trim(), luogo = d.luogo.trim();
      if (nuovo && el.dataset.chiave === 'nuovo' && delContatto(nome).chiave && !tel) { avvisa('C’è già un contatto con questo nome: scrivi il telefono per distinguerli', true); return false; }
      const daSalvare = !form.querySelector('#tipo-ind').hidden;
      if (daSalvare && !d.tipoInd) { avvisa('Scegli se l’indirizzo è di consegna o di fatturazione', true); return false; }
      for (const n of chi) {
        const x = S.agenda.find(x => (!e || x.id !== e.id) && x.inizio.length > 10 && dataDi(x.inizio) === d.data && x.chi.includes(n) && ora(x.inizio) < d.alle && ora(x.fine) > d.dalle);
        if (x && !confirm(`${n} ha già "${x.titolo}" in quell'orario. Salvo lo stesso?`)) return false;
      }
      const numero = tel || c.telefono || '', telCambiato = numeroNuovo(c, tel);
      const ok = await fai(e ? 'appuntamento_modifica' : 'appuntamento_nuovo', { evento: { titolo: d.titolo, data: d.data, dalle: d.dalle, alle: d.alle, cal: d.cal, note: d.note, luogo, motivo: d.motivo, chi, cliente: [nome, numero].filter(Boolean).join(' · '), id: e && e.id } }, e ? 'Appuntamento modificato' : 'Appuntamento in calendario');
      // poi il contatto: l'appuntamento è già salvo anche se questo non riesce
      if (ok && nome && (daSalvare || (nuovo && (el.dataset.chiave === 'nuovo' || tel)) || (!nuovo && telCambiato)))
        await salvaNelContatto(c, nome, daSalvare ? { tipo: d.tipoInd, testo: luogo } : null, tel);
      return ok;
    },
    form => {
      const el = form.elements.cliente, luogo = form.elements.luogo, titolo = form.elements.titolo, motivo = form.elements.motivo;
      const campoTel = form.elements.telefono;
      let auto = '', autoInd = '', autoTel = campoTel.value;
      // omonimi: in modifica si riprende quello con il numero scritto nell'appuntamento
      const suo = e && v.telefono && tuttiContatti().find(x => norm(x.nome) === norm(v.cliente) && cifre(x.telefono) === cifre(v.telefono));
      if (suo) el.dataset.chiave = suo.chiave;
      const aggiorna_ = proponi_ => {
        const nome = el.value.trim(), c = nome ? personaDi(el) : {}, miei = c.chiave ? indirizziDi(c) : [];
        // il numero è quello del contatto; quello scritto a mano resta
        if (!campoTel.value || campoTel.value === autoTel) campoTel.value = autoTel = c.telefono || (e && nome === v.cliente ? v.telefono : '');
        luogo.required = fuoriNegozio(motivo.value);
        form.querySelector('label[for=c-luogo]').textContent = luogo.required ? 'Indirizzo (serve)' : 'Indirizzo';
        // l'indirizzo messo da me per un altro cliente non deve restare
        if (autoInd && luogo.value === autoInd && !miei.some(x => x.testo === autoInd)) luogo.value = autoInd = '';
        if (proponi_ && !luogo.value && luogo.required && miei.length) luogo.value = autoInd = (miei.find(x => x.tipo === 'Consegna') || miei[0]).testo;
        form.querySelector('#suggeriti').innerHTML = miei.map(x => `<button type="button" data-ind="${esc(x.testo)}" class="${norm(x.testo) === norm(luogo.value) ? 'su' : ''}"><small>${esc(x.tipo)}</small> ${esc(x.testo)}</button>`).join('') + (miei.length ? '<button type="button" data-ind="">+ Altro indirizzo</button>' : '');
        form.querySelector('#tipo-ind').hidden = !nome || !luogo.value.trim() || motivo.value === MOTIVI[0] || miei.some(x => norm(x.testo) === norm(luogo.value));
        const t = [nome, motivo.value && motivo.value.toLowerCase()].filter(Boolean).join(' ');
        if (!e && (!titolo.value || titolo.value === auto)) titolo.value = auto = t;
      };
      el.addEventListener('change', () => aggiorna_(true));
      el.addEventListener('input', () => aggiorna_(false));
      el.addEventListener('blur', () => aggiorna_(true));
      motivo.onchange = () => aggiorna_(true);
      luogo.oninput = () => aggiorna_(false);
      form.querySelector('#suggeriti').onclick = ev => { const b = ev.target.closest('[data-ind]'); if (!b) return; luogo.value = b.dataset.ind; sporco = true; if (!b.dataset.ind) luogo.focus(); aggiorna_(false); };
      const altra = form.querySelector('#altra');
      const aggiungi_ = async () => {
        const n = altra.value.replace(/[,\n]/g, ' ').trim().slice(0, 40);
        if (!n) return;
        const c = [...form.querySelectorAll('[name=chi]')].find(x => norm(x.value) === norm(n));
        if (c) c.checked = true; else form.querySelector('.spunte').insertAdjacentHTML('beforeend', spunta(n, true));
        altra.value = ''; sporco = true;
        if (!c) await fai('persona_nuova', { nome: n });
      };
      form.querySelector('#piu-persona').onclick = aggiungi_;
      altra.onkeydown = ev => { if (ev.key === 'Enter') { ev.preventDefault(); aggiungi_(); } };
      aggiorna_(!e);
    });
}
function evento(e) {
  const nostro = e.cal === 'negozio' || (e.cal === 'personale' && ((S.calendari || {}).personale || {}).scrive);
  const [cliente, telScritto] = rigaDi(e.descrizione, 'Cliente').split(' · ');
  const c = cliente ? tuttiContatti().find(x => norm(x.nome) === norm(cliente) && cifre(x.telefono) === cifre(telScritto)) || delContatto(cliente) : {};
  const tel = c.telefono || telScritto || '';
  const resto = e.descrizione.replace(/<[^>]+>/g, ' ').split('\n').filter(r => !/^(cliente|chi ci va): /i.test(r)).join('\n');
  apri(e.titolo, `<p>${esc(giorno(dataDi(e.inizio)))} ${esc(ora(e.inizio))}${e.fine && e.inizio.length > 10 ? ' – ' + esc(ora(e.fine)) : ''}<br>${esc(e.chi.join(', '))}</p>`
    + (cliente || tel ? `<p><b>${esc(cliente || '')}</b><br>${tel ? esc(tel) : '<small>Nessun telefono: aggiungilo con Modifica</small>'}</p>` : '')
    + (e.luogo ? `<p>${esc(e.luogo)}</p>` : '')
    + (tel || e.luogo ? `<div class="fine">${tel ? `<button data-a="chiama" data-id="${esc(tel)}">Chiama</button>` : ''}${e.luogo ? `<button data-a="mappa" data-id="${esc(e.luogo)}">Mappa</button>` : ''}</div>` : '')
    + `<p style="white-space:pre-wrap">${esc(resto)}</p>`
    + (puo('modifica') ? nostro ? '<div class="fine"><button id="evannulla">Annulla appuntamento</button><button class="primo" id="evmodifica">Modifica</button></div>' : `<p><small>${e.cal === 'familywall' ? 'Questo appuntamento viene da FamilyWall: si modifica da lì.' : 'Questo appuntamento si modifica da Google Calendar.'}</small></p>` : ''), f => {
    const m = f.querySelector('#evmodifica'), a = f.querySelector('#evannulla');
    if (m) m.onclick = () => appuntamento(e);
    if (a) a.onclick = async () => { if (confirm(`Annullo "${e.titolo}" del ${giorno(dataDi(e.inizio))}?`) && await fai('appuntamento_annulla', { id: e.id }, 'Appuntamento annullato')) chiudi(); };
  });
}
function aiutoCalendario() {
  const c = S.calendari || {}, mio = c.personale || {};
  apri('I calendari', `<p>${mio.collegato ? `Il tuo Google Calendar è collegato${mio.scrive ? ' e puoi scriverci da qui' : ', in sola lettura'}. Lo vedi solo tu.` : 'Per vedere qui il tuo Google Calendar, condividilo con il calendario del negozio. Si fa una volta sola, da computer:'}</p>`
    + (mio.collegato ? '' : `<ol><li>Apri calendar.google.com con ${esc(S.utente.email)}</li><li>Ingranaggio → Impostazioni → a sinistra il tuo calendario</li><li>«Condiviso con» → Aggiungi persone: <b>${esc(c.condividiCon || '')}</b></li><li>Permesso: «Apportare modifiche agli eventi» → Invia</li></ol><p><small>Chi entra in Google Calendar con l’account del negozio lo vedrà. Nel gestionale lo vedi solo tu.</small></p>`));
}
function chiamataInt(v = {}) {
  const I = S.intermittenti;
  if (!puo('intermittenti')) { if (aperto()) chiudi(); return AZIONI.vai('intermittenti'); }
  if (!I) return avvisa('Intermittenti non disponibili: premi Aggiorna i dati.', true);
  const oggi = isoOggi();
  modulo('Nuova chiamata', scelta('lavoratore', 'Lavoratore', I.lavoratori, I.lavoratori[0]) + `<div class="due"><div>${campo('dal', 'Dal giorno', v.dal, `type="date" required min="${oggi}"`)}</div><div>${campo('al', 'Al (se più giorni)', v.al && v.al !== v.dal ? v.al : '', `type="date" min="${oggi}"`)}</div></div>`
    + '<p><small>Registro la chiamata e preparo il PDF. L’invio al Ministero lo confermi su Telegram, come sempre.</small></p>',
    'Registra la chiamata', d => {
      const al = d.al || d.dal;
      if (al < d.dal) { avvisa('La data finale è prima di quella iniziale', true); return false; }
      if (!confirm(`Chiamata di ${d.lavoratore}: ${d.dal === al ? giorno(d.dal) : 'dal ' + giorno(d.dal) + ' al ' + giorno(al)}. Confermi?`)) return false;
      return fai('int_nuova', { chiamata: { ...d, al } }, 'Chiamata registrata: PDF mandato su Telegram');
    });
}

function utente(u = {}) {
  const per = u.permessi || ['modifica'];
  const sp = (n, t, v) => `<label class="spunta"><input type="checkbox" name="${n}" ${v ? 'checked' : ''}>${t}</label>`;
  modulo(u.email ? u.nome : 'Nuovo utente', campo('nome', 'Nome', u.nome, 'required') + campo('email', 'Mail', u.email, `type="email" required ${u.email ? 'readonly' : ''}`)
    + scelta('ruolo', 'Ruolo', ['utente', 'admin'], u.ruolo || 'utente') + sp('attivo', 'Può entrare', u.attivo ?? true) + sp('modifica', 'Può modificare', per.includes('modifica')) + sp('invio', 'Può inviare mail ai fornitori', per.includes('invio')) + sp('preventivi', 'Vede i preventivi', per.includes('preventivi')) + sp('intermittenti', 'Gestisce gli intermittenti', per.includes('intermittenti')),
    'Salva', d => fai('utente_salva', { utente: { nome: d.nome, email: d.email, ruolo: d.ruolo, attivo: !!d.attivo, permessi: ['modifica', 'invio', 'preventivi', 'intermittenti'].filter(p => d[p]) } }, 'Utente salvato'));
}
function consegna(righe) {
  const rif = righe.map(rifMerce);
  return fai('merce_consegnata', { righe: rif }, `${righe[0].Cliente}: consegnato`, ['Annulla', () => fai('merce_riapri', { righe: rif }, 'Consegna annullata')]);
}

function scegliConsegna(titolo, l) {
  if (!l.length) return avvisa('Non trovo merce in magazzino per questo cliente.', true);
  apri(titolo, `<p>Togli la spunta a quello che non è stato consegnato.</p>${l.map(r => `<label class="spunta"><input type="checkbox" value="${r.riga}" checked>${esc([r.Cliente, r.Ambiente, r.Fornitore, r.NColli && r.NColli + ' colli'].filter(Boolean).join(' · '))}</label>`).join('')}<div class="fine"><button id="manca">Manca qualcosa</button><button class="primo" id="okcons">Consegnato</button></div>`, f => {
    f.querySelector('#okcons').onclick = async () => { const s = [...f.querySelectorAll('input:checked')].map(i => l.find(r => String(r.riga) === i.value)); if (s.length && await consegna(s)) chiudi(); };
    f.querySelector('#manca').onclick = () => nuovaAssistenza({ cliente: l[0].Cliente });
  });
}

// ---------- scrivi o parla: l'IA compila il modulo, si salva solo dopo il tocco ----------
let bozza = '', registratore = null, capendo = false;
function contesto() {
  const oggi = isoOggi(), r = (t, l) => l.length ? t + '\n' + l.join('\n') + '\n' : '';
  const nomi = [...new Set([...S.pratiche.map(p => p.cliente), ...S.magazzino.map(m => m.Cliente), ...S.contatti.map(c => c.nome)].filter(Boolean))];
  return ('Collaboratori: ' + S.persone.join(', ') + '\n'
    + r('AGENDA prossimi 14 giorni', eventiDi(oggi, piu(oggi, 14)).filter(e => e.cal !== 'personale').map(e => `${dataDi(e.inizio)} ${ora(e.inizio)} ${e.titolo} (${e.chi.join(', ')})`))
    + r('MAGAZZINO non consegnato', merceAperta().map(m => [m.Cliente, m.Fornitore, m.Ambiente, m.NColli && m.NColli + ' colli', m.Ubicazione].filter(Boolean).join(' | ')))
    + r('PRATICHE APERTE', S.pratiche.filter(p => p.fase !== 'chiuso').map(p => [p.cliente, p.titolo, p.fase, p.prossima, p.chi, p.entro].join(' | ')))
    + r('ORDINI APERTI', S.ordini.filter(ordineAperto).map(o => [o.cliente, o.fornitore, o.descrizione, o.stato, o.entro].join(' | ')))
    + r('ASSISTENZE APERTE', S.assistenze.filter(a => a.stato !== 'risolta').map(a => [a.cliente, a.descrizione, a.stato].join(' | ')))
    + 'FORNITORI: ' + S.fornitori.map(f => f.nome).join(', ') + '\nCLIENTI: ' + nomi.join(', ')).slice(0, 14000);
}
const attesa = t => { const b = $('#parla'); if (!b) return; b.classList.toggle('attesa', !!t); $('#frase').placeholder = t || 'Scrivi o detta cosa fare…'; };
async function capisci(dati) {
  if (capendo) return;
  capendo = true; attesa('Sto capendo…');
  try {
    const j = await chiama('capisci', { ...dati, contesto: contesto() });
    if (!j.ok) return avvisa(j.errore || 'Non ho capito', true);
    if (aperto() && sporco) return avvisa('Ho capito, ma stai già compilando un modulo: salva e riprova.', true);
    bozza = ''; if ($('#frase')) $('#frase').value = '';
    proponi(j);
  } catch (e) { if (e.message !== 'accesso') avvisa(navigator.onLine ? 'Non riesco a capire adesso: riprova.' : 'Serve il segnale per scrivi o parla. Usa i pulsanti.', true); }
  finally { capendo = false; attesa(''); }
}
function proponi({ azione, campi: c, testo, risposta }) {
  const uguale = (lista, v) => lista.find(x => norm(x) === norm(v)) || '';
  const persona = uguale(S.persone, c.chi);
  if (azione !== 'risposta') nota = `Ho capito: «${testo}». Controlla e conferma.`;
  if (azione === 'appuntamento') return appuntamento(null, { ...c, chi: persona });
  if (azione === 'assistenza') {
    const aperte = S.pratiche.filter(p => p.fase !== 'chiuso' && norm(p.cliente) === norm(c.cliente));
    return nuovaAssistenza({ cliente: c.cliente, descrizione: c.descrizione, fornitore: c.fornitore, praticaId: aperte.length === 1 ? aperte[0].id : '' });
  }
  if (azione === 'arrivo') return arrivo(c);
  if (azione === 'consegna') { const l = merceAperta().filter(r => c.cliente && (citato(r.Cliente, c.cliente) || citato(c.cliente, r.Cliente))); if (!l.length) nota = ''; return scegliConsegna('Consegnato: ' + (c.cliente || ''), l); }
  if (azione === 'pratica') {
    const aperte = S.pratiche.filter(p => p.fase !== 'chiuso' && norm(p.cliente) === norm(c.cliente));
    if (aperte.length === 1) { const p = aperte[0]; return pratica({ ...p, prossima: c.prossima || c.titolo || p.prossima, entro: c.entro || p.entro, chi: persona || p.chi }, 'Aggiorno la pratica che c’è già.'); }
    return pratica({ cliente: c.cliente, titolo: c.titolo, fase: uguale(FASI, c.fase) || 'appuntamento', prossima: c.prossima, chi: persona, entro: c.entro, telefono: c.telefono, indirizzo: c.indirizzo, note: c.note });
  }
  if (azione === 'ordine') return ordine({ cliente: c.cliente, fornitore: c.fornitore, descrizione: c.descrizione, stato: uguale(['da ordinare', 'ordinato'], c.stato), entro: c.entro });
  if (azione === 'intermittente') return chiamataInt(c);
  apri('Risposta', `<p><small>«${esc(testo)}»</small></p><p style="white-space:pre-wrap">${esc(risposta || 'Non ho una risposta.')}</p>`);
}
function fermaRegistrazione() { if (registratore && registratore.state === 'recording') registratore.stop(); }
// segna(true/false) mostra lo stato sul tasto che ha avviato la registrazione
async function registra(segna, finito, nelFoglio) {
  if (registratore) return fermaRegistrazione();
  if (!navigator.mediaDevices || !window.MediaRecorder) return avvisa('Questo dispositivo non permette di registrare: scrivi la frase.', true);
  let flusso;
  try { flusso = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (e) { return avvisa('Non ho il permesso di usare il microfono.', true); }
  const pezzi = [], rec = new MediaRecorder(flusso);
  rec.nelFoglio = nelFoglio; registratore = rec;
  const limite = setTimeout(fermaRegistrazione, 60000);
  rec.ondataavailable = ev => ev.data.size && pezzi.push(ev.data);
  rec.onstop = async () => {
    clearTimeout(limite); flusso.getTracks().forEach(t => t.stop()); registratore = null;
    segna(false);
    const blob = new Blob(pezzi, { type: rec.mimeType || 'audio/webm' });
    if (blob.size < 1500) return avvisa('Registrazione troppo breve.', true);
    const dati = await new Promise(ok => { const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1]); r.readAsDataURL(blob); });
    finito({ dati, tipo: blob.type });
  };
  rec.start();
  segna(true);
}
function microfono() {
  return registra(su => {
    if (su) return segnaRegistra();
    if ($('#mic')) { $('#mic').classList.remove('registra'); $('#mic').textContent = '🎤'; }
    attesa('');
  }, audio => capisci({ audio }));
}
function segnaRegistra() { if (registratore && registratore.nelFoglio) return; const m = $('#mic'); if (m) { m.classList.add('registra'); m.textContent = '⏹'; attesa('Sto ascoltando… tocca ⏹ quando hai finito'); } }
function collegaParla() {
  $('#mic').onclick = microfono;
  $('#frase').oninput = () => bozza = $('#frase').value;
  $('#parla').onsubmit = ev => { ev.preventDefault(); const t = $('#frase').value.trim(); if (t) capisci({ testo: t }); };
  if (registratore) segnaRegistra();
  if (capendo) attesa('Sto capendo…');
}

// ---------- tocchi ----------
const trova = (lista, id) => S[lista].find(x => x.id === id);
const AZIONI = {
  vai: id => { vista = id; cerca = ''; filtro = ''; scrollTo(0, 0); disegna(); if (id === 'contatti') caricaRubrica(600000); if (['agenda', 'colori'].includes(id)) leggiColori(); },
  tutto: () => { tutto = !tutto; disegna(); },
  filtro: id => { filtro = id; disegna(); },
  fase: id => { vista = 'pratiche'; filtro = id; disegna(); },
  chiudi: richiudi,
  coda: mostraCoda,
  aggiorna: async () => { await aggiorna(); avvisa(offline ? 'Senza segnale' : 'Dati aggiornati', offline); },
  esci: async () => { await contaCoda(); if (!confirm(inCoda ? `Ci sono ${inCoda} assistenze non ancora spedite: uscendo le perdi. Esco lo stesso?` : 'Esco da questo dispositivo?')) return; try { await chiama('esci'); } catch (e) {} await coda.svuota(); esciLocale(); },
  nuovo: () => apri('Nuovo', `<div class="fine" style="flex-direction:column">${[['nuova-pratica', 'Pratica'], ['nuovo-appuntamento', 'Appuntamento'], ['nuova-assistenza', 'Assistenza'], ['arrivo', 'Arrivo merce'], ['nuovo-ordine', 'Ordine'], ...(puo('intermittenti') ? [['intermittente', 'Chiamata intermittente']] : []), ...(puo('preventivi') ? [['nuovo-preventivo', 'Preventivo']] : [])].map(v => `<button data-a="${v[0]}">${v[1]}</button>`).join('')}</div>`),
  intermittente: () => chiamataInt(),
  'int-annulla': async id => { const c = S.intermittenti.chiamate.find(x => x.id === id); if (confirm(`Annullo la chiamata di ${c.lavoratore} del ${giorno(c.dal)}?`)) await fai('int_annulla', { id }, 'Chiamata annullata'); },
  'nuova-pratica': () => pratica(),
  'apri-pratica': id => pratica(trova('pratiche', id)),
  'pratica-fatto': id => { const p = trova('pratiche', id); pratica({ ...p, prossima: '', entro: '' }, `Fatto: ${p.prossima}. Qual è il passo successivo?`); },
  'nuova-assistenza': id => { const p = id ? trova('pratiche', id) : null; nuovaAssistenza(p ? { cliente: p.cliente, praticaId: p.id } : {}); },
  'apri-assistenza': id => assistenza(trova('assistenze', id)),
  'ass-invia': id => assistenza(trova('assistenze', id)),
  'contatto-nuovo': () => contatto({ tipo: filtro === 'fornitore' ? 'fornitore' : 'cliente' }),
  contatto: id => contatto(tuttiContatti().find(c => c.chiave === id) || {}),
  'google-account': () => vaiGoogle('account'),
  lettera: k => { if (cerca) return; aperte.has(k) ? aperte.delete(k) : aperte.add(k); $('#lista').innerHTML = LISTE.contatti(); },
  'google-gestisci': () => gestisciAccount(),
  'ass-arrivato': async id => { if (await fai('assistenza_stato', { id, stato: 'arrivato' }, 'Ricambio arrivato')) chiudi(); },
  'ass-risolta': async id => {
    const a = trova('assistenze', id), prima = a ? a.stato : 'da inviare';
    if (await fai('assistenza_stato', { id, stato: 'risolta' }, 'Assistenza chiusa', ['Annulla', () => fai('assistenza_stato', { id, stato: prima, entro: isoOggi() }, 'Assistenza riaperta')])) { if (aperto()) chiudi(); }
  },
  'ass-riapri': async id => {
    const a = trova('assistenze', id);
    if (await fai('assistenza_stato', { id, stato: a.inviata ? 'inviata' : 'da inviare', entro: isoOggi() }, 'Assistenza riaperta')) chiudi();
  },
  'ass-elimina': async id => {
    const a = trova('assistenze', id);
    if (!confirm(`Elimino l’assistenza di ${a.cliente} («${a.descrizione.slice(0, 60)}»)?`)) return;
    if (await fai('assistenza_elimina', { id }, 'Assistenza eliminata')) chiudi();
  },
  'merce-elimina': async id => {
    const r = S.magazzino.find(x => String(x.riga) === id);
    if (!r) return;
    const cosa = [r.Fornitore, r.Ambiente || r.Riferimento || r.Descrizione, r.NColli && r.NColli + ' colli'].filter(Boolean).join(' · ');
    if (!confirm(`Elimino dal magazzino la merce di ${r.Cliente}${cosa ? ' (' + cosa + ')' : ''}? Non si può annullare.`)) return;
    await fai('merce_elimina', { riga: rifMerce(r) }, 'Merce eliminata');
  },
  'nuovo-ordine': id => ordine({ praticaId: id || '' }),
  'apri-ordine': id => ordine(trova('ordini', id)),
  'ord-ordinato': id => ordine({ ...trova('ordini', id), stato: 'ordinato', entro: piu(isoOggi(), 14) }),
  'ord-arrivato': id => arrivo(trova('ordini', id)),
  'nuovo-preventivo': id => preventivo({ praticaId: id || '' }),
  'apri-preventivo': id => schedaPreventivo(trova('preventivi', id)),
  preventivo: id => schedaPreventivo(trova('preventivi', id)),
  'prev-invia': id => inviaPreventivo(trova('preventivi', id)),
  'prev-accettato': id => statoPreventivo(id, 'accettato', 'Accettato'),
  'prev-rifiutato': id => { if (confirm('Segno come rifiutato?')) statoPreventivo(id, 'rifiutato', 'Rifiutato'); },
  arrivo: () => arrivo(),
  'nuovo-appuntamento': () => appuntamento(null, vista === 'agenda' && calModo !== 'elenco' && calData > isoOggi() ? { data: calData } : {}),
  'cal-modo': id => { calModo = id; memoria.scrivi('calModo', id); disegna(); },
  'cal-filtro': id => { calNascosti = calNascosti.includes(id) ? calNascosti.filter(c => c !== id) : [...calNascosti, id]; memoria.scrivi('calNascosti', calNascosti); disegna(); },
  'cal-passo': id => sposta(Number(id)),
  'cal-oggi': () => { calData = isoOggi(); disegna(); },
  'cal-giorno': id => { calData = id; disegna(); },
  'cal-apri': id => { calData = id; calModo = 'giorno'; disegna(); },
  'cal-ora': id => appuntamento(null, { data: calData, dalle: id }),
  'cal-aiuto': () => aiutoCalendario(),
  colore: (c, el) => scegliColore(el.dataset.tipo, c),
  'colore-gruppo': () => nuovoGruppo(),
  'apri-merce': id => { if (puo('modifica')) merce(S.magazzino.find(r => String(r.riga) === id)); },
  'apri-utente': id => utente(S.utenti.find(u => u.email === id)),
  'apri-evento': id => evento(S.agenda.find(x => x.id === id)),
  consegnato: id => consegna([S.magazzino.find(r => String(r.riga) === id)]),
  'consegna-evento': id => { const e = S.agenda.find(x => x.id === id); scegliConsegna('Consegnato: ' + e.titolo, merceDi(e)); },
  manca: id => { const r = S.magazzino.find(x => String(x.riga) === id); nuovaAssistenza({ cliente: r.Cliente, fornitore: r.Fornitore, descrizione: [r.Ambiente, r.Descrizione].filter(Boolean).join(' ') + ': ' }); },
  rimanda: (id, el) => chiediData('Rimanda a quando?', d => fai('rimanda', { tipo: el.dataset.tipo, id, entro: d }, 'Rimandato a ' + giorno(d))),
  chiama: id => location.href = 'tel:' + id.replace(/[^+\d]/g, ''),
  scrivi: id => location.href = 'mailto:' + id,
  mappa: id => window.open('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(id), '_blank', 'noopener'),
};
document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-a]');
  if (!el || !AZIONI[el.dataset.a]) return;
  // da una finestra con modifiche non salvate se ne apre un'altra: prima chiedo
  if (el.closest('#foglio') && /^(nuov|apri|arrivo)/.test(el.dataset.a) && !lascia()) return;
  AZIONI[el.dataset.a](el.dataset.id, el);
});
document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && aperto()) richiudi(); });
addEventListener('online', () => { spedisciCoda(); aggiorna(); });
addEventListener('offline', () => { offline = true; if (S) disegna(); });
// quando si torna sulla pagina rileggo i dati, ma non più di una volta ogni 2 minuti (le esecuzioni n8n sono contate)
let ultimo = Date.now();
function rileggi() {
  if (document.hidden || Date.now() - ultimo < 120000 || !$('#foglio').hidden || registratore || capendo || occupato) return;
  ultimo = Date.now(); spedisciCoda(); aggiorna();
}
document.addEventListener('visibilitychange', rileggi);
addEventListener('focus', rileggi);   // sul PC si passa da una finestra all'altra senza nascondere la pagina

if ('serviceWorker' in navigator) {
  // quando esce una versione nuova la pagina si ricarica da sola, ma mai mentre si sta compilando
  const gia = !!navigator.serviceWorker.controller;
  let nuova = false;
  const ricarica = () => { if (nuova && !aperto() && !occupato) { nuova = false; location.reload(); } };
  navigator.serviceWorker.register('sw.js').then(r => {
    const cerca_ = () => { if (!document.hidden) { ricarica(); r.update().catch(() => {}); } };
    document.addEventListener('visibilitychange', cerca_);
    addEventListener('focus', cerca_);
  }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (gia) { nuova = true; ricarica(); } });
}
disegna();
(async () => {
  const appenaEntrato = await ritornoGoogle();
  if (token) { aggiorna(); leggiColori(); spedisciCoda(); caricaRubrica(appenaEntrato ? 0 : 6 * 3600000); }
})();
