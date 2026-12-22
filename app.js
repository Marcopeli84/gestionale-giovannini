'use strict';
const API = 'https://marcopeli.app.n8n.cloud/webhook/gestionale-api';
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
  const r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ azione, token, dati, ...extra }) });
  if (!r.ok) throw new Error('server ' + r.status);
  const j = await r.json();
  if (j.errore === 'accesso') { esciLocale(); throw new Error('accesso'); }
  return j;
}
function ricevi(j) { S = j; memoria.scrivi('stato', S); offline = false; disegna(); }

// esegue un'azione sul server; restituisce true se è andata
let occupato = false;
async function fai(azione, dati, messaggio, annulla) {
  if (occupato) return false;
  occupato = true; document.body.style.cursor = 'progress';
  try {
    const j = await chiama(azione, dati);
    if (!j.ok) { avvisa(j.errore || 'Non riuscito', true); return false; }
    ricevi(j);
    if (messaggio) avvisa(messaggio, false, annulla);
    return true;
  } catch (e) {
    if (e.message !== 'accesso') avvisa(navigator.onLine ? 'Il server non risponde: riprova fra poco.' : 'Sei senza segnale: riprova quando torna.', true);
    return false;
  } finally { occupato = false; document.body.style.cursor = ''; }
}
async function aggiorna() {
  if (!token) return;
  try { const j = await chiama('dati'); if (j.ok) ricevi(j); }
  catch (e) { if (e.message !== 'accesso') { offline = true; disegna(); } }
}
async function spedisciCoda() {
  const lista = await coda.tutte();
  inCoda = lista.length;
  for (const x of lista) {
    try {
      const j = await chiama(x.azione, x.dati);
      if (!j.ok) { avvisa('Assistenza di ' + x.dati.assistenza.cliente + ' non salvata: ' + j.errore, true); break; }
      await coda.togli(x.k); inCoda--; ricevi(j);
      avvisa('Assistenza di ' + x.dati.assistenza.cliente + ' salvata');
    } catch (e) { break; }
  }
  if (S && token) disegna();
}

// ---------- accesso ----------
function esciLocale() { token = null; S = null; memoria.scrivi('token', null); memoria.scrivi('stato', null); chiudi(); disegna(); }
function paginaAccesso(email) {
  $('#app').innerHTML = email ? `<div class="accesso"><h1>Controlla la mail</h1><p>Ho mandato un codice a <b>${esc(email)}</b> (se è un indirizzo abilitato).</p>
    <form id="f2"><label>Codice di 6 cifre</label><input id="codice" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>
    <div class="fine"><button class="primo">Entra</button></div></form><button class="piatto" id="indietro">Cambia mail</button></div>`
    : `<div class="accesso"><h1>Gestionale Giovannini</h1><p>Entra con la tua mail: niente password.</p>
    <form id="f1"><label>La tua mail</label><input id="email" type="email" autocomplete="email" required>
    <div class="fine"><button class="primo">Mandami il codice</button></div></form></div>`;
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
    await aggiorna(); spedisciCoda();
  });
  if ($('#indietro')) $('#indietro').onclick = () => paginaAccesso();
}

// ---------- cose da fare ----------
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
  for (const o of S.ordini) if (o.stato !== 'arrivato') metti(o.entro, 'ordine', o, `${o.cliente} · ${o.stato === 'da ordinare' ? 'Ordina da' : 'In arrivo da'} ${o.fornitore}`, o.descrizione, o.stato === 'da ordinare' ? ['Ordinato', 'ord-ordinato'] : ['Arrivato', 'ord-arrivato']);
  for (const q of S.preventivi) if (q.stato === 'da inviare' || q.stato === 'inviato') metti(q.entro, 'preventivo', q, `${q.cliente} · ${q.stato === 'inviato' ? 'Richiama per il preventivo' : 'Preventivo da inviare'}`, q.titolo, ['Apri', 'preventivo']);
  return out.sort((a, b) => a.quando.localeCompare(b.quando));
}
const eventiDi = (da, a) => S.agenda.filter(e => { const d = dataDi(e.inizio); return d >= da && d <= a; });
const eConsegna = e => /consegn|posa|montagg/i.test(e.titolo);
function merceDi(e) {                 // merce in magazzino di cui il titolo dell'evento cita il cliente
  const t = ' ' + norm(e.titolo).replace(/[^a-z0-9]+/g, ' ') + ' ';
  return S.magazzino.filter(r => norm(r.Stato) !== 'consegnato' && norm(r.Cliente).split(/[^a-z0-9]+/).filter(p => p.length > 2).some(p => t.includes(' ' + p + ' ')));
}

