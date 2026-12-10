'use strict';

/* «Canta e verifica»: il telefono ascolta chi canta (con gli auricolari) e confronta
   la voce con le note della sua parte, nel punto della base in cui ci si trova.
   Tutto avviene sul telefono: la voce non viene registrata né inviata. */

/* Per ora la funzione si vede solo a chi la sta provando: basta aprire una volta l'app con
   …/coro-prove/?prova (il telefono se lo ricorda). Con …/coro-prove/?normale si nasconde di nuovo.
   Quando sarà per tutti, basta mettere PER_TUTTI = true. */
const PER_TUTTI = false;
(() => {
  try {
    const q = new URLSearchParams(location.search);
    if (q.has('prova')) localStorage.setItem('coro.prova', 'true');
    if (q.has('normale')) localStorage.removeItem('coro.prova');
  } catch { /* memoria non disponibile */ }
})();

function verificaVisibile() {
  try { return PER_TUTTI || localStorage.getItem('coro.prova') === 'true'; } catch { return PER_TUTTI; }
}

const verifica = {
  attiva: false,
  ctx: null, stream: null, analyser: null, buf: null,
  campioni: [],        // ultimi campioni di voce: {t, midi, cents} (t = tempo della base)
  risultati: {},       // indice nota → {voce: [cents…]}
  chiave: '',          // voce|file|strofa: se cambia, i risultati ripartono da zero
  ultimoCalcolo: 0,
  tela: null, etichetta: null, pannello: null,
  note: null,          // note.json del brano
  fineMostrata: false,
};

// secondi: la voce arriva un poco dopo la base (orecchio + microfono). Con le cuffie Bluetooth
// il suono arriva in ritardo: si aggiunge il ritardo d'uscita che il telefono dichiara.
const RITARDO_BASE = 0.12;
function ritardo() {
  const extra = (verifica.ctx?.outputLatency || 0) + (verifica.ctx?.baseLatency || 0);
  return Math.min(0.6, RITARDO_BASE + extra + (verifica.cuffieBT ? 0.1 : 0));
}
const BLUETOOTH = /bluetooth|\bbt\b|hands-?free|airpods|buds/i;
// tolleranza in centesimi di semitono, scelta nelle impostazioni: [intonata entro, quasi entro]
const SOGLIE = { larga: [80, 150], media: [50, 100], stretta: [30, 60] };
const soglie = () => SOGLIE[pref.get('tolleranza', 'media')] || SOGLIE.media;
const GAMME = { soprano: [170, 1100], contralto: [130, 900], tenore: [85, 600], basso: [60, 450] };

/* ---------- Note della parte, con i tempi della registrazione che suona ---------- */

async function caricaNote(brano) {
  if (!brano.note) return null;
  if (verifica.note?.brano === brano.id) return verifica.note.dati;
  try {
    const dati = JSON.parse(await leggiTesto(percorso(brano, brano.note)));
    verifica.note = { brano: brano.id, dati };
    return dati;
  } catch { return null; }
}

/* [{inizio, fine, midi, frase}] in secondi della base che sta suonando. */
function noteCorrenti() {
  const dati = verifica.note?.dati, tempi = tempiCorrenti();
  const perVoce = dati?.[st.voce];
  if (!perVoce || !tempi) return [];
  const elenco = perVoce[String((st.strofa ?? 0) + 1)] || perVoce['1'];
  const tpf = (dati.battute_per_frase || 2) * (dati.tempi_per_battuta || 4);
  const frasi = tempi.length - 1;
  const aTempo = b => {
    const k = Math.min(frasi - 1, Math.max(0, Math.floor(b / tpf)));
    return tempi[k] + (b - k * tpf) / tpf * (tempi[k + 1] - tempi[k]);
  };
  return elenco.map(([b, d, midi, frase]) => ({
    inizio: aTempo(b), fine: aTempo(Math.min(b + d, frasi * tpf) - 1e-6), midi, frase: Math.min(frase, frasi - 1),
  }));
}

/* ---------- Riconoscimento dell'altezza (algoritmo YIN) ---------- */