function rigaFare(x) {
  const oggi = isoOggi(), tardi = x.quando < oggi;
  return `<div class="riga ${tardi ? 'tardi' : ''}"><div class="corpo" data-a="apri-${x.tipo}" data-id="${esc(x.id)}">${tardi ? `<span class="tag rosso">${esc(giorno(x.quando))}</span>` : x.quando > oggi ? `<span class="tag">${esc(giorno(x.quando))}</span>` : ''}<b>${esc(x.testo)}</b><small>${esc(x.sotto)}</small></div>
  <div class="azioni">${x.bottone ? `<button class="primo" data-a="${x.bottone[1]}" data-id="${esc(x.id)}">${x.bottone[0]}</button>` : ''}<button class="piatto" data-a="rimanda" data-tipo="${x.tipo}" data-id="${esc(x.id)}">Rimanda</button></div></div>`;
}
function rigaEvento(e) {
  const oggi = isoOggi(), d = dataDi(e.inizio), merce = d <= oggi && eConsegna(e) ? merceDi(e) : [];
  return `<div class="riga"><div class="corpo" data-a="apri-evento" data-id="${esc(e.id)}"><span class="tag ${eConsegna(e) ? 'ambra' : ''}">${d !== oggi ? esc(giorno(d)) + ' ' : ''}${esc(ora(e.inizio) || 'tutto il giorno')}</span><b>${esc(e.titolo)}</b><small>${esc([e.chi.join(', '), e.luogo].filter(Boolean).join(' · '))}</small></div>
  <div class="azioni">${merce.length && puo('modifica') ? `<button class="primo" data-a="consegna-evento" data-id="${esc(e.id)}">Consegnato</button>` : ''}${e.luogo ? `<button data-a="mappa" data-id="${esc(e.luogo)}">Mappa</button>` : ''}</div></div>`;
}
const blocco = (titolo, righe, vuoto, extra = '') => `<section class="scheda"><h2>${titolo}</h2>${righe.join('') || `<div class="vuoto">${vuoto}</div>`}${extra}</section>`;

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
    return `<div class="testa"><h1>Ciao ${esc(S.utente.nome)} · ${esc(giorno(oggi))}</h1><button class="solo-grande legno" data-a="nuovo">+ Nuovo</button></div>
    <div class="rapide solo-piccolo"><button data-a="nuova-assistenza">📷 Assistenza</button><button data-a="nuovo-appuntamento">📅 Appuntamento</button><button data-a="arrivo">📦 Arrivo merce</button><button data-a="intermittente">👷 Intermittente</button></div>
    <div class="conta">${conta(nCons, 'consegne 7 gg', 'agenda')}${conta(nAss, 'assistenze', 'assistenze')}${conta(nArr, 'in arrivo', 'magazzino')}${conta(nPrev, 'preventivi', 'preventivi')}</div>
    <div class="colonne">${blocco(tutto ? 'Tutte le attività' : 'Da fare oggi', [...fare.filter(x => x.quando < oggi).map(rigaFare), ...ev.map(rigaEvento), ...fare.filter(x => x.quando >= oggi).map(rigaFare)], 'Niente in sospeso.', `<button class="piatto" data-a="tutto">${tutto ? 'Mostra solo oggi' : 'Mostra tutte le attività'}</button>`)}
    <div class="solo-grande">${blocco('Da fare in ufficio', ufficio, 'Niente in attesa.')}${blocco('Pratiche', fasi.map(x => `<div class="riga"><div class="corpo" data-a="fase" data-id="${x.f}">${esc(NOMI_FASE[x.f] || x.f)}</div><span class="tag">${x.n}</span></div>`), 'Nessuna pratica aperta.')}</div></div>`;
  },
  pratiche() {
    const q = norm(cerca);
    const lista = S.pratiche.filter(p => (filtro ? p.fase === filtro : p.fase !== 'chiuso') && norm(p.cliente + ' ' + p.titolo).includes(q));
    lista.sort((a, b) => FASI.indexOf(a.fase) - FASI.indexOf(b.fase) || (a.entro || '').localeCompare(b.entro || ''));
    return testa('Pratiche', 'nuova-pratica', '+ Pratica') + barra() + `<div class="filtri"><button data-a="filtro" data-id="" class="${filtro ? '' : 'su'}">Aperte</button>${FASI.map(f => `<button data-a="filtro" data-id="${f}" class="${filtro === f ? 'su' : ''}">${NOMI_FASE[f] || f}</button>`).join('')}</div>`
      + blocco(`${lista.length} pratiche`, lista.map(p => {
        const tardi = p.fase !== 'chiuso' && p.entro && p.entro < isoOggi();
        const ass = S.assistenze.some(a => a.praticaId === p.id && a.stato !== 'risolta');
        return `<div class="riga ${tardi ? 'tardi' : ''}"><div class="corpo" data-a="apri-pratica" data-id="${esc(p.id)}"><span class="tag">${esc(NOMI_FASE[p.fase] || p.fase)}</span>${ass ? '<span class="tag ambra">assistenza</span>' : ''}<b>${esc(p.cliente)}</b> ${esc(p.titolo)}<small>${p.fase === 'chiuso' ? '' : esc(`${p.prossima || 'MANCA la prossima azione'} · ${p.chi} · ${giorno(p.entro)}`)}</small></div></div>`;
      }), 'Nessuna pratica.');
  },
  agenda() {
    const oggi = isoOggi(), ev = eventiDi(oggi, piu(oggi, 45));
    const perGiorno = {};
    for (const e of ev) (perGiorno[dataDi(e.inizio)] ||= []).push(e);
    return testa('Agenda', 'nuovo-appuntamento', '+ Appuntamento') + (Object.keys(perGiorno).map(d => blocco(esc(giorno(d)), perGiorno[d].map(rigaEvento), '')).join('') || blocco('Prossimi giorni', [], 'Nessun appuntamento.'));
  },
  magazzino() {
    const q = norm(cerca), per = {};
    for (const r of S.magazzino) if (norm(r.Stato) !== 'consegnato' && norm([r.Cliente, r.Riferimento, r.Fornitore, r.Descrizione].join(' ')).includes(q)) (per[r.Cliente || 'Senza cliente'] ||= []).push(r);
    const ordini = S.ordini.filter(o => o.stato !== 'arrivato' && norm(o.cliente + ' ' + o.fornitore).includes(q));
    return testa('Magazzino', 'arrivo', '+ Arrivo merce') + barra()
      + blocco('Ordini in corso', ordini.map(o => `<div class="riga"><div class="corpo" data-a="apri-ordine" data-id="${esc(o.id)}"><span class="tag">${esc(o.stato)}</span><b>${esc(o.cliente)}</b> ${esc(o.fornitore)}<small>${esc(o.descrizione)} · ${esc(giorno(o.entro))}</small></div><div class="azioni"><button data-a="${o.stato === 'da ordinare' ? 'ord-ordinato' : 'ord-arrivato'}" data-id="${esc(o.id)}">${o.stato === 'da ordinare' ? 'Ordinato' : 'Arrivato'}</button></div></div>`), 'Nessun ordine aperto.', '<button class="piatto" data-a="nuovo-ordine">+ Ordine</button>')
      + `<div class="colonne">${Object.keys(per).sort((a, b) => a.localeCompare(b)).map(c => blocco(esc(c), per[c].map(r => `<div class="riga"><div class="corpo"><b>${esc(r.Ambiente || r.Riferimento || r.Descrizione || 'Merce')}</b><small>${esc([r.Fornitore, r.NColli && r.NColli + ' colli', r.DataArrivo && 'arrivo ' + r.DataArrivo, r.Ubicazione, r.DataConsegnaPrevista && 'consegna ' + r.DataConsegnaPrevista, r.Note].filter(Boolean).join(' · '))}</small></div>
        <div class="azioni">${puo('modifica') ? `<button class="primo" data-a="consegnato" data-id="${r.riga}">Consegnato</button><button data-a="manca" data-id="${r.riga}">Manca qualcosa</button>` : ''}</div></div>`), '')).join('') || blocco('Merce', [], 'Magazzino vuoto.')}</div>`;
  },
  assistenze() {
    const ordine = ['da inviare', 'arrivato', 'inviata', 'in arrivo', 'risolta'];
    return testa('Assistenze', 'nuova-assistenza', '+ Assistenza') + ordine.map(st => {
      const l = S.assistenze.filter(a => a.stato === st).slice(st === 'risolta' ? -10 : 0);
      return l.length ? blocco(st, l.map(a => `<div class="riga"><div class="corpo" data-a="apri-assistenza" data-id="${esc(a.id)}"><b>${esc(a.cliente)}</b> ${a.foto ? '📷' : ''}<small>${esc(a.descrizione)}${a.fornitore ? ' · ' + esc(a.fornitore) : ''}</small></div></div>`), '') : '';
    }).join('') || testa('Assistenze', 'nuova-assistenza', '+ Assistenza') + blocco('Assistenze', [], 'Nessuna assistenza.');
  },
  preventivi() {
    return testa('Preventivi', 'nuovo-preventivo', '+ Preventivo') + ['da inviare', 'inviato', 'accettato', 'rifiutato'].map(st => blocco(st, S.preventivi.filter(q => q.stato === st).map(q => `<div class="riga"><div class="corpo" data-a="apri-preventivo" data-id="${esc(q.id)}"><b>${esc(q.cliente)}</b> ${esc(q.titolo)}<small>${esc([q.importo && '€ ' + q.importo, q.entro && giorno(q.entro), q.pdf && 'PDF allegato'].filter(Boolean).join(' · '))}</small></div></div>`), 'Nessuno.')).join('');
  },
  contatti() {
    const q = norm(cerca), l = S.contatti.filter(c => norm(c.nome + ' ' + c.telefono + ' ' + c.note).includes(q));
    return `<div class="testa"><h1>Contatti</h1></div>` + barra() + blocco(`${l.length} contatti`, l.slice(0, 80).map(c => `<div class="riga"><div class="corpo"><b>${esc(c.nome)}</b><small>${esc([c.telefono, c.mail, c.indirizzo, c.note].filter(Boolean).join(' · '))}</small></div><div class="azioni">${c.telefono ? `<button data-a="chiama" data-id="${esc(c.telefono)}">Chiama</button>` : ''}${c.mail ? `<button data-a="scrivi" data-id="${esc(c.mail)}">Mail</button>` : ''}${c.indirizzo ? `<button data-a="mappa" data-id="${esc(c.indirizzo)}">Mappa</button>` : ''}</div></div>`), 'Nessun contatto.');
  },
  altro() {
    const voce = (t, a) => `<div class="riga"><div class="corpo" data-a="${a[0]}" data-id="${a[1] || ''}"><b>${t}</b></div></div>`;
    return `<div class="testa"><h1>Altro</h1></div>` + blocco('Sezioni', [voce('Assistenze', ['vai', 'assistenze']), voce('Preventivi', ['vai', 'preventivi']), voce('Contatti', ['vai', 'contatti']), voce('Intermittenti', ['intermittente']), voce('Aggiorna i dati', ['aggiorna']), voce('Esci da questo dispositivo', ['esci'])], '')
      + (S.utente.admin ? blocco('Utenti', S.utenti.map(u => `<div class="riga"><div class="corpo" data-a="apri-utente" data-id="${esc(u.email)}"><b>${esc(u.nome)}</b> <span class="tag ${u.attivo ? 'ok' : ''}">${u.attivo ? u.ruolo : 'disattivato'}</span><small>${esc(u.email)}</small></div></div>`), '', '<button class="piatto" data-a="apri-utente" data-id="">+ Utente</button>') : '');
  },
};
const testa = (t, a, b) => `<div class="testa"><h1>${t}</h1>${puo('modifica') ? `<button class="legno" data-a="${a}">${b}</button>` : ''}</div>`;
const barra = () => `<input class="cerca" id="cerca" type="search" placeholder="Cerca…" value="${esc(cerca)}">`;

const MENU_GRANDE = [['home', 'Home'], ['pratiche', 'Pratiche'], ['agenda', 'Agenda'], ['magazzino', 'Magazzino'], ['assistenze', 'Assistenze'], ['preventivi', 'Preventivi'], ['contatti', 'Contatti'], ['altro', 'Altro']];
const MENU_PICCOLO = [['home', 'Home'], ['pratiche', 'Pratiche'], ['agenda', 'Agenda'], ['magazzino', 'Magazzino'], ['altro', 'Altro']];

function disegna() {
  if (!token) return paginaAccesso();
  if (!S) { $('#app').innerHTML = `<div class="accesso">${offline ? 'Non riesco a caricare i dati. <button id="riprova">Riprova</button>' : 'Carico i dati…'}</div>`; if ($('#riprova')) $('#riprova').onclick = aggiorna; return; }
  const menu = (voci) => voci.filter(v => v[0] !== 'preventivi' || puo('preventivi')).map(([v, t]) => `<button data-a="vai" data-id="${v}" class="${vista === v ? 'su' : ''}">${t}</button>`).join('');
  const fuoco = document.activeElement && document.activeElement.id === 'cerca';
  $('#app').innerHTML = `<nav class="lato"><b>Giovannini</b>${menu(MENU_GRANDE)}</nav><main>
    ${offline ? '<div class="banda">Senza segnale: vedi gli ultimi dati scaricati. Le assistenze vengono salvate e spedite dopo.</div>' : ''}
    ${inCoda ? `<div class="banda">${inCoda === 1 ? '1 assistenza' : inCoda + ' assistenze'} sul telefono, in attesa di segnale.</div>` : ''}
    ${VISTE[vista]()}</main><nav class="giu">${menu(MENU_PICCOLO)}</nav>`;
  const c = $('#cerca');
  if (c) { c.oninput = () => { cerca = c.value; disegna(); }; if (fuoco) { c.focus(); c.setSelectionRange(c.value.length, c.value.length); } }
}