function altezza(buf, sr, fmin, fmax) {
  const W = 1024;
  let energia = 0;
  for (let i = 0; i < W; i++) energia += buf[i] * buf[i];
  if (Math.sqrt(energia / W) < 0.008) return null;           // silenzio
  const tauMin = Math.max(2, Math.floor(sr / fmax));
  const tauMax = Math.min(Math.floor(sr / fmin), buf.length - W - 2);
  const d = new Float32Array(tauMax + 2);
  for (let tau = 1; tau <= tauMax + 1; tau++) {
    let s = 0;
    for (let i = 0; i < W; i++) { const x = buf[i] - buf[i + tau]; s += x * x; }
    d[tau] = s;
  }
  let somma = 0;
  d[0] = 1;
  for (let tau = 1; tau <= tauMax + 1; tau++) { somma += d[tau]; d[tau] = d[tau] * tau / (somma || 1); }
  let tau = -1;
  for (let t = tauMin; t <= tauMax; t++) {
    if (d[t] < 0.15) { while (t + 1 <= tauMax && d[t + 1] < d[t]) t++; tau = t; break; }
  }
  if (tau < 0) return null;
  const a = d[tau - 1], b = d[tau], c = d[tau + 1];
  const spostamento = (a - c) / (2 * (a - 2 * b + c) || 1);
  return sr / (tau + (Math.abs(spostamento) < 1 ? spostamento : 0));
}

const midiDa = f => 69 + 12 * Math.log2(f / 440);

/* Differenza in centesimi, perdonando l'ottava (chi canta la parte un'ottava sopra o sotto). */
function scarto(midiVoce, midiNota) {
  let c = (midiVoce - midiNota) * 100;
  c -= 1200 * Math.round(c / 1200);
  return c;
}

/* ---------- Avvio e arresto del microfono ---------- */

const VINCOLI = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/* Con le cuffie Bluetooth, se si usa il loro microfono il telefono le mette «in chiamata»
   e la musica non si sente più. Per questo si preferisce il microfono del telefono. */
async function apriMicrofono() {
  const scelto = pref.get('microfono', '');
  let stream = await navigator.mediaDevices.getUserMedia({
    audio: scelto ? { ...VINCOLI, deviceId: { ideal: scelto } } : VINCOLI,
  });
  try {
    const ingressi = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    verifica.ingressi = ingressi;
    verifica.cuffieBT = ingressi.some(d => BLUETOOTH.test(d.label));
    const traccia = stream.getAudioTracks()[0];
    if (!scelto && traccia && BLUETOOTH.test(traccia.label)) {
      const interno = ingressi.find(d => d.deviceId && d.deviceId !== 'default' && !BLUETOOTH.test(d.label));
      if (interno) {
        stream.getTracks().forEach(t => t.stop());
        stream = await navigator.mediaDevices.getUserMedia({ audio: { ...VINCOLI, deviceId: { exact: interno.deviceId } } });
      }
    }
  } catch { /* si tiene il microfono predefinito */ }
  return stream;
}

function collegaMicrofono() {
  const sorgente = verifica.ctx.createMediaStreamSource(verifica.stream);
  verifica.analyser = verifica.ctx.createAnalyser();
  verifica.analyser.fftSize = 2048;
  sorgente.connect(verifica.analyser);               // non va agli altoparlanti: niente eco
  verifica.buf = new Float32Array(verifica.analyser.fftSize);
}

async function cambiaMicrofono(id) {
  pref.set('microfono', id);
  verifica.stream?.getTracks().forEach(t => t.stop());
  try {
    verifica.stream = await apriMicrofono();
    collegaMicrofono();
  } catch { mostraAvviso('Non riesco ad aprire quel microfono. Prova con un altro.'); }
}