// ---------- finestre ----------
function apri(titolo, html, pronto) {
  const f = $('#foglio');
  f.innerHTML = `<div class="dentro" role="dialog" aria-label="${esc(titolo)}"><div class="titolo"><h1>${esc(titolo)}</h1><button class="piatto" data-a="chiudi">Chiudi</button></div>${html}</div>`;
  f.hidden = false;
  if (pronto) pronto(f);
}
function chiudi() { $('#foglio').hidden = true; $('#foglio').innerHTML = ''; }
const campo = (n, etichetta, val = '', extra = '') => `<label for="c-${n}">${etichetta}</label><input id="c-${n}" name="${n}" value="${esc(val)}" ${extra}>`;
const area = (n, etichetta, val = '', extra = '') => `<label for="c-${n}">${etichetta}</label><textarea id="c-${n}" name="${n}" ${extra}>${esc(val)}</textarea>`;
const scelta = (n, etichetta, voci, val) => `<label for="c-${n}">${etichetta}</label><select id="c-${n}" name="${n}">${voci.map(v => `<option value="${esc(v)}" ${v === val ? 'selected' : ''}>${esc(NOMI_FASE[v] || v || '—')}</option>`).join('')}</select>`;
function clienti() {
  const n = new Set([...S.contatti.map(c => c.nome), ...S.pratiche.map(p => p.cliente), ...S.magazzino.map(r => r.Cliente)].filter(Boolean));
  return `<datalist id="clienti">${[...n].map(x => `<option value="${esc(x)}">`).join('')}</datalist>`;
}
const campoCliente = (val, n = 'cliente') => campo(n, 'Cliente', val, 'list="clienti" required autocomplete="off"') + clienti();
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

function pratica(p = {}, nota) {
  const nuovo = !p.id;
  const colle = nuovo ? '' : [
    ...S.ordini.filter(o => o.praticaId === p.id).map(o => `<div class="riga"><div class="corpo" data-a="apri-ordine" data-id="${esc(o.id)}"><span class="tag">ordine ${esc(o.stato)}</span>${esc(o.fornitore)} ${esc(o.descrizione)}</div></div>`),
    ...S.assistenze.filter(a => a.praticaId === p.id).map(a => `<div class="riga"><div class="corpo" data-a="apri-assistenza" data-id="${esc(a.id)}"><span class="tag ambra">assistenza ${esc(a.stato)}</span>${esc(a.descrizione)}</div></div>`),
    ...S.preventivi.filter(q => q.praticaId === p.id).map(q => `<div class="riga"><div class="corpo" data-a="apri-preventivo" data-id="${esc(q.id)}"><span class="tag">preventivo ${esc(q.stato)}</span>${esc(q.titolo)}</div></div>`),
  ].join('') + `<div class="fine"><button type="button" data-a="nuovo-ordine" data-id="${esc(p.id)}">+ Ordine</button><button type="button" data-a="nuova-assistenza" data-id="${esc(p.id)}">+ Assistenza</button>${puo('preventivi') ? `<button type="button" data-a="nuovo-preventivo" data-id="${esc(p.id)}">+ Preventivo</button>` : ''}</div>`;
  modulo(nuovo ? 'Nuova pratica' : p.cliente, (nota ? `<div class="banda">${esc(nota)}</div>` : '') + campoCliente(p.cliente) + campo('titolo', 'Lavoro (es. cucina)', p.titolo)
    + `<div class="due"><div>${scelta('fase', 'Fase', FASI, p.fase || 'appuntamento')}</div><div>${scelta('chi', 'Chi fa la prossima azione', S.persone, p.chi || S.utente.nome)}</div></div>`
    + campo('prossima', 'Prossima azione', nota ? '' : p.prossima, 'placeholder="es. prendere le misure"') + campo('entro', 'Entro il', nota ? '' : p.entro, 'type="date"')
    + `<div class="due"><div>${campo('telefono', 'Telefono', p.telefono, 'type="tel"')}</div><div>${campo('indirizzo', 'Indirizzo', p.indirizzo)}</div></div>` + area('note', 'Note', p.note) + colle,
    'Salva', d => fai('pratica_salva', { pratica: { id: p.id, ...d } }, 'Pratica salvata'),
    form => { form.elements.cliente.onchange = () => { const c = S.contatti.find(x => x.nome === form.elements.cliente.value); if (c) { form.elements.telefono.value ||= c.telefono; form.elements.indirizzo.value ||= c.indirizzo; } }; });
}