async function attivaVerifica() {
  if (verifica.attiva) return disattivaVerifica();
  try {
    verifica.stream = await apriMicrofono();
  } catch {
    mostraAvviso('Senza il permesso di usare il microfono non posso ascoltarti. ' +
      'Puoi darlo nelle impostazioni del browser, alla voce Microfono.');
    return;
  }
  verifica.ctx = new (window.AudioContext || window.webkitAudioContext)();
  collegaMicrofono();
  verifica.attiva = true;
  await caricaNote(st.brano);
  if (st.versione !== 'suonata' && fileVersione(st.voce, 'suonata')) cambiaVersione('suonata');
  azzeraRisultati();
  if (!pref.get('avvisoAuricolari', false)) {
    mostraAvviso('Metti gli auricolari: con l\'altoparlante il telefono sentirebbe il pianoforte invece della tua voce. ' +
      'Vanno meglio quelli col filo. Con le cuffie Bluetooth uso il microfono del telefono: tienilo vicino. ' +
      'Poi tocca ▶ e canta la tua parte.', true);
    pref.set('avvisoAuricolari', true);
  }
  aggiornaTastoVerifica();
  inserisciTela();
  requestAnimationFrame(cicloVerifica);
}

function disattivaVerifica() {
  verifica.attiva = false;
  verifica.stream?.getTracks().forEach(t => t.stop());
  verifica.ctx?.close().catch(() => {});
  verifica.stream = verifica.ctx = verifica.analyser = null;
  verifica.tela?.parentElement?.remove();
  verifica.tela = null;
  chiudiPannello();
  aggiornaTastoVerifica();
}

function aggiornaTastoVerifica() {
  const b = $('#tasto-verifica');
  if (!b) return;
  b.setAttribute('aria-pressed', String(verifica.attiva));
  b.textContent = verifica.attiva ? '🎤 Smetti di verificare' : '🎤 Canta e verifica';
}

function tastoVerifica(brano) {
  if (!brano.note || !navigator.mediaDevices?.getUserMedia || !verificaVisibile()) return null;
  return h('button', { id: 'tasto-verifica', class: 'tasto-verifica', 'aria-pressed': String(verifica.attiva),
    onclick: attivaVerifica }, verifica.attiva ? '🎤 Smetti di verificare' : '🎤 Canta e verifica');
}

/* La barra del lettore viene ridisegnata cambiando voce: la striscia va rimessa. */
function inserisciTela() {
  if (!verifica.attiva || !barra) return;
  if (barra.querySelector('.striscia')) return;
  verifica.tela = h('canvas', { class: 'tela-verifica', 'aria-hidden': 'true' });
  verifica.etichetta = h('div', { class: 'etichetta-verifica' });
  const ingressi = (verifica.ingressi || []).filter(d => d.deviceId && d.label);
  const attuale = verifica.stream?.getAudioTracks()[0]?.getSettings?.().deviceId || pref.get('microfono', '');
  const scelta = ingressi.length > 1 ? h('select', {
    class: 'scelta-microfono', 'aria-label': 'Microfono',
    onchange: e => cambiaMicrofono(e.target.value),
  }, ingressi.map(d => {
    const o = h('option', { value: d.deviceId }, '🎤 ' + nomeMicrofono(d.label));
    if (d.deviceId === attuale) o.selected = true;
    return o;
  })) : null;
  barra.querySelector('.dentro').prepend(h('div', { class: 'striscia' }, verifica.tela, verifica.etichetta, scelta));
}

function nomeMicrofono(etichetta) {
  if (BLUETOOTH.test(etichetta)) return 'delle cuffie Bluetooth';
  if (/speakerphone|vivavoce/i.test(etichetta)) return 'del telefono (vivavoce)';
  if (/earpiece|auricolare/i.test(etichetta)) return 'del telefono';
  if (/default|predefinito/i.test(etichetta)) return 'predefinito';
  if (/headset|wired|cuffie/i.test(etichetta)) return 'delle cuffie a filo';
  return etichetta;
}

/* ---------- Ascolto, confronto e disegno ---------- */

function azzeraRisultati() {
  verifica.risultati = {};
  verifica.campioni = [];
  verifica.fineMostrata = false;
  verifica.chiave = `${st.voce}|${fileCorrente()}|${st.strofa}`;
}