async function riduci(file) {       // foto a 1600 px per spedirle in fretta
  const img = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82).split(',')[1];
}
function nuovaAssistenza(base = {}) {
  const foto = [];
  modulo('Nuova assistenza', campoCliente(base.cliente) + area('descrizione', 'Cosa è successo', base.descrizione, 'required placeholder="es. anta rigata, va riordinata"')
    + `<label>Foto</label><input type="file" id="scatta" accept="image/*" multiple><div class="foto"></div>`
    + campo('fornitore', 'Fornitore (se lo sai)', base.fornitore, 'list="forn"') + `<datalist id="forn">${S.fornitori.map(f => `<option value="${esc(f.nome)}">`).join('')}</datalist>`,
    'Salva', async d => {
      const id = 'A' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const dati = { assistenza: { id, praticaId: base.praticaId || '', ...d }, file: foto.map((x, i) => ({ nome: `foto-${id}-${i + 1}.jpg`, tipo: 'image/jpeg', dati: x })) };
      await coda.metti({ k: id, azione: 'assistenza_salva', dati });   // prima sul telefono, poi spedisco
      inCoda++; chiudi();
      avvisa(navigator.onLine ? 'Salvo l’assistenza…' : 'Salvata sul telefono: parte quando torna il segnale');
      disegna(); spedisciCoda();
      return false;
    },
    form => {
      form.querySelector('#scatta').onchange = async ev => {
        for (const f of [...ev.target.files].slice(0, 8 - foto.length)) {
          try { const b = await riduci(f); foto.push(b); form.querySelector('.foto').insertAdjacentHTML('beforeend', `<img alt="" src="data:image/jpeg;base64,${b}">`); }
          catch (e) { avvisa('Foto non leggibile', true); }
        }
        ev.target.value = '';
      };
    });
}
function assistenza(a) {
  const puoInviare = puo('invio') && a.stato === 'da inviare';
  const f0 = S.fornitori.find(f => norm(f.nome) === norm(a.fornitore));
  const testo = `Buongiorno,\n\nsegnaliamo un problema sull'ordine per il cliente ${a.cliente}:\n\n${a.descrizione}\n\nIn allegato le foto. Potete farci sapere come procedere e i tempi per il ricambio?\n\nGrazie,\n${S.utente.nome} - Giovannini Arredamenti`;
  apri(a.cliente + ' · assistenza', `<p><span class="tag">${esc(a.stato)}</span> ${esc(a.descrizione)}<br><small>Aperta da ${esc(a.da)} il ${esc(giorno(a.creata))}${a.inviata ? ' · inviata il ' + esc(giorno(a.inviata)) + ' a ' + esc(a.email) : ''}</small></p>
    <div class="foto">${a.foto ? '<button type="button" id="vedi">Vedi le foto</button>' : '<small>Nessuna foto</small>'}</div>
    ${puoInviare ? `<form><h2>Mail al fornitore</h2>${campo('fornitore', 'Fornitore', a.fornitore, 'list="forn" required')}<datalist id="forn">${S.fornitori.map(f => `<option value="${esc(f.nome)}">`).join('')}</datalist>${campo('email', 'Mail del fornitore', a.email || (f0 || {}).email, 'type="email" required')}${campo('oggetto', 'Oggetto', `Richiesta assistenza - ${a.cliente} - Giovannini Arredamenti`)}${area('testo', 'Testo', testo, 'style="min-height:190px"')}<div class="fine"><button class="primo">Invia la mail da info@</button></div></form>` : ''}
    ${puo('modifica') && a.stato !== 'risolta' ? `<div class="fine">${a.stato === 'da inviare' ? '' : '<button data-a="ass-arrivato" data-id="' + esc(a.id) + '">Ricambio arrivato</button>'}<button data-a="ass-risolta" data-id="${esc(a.id)}">Risolta</button></div>` : ''}`, f => {
    const vedi = f.querySelector('#vedi');
    if (vedi) vedi.onclick = async () => {
      vedi.disabled = true;
      try { const j = await chiama('foto', { id: a.id }); if (!j.ok) throw new Error(); vedi.parentElement.innerHTML = j.file.map(x => `<img alt="foto" src="data:image/jpeg;base64,${esc(x.dati)}">`).join(''); }
      catch (e) { vedi.disabled = false; avvisa('Non riesco a scaricare le foto', true); }
    };
    const form = f.querySelector('form');
    if (form) {
      form.elements.fornitore.onchange = () => { const x = S.fornitori.find(y => norm(y.nome) === norm(form.elements.fornitore.value)); if (x && x.email) form.elements.email.value = x.email; };
      form.onsubmit = async ev => {
        ev.preventDefault();
        const d = Object.fromEntries(new FormData(form));
        if (!confirm(`Invio la mail a ${d.email}?`)) return;
        const b = form.querySelector('.primo'); b.disabled = true;
        if (await fai('assistenza_invia', { id: a.id, ...d }, 'Mail inviata a ' + d.email)) chiudi(); else b.disabled = false;
      };
    }
  });
}
function ordine(o = {}) {
  const p = S.pratiche.find(x => x.id === o.praticaId) || {};
  modulo(o.id ? 'Ordine' : 'Nuovo ordine', campoCliente(o.cliente || p.cliente) + campo('fornitore', 'Fornitore', o.fornitore, 'required list="forn"') + `<datalist id="forn">${S.fornitori.map(f => `<option value="${esc(f.nome)}">`).join('')}</datalist>`
    + area('descrizione', 'Cosa', o.descrizione) + `<div class="due"><div>${scelta('stato', 'Stato', ['da ordinare', 'ordinato', 'arrivato'], o.stato || 'da ordinare')}</div><div>${campo('entro', 'Da fare / atteso entro', o.entro || isoOggi(), 'type="date" required')}</div></div>` + scelta('chi', 'Chi se ne occupa', S.persone, o.chi || S.utente.nome),
    'Salva', d => fai('ordine_salva', { ordine: { id: o.id, praticaId: o.praticaId || '', ...d } }, 'Ordine salvato'));
}
function preventivo(q = {}) {
  const p = S.pratiche.find(x => x.id === q.praticaId) || {};
  modulo(q.id ? 'Preventivo' : 'Nuovo preventivo', campoCliente(q.cliente || p.cliente) + campo('titolo', 'Oggetto', q.titolo || p.titolo)
    + `<div class="due"><div>${campo('importo', 'Importo €', q.importo, 'inputmode="decimal"')}</div><div>${scelta('stato', 'Stato', ['da inviare', 'inviato', 'accettato', 'rifiutato'], q.stato || 'da inviare')}</div></div>`
    + campo('entro', 'Ricontattare il', q.entro, 'type="date"') + `<label>PDF già fatto ${q.pdf ? '(ce n’è già uno: sceglilo solo per sostituirlo)' : ''}</label><input type="file" id="pdf" accept="application/pdf">`,
    'Salva', async (d, form) => {
      const f = form.querySelector('#pdf').files[0], file = [];
      if (f) {
        if (f.size > 8e6) { avvisa('PDF troppo grande (massimo 8 MB)', true); return false; }
        const b = await new Promise(ok => { const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1]); r.readAsDataURL(f); });
        file.push({ nome: f.name, tipo: 'application/pdf', dati: b });
      }
      return fai('preventivo_salva', { preventivo: { id: q.id, praticaId: q.praticaId || '', ...d }, file }, 'Preventivo salvato');
    });
}
function arrivo(o) {
  modulo('Arrivo merce', campoCliente(o && o.cliente, 'Cliente') + `<div class="due"><div>${campo('Fornitore', 'Fornitore', o && o.fornitore)}</div><div>${campo('NColli', 'Colli', '', 'inputmode="numeric"')}</div></div>`
    + campo('Ambiente', 'Ambiente (cucina, camera…)') + campo('Riferimento', 'Riferimento') + campo('Descrizione', 'Descrizione', o && o.descrizione) + campo('Ubicazione', 'Dove l’hai messo') + campo('Note', 'Note'),
    'Registra arrivo', d => fai('merce_arrivo', { merce: d, ordineId: o && o.id }, 'Arrivo registrato'));
}
function appuntamento() {
  modulo('Nuovo appuntamento', campo('titolo', 'Titolo (cliente + cosa)', '', 'required placeholder="es. Rossi sopralluogo"') + campo('data', 'Giorno', isoOggi(), `type="date" required min="${isoOggi()}"`)
    + `<div class="due"><div>${campo('dalle', 'Dalle', '09:30', 'type="time" required')}</div><div>${campo('alle', 'Alle', '11:30', 'type="time" required')}</div></div>`
    + scelta('chi', 'Chi ci va', S.persone, S.utente.nome) + campo('luogo', 'Indirizzo') + area('note', 'Note'),
    'Metti in calendario', d => {
      const sovr = S.agenda.filter(e => dataDi(e.inizio) === d.data && e.chi.includes(d.chi) && ora(e.inizio) < d.alle && ora(e.fine) > d.dalle);
      if (sovr.length && !confirm(`${d.chi} ha già "${sovr[0].titolo}" in quell'orario. Salvo lo stesso?`)) return false;
      return fai('appuntamento_nuovo', { evento: d }, 'Appuntamento in calendario');
    });
}
function utente(u = {}) {
  const per = u.permessi || ['modifica'];
  const sp = (n, t, v) => `<label class="spunta"><input type="checkbox" name="${n}" ${v ? 'checked' : ''}>${t}</label>`;
  modulo(u.email ? u.nome : 'Nuovo utente', campo('nome', 'Nome', u.nome, 'required') + campo('email', 'Mail', u.email, `type="email" required ${u.email ? 'readonly' : ''}`)
    + scelta('ruolo', 'Ruolo', ['utente', 'admin'], u.ruolo || 'utente') + sp('attivo', 'Può entrare', u.attivo ?? true) + sp('modifica', 'Può modificare', per.includes('modifica')) + sp('invio', 'Può inviare mail ai fornitori', per.includes('invio')) + sp('preventivi', 'Vede i preventivi', per.includes('preventivi')),
    'Salva', d => fai('utente_salva', { utente: { nome: d.nome, email: d.email, ruolo: d.ruolo, attivo: !!d.attivo, permessi: ['modifica', 'invio', 'preventivi'].filter(p => d[p]) } }, 'Utente salvato'));
}
function consegna(righe) {
  const rif = righe.map(r => ({ riga: r.riga, id: r.ID }));
  return fai('merce_consegnata', { righe: rif }, `${righe[0].Cliente}: consegnato`, ['Annulla', () => fai('merce_riapri', { righe: rif }, 'Consegna annullata')]);
}

// ---------- tocchi ----------
const trova = (lista, id) => S[lista].find(x => x.id === id);
const AZIONI = {
  vai: id => { vista = id; cerca = ''; filtro = ''; scrollTo(0, 0); disegna(); },
  tutto: () => { tutto = !tutto; disegna(); },
  filtro: id => { filtro = id; disegna(); },
  fase: id => { vista = 'pratiche'; filtro = id; disegna(); },
  chiudi,
  aggiorna: async () => { await aggiorna(); avvisa(offline ? 'Senza segnale' : 'Dati aggiornati', offline); },
  esci: async () => { if (!confirm('Esco da questo dispositivo?')) return; try { await chiama('esci'); } catch (e) {} await coda.svuota(); esciLocale(); },
  nuovo: () => apri('Nuovo', `<div class="fine" style="flex-direction:column">${[['nuova-pratica', 'Pratica'], ['nuovo-appuntamento', 'Appuntamento'], ['nuova-assistenza', 'Assistenza'], ['arrivo', 'Arrivo merce'], ['nuovo-ordine', 'Ordine'], ...(puo('preventivi') ? [['nuovo-preventivo', 'Preventivo']] : [])].map(v => `<button data-a="${v[0]}">${v[1]}</button>`).join('')}</div>`),
  intermittente: () => apri('Intermittenti', '<p>Questa sezione arriva nel prossimo passo. Per ora usa il bot Telegram come sempre.</p>'),
  'nuova-pratica': () => pratica(),
  'apri-pratica': id => pratica(trova('pratiche', id)),
  'pratica-fatto': id => { const p = trova('pratiche', id); pratica(p, `Fatto: ${p.prossima}. Qual è il passo successivo?`); },
  'nuova-assistenza': id => { const p = id ? trova('pratiche', id) : null; nuovaAssistenza(p ? { cliente: p.cliente, praticaId: p.id } : {}); },
  'apri-assistenza': id => assistenza(trova('assistenze', id)),
  'ass-invia': id => assistenza(trova('assistenze', id)),
  'ass-arrivato': async id => { if (await fai('assistenza_stato', { id, stato: 'arrivato' }, 'Ricambio arrivato')) chiudi(); },
  'ass-risolta': async id => { if (await fai('assistenza_stato', { id, stato: 'risolta' }, 'Assistenza chiusa')) chiudi(); },
  'nuovo-ordine': id => ordine({ praticaId: id || '' }),
  'apri-ordine': id => ordine(trova('ordini', id)),
  'ord-ordinato': id => ordine({ ...trova('ordini', id), stato: 'ordinato', entro: piu(isoOggi(), 14) }),
  'ord-arrivato': id => arrivo(trova('ordini', id)),
  'nuovo-preventivo': id => preventivo({ praticaId: id || '' }),
  'apri-preventivo': id => preventivo(trova('preventivi', id)),
  preventivo: id => preventivo(trova('preventivi', id)),
  arrivo: () => arrivo(),
  'nuovo-appuntamento': appuntamento,
  'apri-utente': id => utente(S.utenti.find(u => u.email === id)),
  'apri-evento': id => { const e = S.agenda.find(x => x.id === id); apri(e.titolo, `<p>${esc(giorno(dataDi(e.inizio)))} ${esc(ora(e.inizio))}${e.fine ? ' – ' + esc(ora(e.fine)) : ''}<br>${esc(e.chi.join(', '))}<br>${esc(e.luogo)}</p><p style="white-space:pre-wrap">${esc(e.descrizione.replace(/<[^>]+>/g, ' '))}</p>`); },
  consegnato: id => consegna([S.magazzino.find(r => String(r.riga) === id)]),
  'consegna-evento': id => {
    const e = S.agenda.find(x => x.id === id), l = merceDi(e);
    apri('Consegnato: ' + e.titolo, `<p>Togli la spunta a quello che non è stato consegnato.</p>${l.map(r => `<label class="spunta"><input type="checkbox" value="${r.riga}" checked>${esc([r.Cliente, r.Ambiente, r.Fornitore, r.NColli && r.NColli + ' colli'].filter(Boolean).join(' · '))}</label>`).join('')}<div class="fine"><button id="manca">Manca qualcosa</button><button class="primo" id="okcons">Consegnato</button></div>`, f => {
      f.querySelector('#okcons').onclick = async () => { const s = [...f.querySelectorAll('input:checked')].map(i => l.find(r => String(r.riga) === i.value)); if (s.length && await consegna(s)) chiudi(); };
      f.querySelector('#manca').onclick = () => nuovaAssistenza({ cliente: l[0].Cliente });
    });
  },
  manca: id => { const r = S.magazzino.find(x => String(x.riga) === id); nuovaAssistenza({ cliente: r.Cliente, fornitore: r.Fornitore, descrizione: [r.Ambiente, r.Descrizione].filter(Boolean).join(' ') + ': ' }); },
  rimanda: (id, el) => chiediData('Rimanda a quando?', d => fai('rimanda', { tipo: el.dataset.tipo, id, entro: d }, 'Rimandato a ' + giorno(d))),
  chiama: id => location.href = 'tel:' + id.replace(/[^+\d]/g, ''),
  scrivi: id => location.href = 'mailto:' + id,
  mappa: id => window.open('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(id), '_blank', 'noopener'),
};
document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-a]');
  if (el) AZIONI[el.dataset.a](el.dataset.id, el);
});
document.addEventListener('keydown', ev => { if (ev.key === 'Escape') chiudi(); });
addEventListener('online', () => { spedisciCoda(); aggiorna(); });
addEventListener('offline', () => { offline = true; if (S) disegna(); });
// quando si riapre l'app: aggiorno, ma non più di una volta ogni 5 minuti (le esecuzioni n8n sono contate)
let ultimo = Date.now();
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - ultimo > 300000 && $('#foglio').hidden) { ultimo = Date.now(); spedisciCoda(); aggiorna(); } });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
disegna();
if (token) { aggiorna(); spedisciCoda(); }