function cicloVerifica(ora) {
  if (!verifica.attiva) return;
  requestAnimationFrame(cicloVerifica);
  if (!st.brano) return;
  inserisciTela();
  const chiave = `${st.voce}|${fileCorrente()}|${st.strofa}`;
  if (chiave !== verifica.chiave) azzeraRisultati();

  const note = noteCorrenti();
  const t = audio.currentTime;
  if (!audio.paused && note.length && t < note[0].inizio - 0.3) {
    // si ricomincia la strofa da capo: si riparte con un foglio pulito
    if (Object.keys(verifica.risultati).length) azzeraRisultati();
  }

  // ~25 misure al secondo bastano e risparmiano batteria
  if (!audio.paused && ora - verifica.ultimoCalcolo > 40 && verifica.analyser) {
    verifica.ultimoCalcolo = ora;
    verifica.analyser.getFloatTimeDomainData(verifica.buf);
    const [fmin, fmax] = GAMME[st.voce] || [60, 1100];
    const f = altezza(verifica.buf, verifica.ctx.sampleRate, fmin, fmax);
    const tb = t - ritardo();                                // istante della base a cui si riferisce la voce
    // tornati indietro (Ripeti, tocco su una riga): le note da lì in poi si ricantano da capo
    if (verifica.ultimoTb !== undefined && tb < verifica.ultimoTb - 0.5) {
      note.forEach((n, k) => { if (n.fine > tb) delete verifica.risultati[k]; });
      verifica.fineMostrata = false;
    }
    verifica.ultimoTb = tb;
    const i = note.findIndex(n => tb >= n.inizio && tb < n.fine);
    const campione = { t: tb, midi: f ? midiDa(f) : null, cents: null };
    if (i >= 0 && f) {
      const n = note[i];
      campione.cents = scarto(campione.midi, n.midi);
      // i primi istanti della nota non contano: serve il tempo di arrivarci (e si disegnano in grigio)
      // vicino al cambio di nota si perdona un piccolo anticipo o ritardo: se la voce è già
      // (o ancora) sulla nota accanto, quel campione non si conta
      const vicina = [note[i - 1], note[i + 1]].find(v => v &&
        Math.min(Math.abs(tb - v.fine), Math.abs(tb - v.inizio)) < 0.2 &&
        Math.abs(scarto(campione.midi, v.midi)) < Math.abs(campione.cents));
      if (vicina) campione.attacco = true;
      else if (tb >= n.inizio + Math.min(0.12, (n.fine - n.inizio) * 0.25)) {
        (verifica.risultati[i] ||= []).push(campione.cents);
      } else campione.attacco = true;
    }
    verifica.campioni.push(campione);
    verifica.campioni = verifica.campioni.filter(c => c.t > tb - 4);
    aggiornaEtichetta(campione, i >= 0);
  }

  const tempi = tempiCorrenti();
  if (!audio.paused && tempi && t > tempi[tempi.length - 1] + 0.3 && !verifica.fineMostrata) mostraRisultato();
  disegna(note, t);
}

function giudizio(cents) {
  const a = Math.abs(cents);
  const [giusta, quasi] = soglie();
  return a <= giusta ? 'giusta' : a <= quasi ? 'quasi' : 'sbagliata';
}

const COLORI = { giusta: '#16a34a', quasi: '#f59e0b', sbagliata: '#dc2626', muta: '#9ca3af' };

function aggiornaEtichetta(c, inNota) {
  const e = verifica.etichetta;
  if (!e) return;
  if (!inNota) { e.textContent = ''; return; }
  if (c.attacco) return;
  if (c.cents === null) { e.textContent = '…'; e.style.color = COLORI.muta; return; }
  const g = giudizio(c.cents);
  e.style.color = COLORI[g];
  e.textContent = g === 'giusta' ? '✓ intonata'
    : c.cents < 0 ? '↑ un po\' più su' : '↓ un po\' più giù';
}

function disegna(note, t) {
  const tela = verifica.tela;
  if (!tela) return;
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(tela.clientWidth * dpr), H = Math.round(tela.clientHeight * dpr);
  if (!W || !H) return;
  if (tela.width !== W || tela.height !== H) { tela.width = W; tela.height = H; }
  const g = tela.getContext('2d');
  g.clearRect(0, 0, W, H);
  if (!note.length) return;

  const prima = 2.5, dopo = 3.5;                           // secondi visibili prima e dopo «adesso»
  const tb = t - ritardo();
  const x = s => (s - (tb - prima)) / (prima + dopo) * W;
  let lo = Math.min(...note.map(n => n.midi)) - 2, hi = Math.max(...note.map(n => n.midi)) + 2;
  const y = m => H - (m - lo) / (hi - lo) * H;
  const riga = H / (hi - lo);

  // righe del pentagramma «finto»: una ogni due semitoni, molto chiare
  g.strokeStyle = 'rgba(128,128,128,0.15)'; g.lineWidth = 1;
  for (let m = Math.ceil(lo); m <= hi; m += 2) { g.beginPath(); g.moveTo(0, y(m)); g.lineTo(W, y(m)); g.stroke(); }

  // note da cantare: grigie quelle future, colorate quelle già cantate
  note.forEach((n, i) => {
    if (n.fine < tb - prima || n.inizio > tb + dopo) return;
    const r = verifica.risultati[i];
    let colore = 'rgba(120,120,120,0.45)';
    if (n.fine < tb) {
      const esito = valutaNota(r);
      colore = esito === 'giusta' ? COLORI.giusta : esito === 'quasi' ? COLORI.quasi
        : esito === 'sbagliata' ? COLORI.sbagliata : 'rgba(156,163,175,0.7)';
    }
    g.fillStyle = colore;
    const x0 = x(n.inizio) + 1, x1 = x(n.fine) - 1;
    g.beginPath();
    g.roundRect ? g.roundRect(x0, y(n.midi) - riga * 0.45, Math.max(2, x1 - x0), riga * 0.9, riga * 0.3)
      : g.rect(x0, y(n.midi) - riga * 0.45, Math.max(2, x1 - x0), riga * 0.9);
    g.fill();
  });

  // la voce: una linea colorata, portata vicino alla nota da cantare (l'ottava non conta)
  const punti = verifica.campioni.filter(c => c.midi !== null && c.t >= tb - prima).map(c => {
    const n = note.find(n => c.t >= n.inizio && c.t < n.fine);
    const rif = n ? n.midi : (lo + hi) / 2;
    const m = rif + (c.cents ?? scarto(c.midi, rif)) / 100;
    return { t: c.t, m: Math.max(lo, Math.min(hi, m)),
      colore: c.cents === null || c.attacco ? COLORI.muta : COLORI[giudizio(c.cents)] };
  });
  g.lineCap = 'round'; g.lineWidth = 4 * dpr;
  for (let k = 1; k < punti.length; k++) {
    const a = punti[k - 1], b = punti[k];
    if (b.t - a.t > 0.12) continue;                      // pausa: non si uniscono i punti
    g.strokeStyle = b.colore;
    g.beginPath(); g.moveTo(x(a.t), y(a.m)); g.lineTo(x(b.t), y(b.m)); g.stroke();
  }
  const ultimo = punti[punti.length - 1];
  if (ultimo && ultimo.t > tb - 0.2) {
    g.fillStyle = ultimo.colore;
    g.beginPath(); g.arc(x(ultimo.t), y(ultimo.m), 6 * dpr, 0, Math.PI * 2); g.fill();
  }

  // «adesso»
  g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 2 * dpr;
  g.beginPath(); g.moveTo(x(tb), 0); g.lineTo(x(tb), H); g.stroke();
}

/* Una nota è «giusta» se la maggior parte di ciò che si è sentito era intonato. */
function valutaNota(r) {
  if (!r || r.length < 2) return 'muta';
  const ordinati = [...r].sort((a, b) => a - b);
  const mediana = ordinati[Math.floor(ordinati.length / 2)];
  return giudizio(mediana);
}

function medianaNota(r) {
  if (!r || r.length < 2) return null;
  const o = [...r].sort((a, b) => a - b);
  return o[Math.floor(o.length / 2)];
}

/* ---------- Riepilogo a fine strofa ---------- */

function mostraRisultato() {
  verifica.fineMostrata = true;
  const note = noteCorrenti(), tempi = tempiCorrenti();
  if (!note.length || !tempi) return;
  const frasi = tempi.length - 1;
  const perFrase = Array.from({ length: frasi }, () => ({ tot: 0, punti: 0, mute: 0, scarti: [] }));
  let tot = 0, punti = 0, mute = 0;
  note.forEach((n, i) => {
    const r = verifica.risultati[i], esito = valutaNota(r), f = perFrase[n.frase];
    f.tot++; tot++;
    if (esito === 'muta') { f.mute++; mute++; return; }
    const p = esito === 'giusta' ? 1 : esito === 'quasi' ? 0.5 : 0;
    f.punti += p; punti += p;
    f.scarti.push(medianaNota(r));
  });
  if (mute === tot) {
    mostraAvviso('Non ho sentito la tua voce. Controlla che il microfono funzioni ' +
      '(con gli auricolari a filo spesso è sul cavo) e canta un po\' più forte.');
    return;
  }
  const perc = Math.round(100 * punti / Math.max(1, tot - mute));
  const righe = perFrase.map((f, k) => {
    const cantate = f.tot - f.mute;
    const quota = cantate ? f.punti / cantate : 0;
    const media = f.scarti.length ? f.scarti.reduce((a, b) => a + b, 0) / f.scarti.length : 0;
    let testo, classe;
    if (f.mute > f.tot * 0.5) { testo = 'non ti ho sentito bene'; classe = 'muta'; }
    else if (quota >= 0.8) { testo = '✓ bene'; classe = 'giusta'; }
    else if (Math.abs(media) > soglie()[1]) { testo = 'alcune note sbagliate: da ripassare'; classe = 'sbagliata'; }
    else if (media < -soglie()[0] * 0.6) { testo = 'un po\' calante: pensa le note più in alto'; classe = 'quasi'; }
    else if (media > soglie()[0] * 0.6) { testo = 'un po\' crescente: rilassa la voce'; classe = 'quasi'; }
    else { testo = 'alcune note da ripassare'; classe = 'sbagliata'; }
    const inizio = tempi[k], fine = tempi[k + 1];
    return h('li', { class: 'esito-' + classe },
      h('span', { class: 'n-frase' }, `Frase ${k + 1}`),
      h('span', { class: 'giudizio-frase' }, testo),
      classe !== 'giusta' ? h('button', { onclick: () => {
        chiudiPannello();
        st.ripetiDa = Math.max(0, inizio - 0.8); st.ripetiA = fine;
        aggiornaRipeti();
        audio.currentTime = st.ripetiDa; suona();
      } }, 'Ripeti') : null);
  });
  const strofa = document.querySelectorAll('.schede-strofa button').length > 1 ? ` · Strofa ${(st.strofa ?? 0) + 1}` : '';
  const frase = perc >= 85 ? 'Molto bene!' : perc >= 65 ? 'Bene, ancora un po\' di pratica.' : 'Riprova le frasi segnate.';
  apriPannello(
    h('h2', {}, `Com'è andata${strofa}`),
    h('div', { class: 'percentuale' }, h('strong', {}, perc + '%'), ' delle note intonate — ', frase),
    h('ul', { class: 'elenco-frasi' }, righe),
    h('div', { class: 'azioni-pannello' },
      h('button', { onclick: () => { chiudiPannello(); azzeraRisultati(); tornaAllInizio(); suona(); } }, 'Ricanta la strofa'),
      h('button', { onclick: chiudiPannello }, 'Chiudi')));
}

function apriPannello(...contenuto) {
  chiudiPannello();
  verifica.pannello = h('div', { class: 'pannello-verifica', role: 'dialog', 'aria-label': 'Risultato' }, ...contenuto);
  document.body.append(verifica.pannello);
}

function chiudiPannello() { verifica.pannello?.remove(); verifica.pannello = null; }

function mostraAvviso(testo, conOk) {
  apriPannello(h('p', {}, testo), h('div', { class: 'azioni-pannello' }, h('button', { onclick: chiudiPannello }, 'Ho capito')));
}

/* Chiamata dall'app a fine base: mostra il riepilogo invece di passare alla strofa dopo. */
function verificaFineBase() {
  if (!verifica.attiva) return false;
  if (!verifica.fineMostrata) mostraRisultato();
  return true;
}
