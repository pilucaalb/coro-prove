#!/usr/bin/env python3
"""
Ricava le note di riferimento per «Canta e verifica» dalle partiture in formato ABC.

Per ogni brano legge PARTITURE/sorgenti/<voce>-<strofa>.abc (soprano-1.abc, tenore-1.abc…)
e scrive note.json nella cartella del brano:

  {"battute_per_frase": 2, "tempi_per_battuta": 4,
   "soprano": {"1": [[inizio, durata, nota_midi, frase], …]}, …}

inizio e durata sono in tempi (semiminime) contati dalla prima nota; la frase (0, 1, 2…)
serve a collegare le note ai tempi di ogni registrazione in tempi.json.
Uso:  python3 strumenti/note_da_abc.py
"""
import json
import re
from pathlib import Path

RADICE = Path(__file__).resolve().parent.parent
SEMITONI = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}
# alterazioni in chiave: quante e quali note (diesis/bemolle)
ARMATURE = {
    'C': {}, 'G': {'F': 1}, 'D': {'F': 1, 'C': 1}, 'A': {'F': 1, 'C': 1, 'G': 1},
    'F': {'B': -1}, 'Bb': {'B': -1, 'E': -1}, 'Eb': {'B': -1, 'E': -1, 'A': -1},
}
TEMPI_PER_FRASE = 8   # 2 battute da 4/4


def leggi_abc(testo):
    tonalita, corpo = 'C', []
    for riga in testo.splitlines():
        riga = riga.split('%', 1)[0].strip()
        if not riga:
            continue
        m = re.match(r'^([A-Za-z]):(.*)$', riga)
        if m:
            if m.group(1) == 'K':
                tonalita = m.group(2).split()[0]
            continue
        corpo.append(riga)
    armatura = ARMATURE.get(tonalita, {})
    musica = re.sub(r'!breath!', ' RESPIRO ', ' '.join(corpo)).replace('!', ' ')
    note, tempo, frase_inizio = [], 0.0, []
    alterazioni_battuta = {}
    for tok in re.finditer(r'RESPIRO|\|\]?|([\^_=]?)([A-Ga-g])([,\']*)(\d*)(/*)(\d*)', musica):
        t = tok.group(0)
        if t == 'RESPIRO' or not tok.group(2):
            if t.startswith('|') and t != 'RESPIRO':
                alterazioni_battuta = {}
            continue
        acc, lettera, ottave, num, barre, den = tok.groups()
        base = lettera.upper()
        ottava = 5 if lettera.islower() else 4
        ottava += ottave.count("'") - ottave.count(',')
        if acc:
            alterazioni_battuta[(base, ottava)] = {'^': 1, '_': -1, '=': 0}[acc]
        alt = alterazioni_battuta.get((base, ottava), armatura.get(base, 0))
        midi = 12 * (ottava + 1) + SEMITONI[base] + alt
        durata = float(num) if num else 1.0
        if barre:
            durata /= float(den) if den else 2 ** len(barre)
        note.append([round(tempo, 3), round(durata, 3), midi, int(tempo // TEMPI_PER_FRASE)])
        tempo += durata
    return note


def main():
    for brano in sorted((RADICE / 'brani').iterdir()):
        sorg = next((d / 'sorgenti' for d in brano.iterdir() if d.is_dir() and d.name.lower() == 'partiture'), None) \
            if brano.is_dir() else None
        if not sorg or not sorg.is_dir():
            continue
        risultato = {'battute_per_frase': 2, 'tempi_per_battuta': 4}
        for f in sorted(sorg.glob('*.abc')):
            m = re.match(r'^(soprano|contralto|tenore|basso)-(\d+)$', f.stem)
            if not m:
                continue
            risultato.setdefault(m.group(1), {})[m.group(2)] = leggi_abc(f.read_text(encoding='utf-8'))
        (brano / 'note.json').write_text(json.dumps(risultato, separators=(',', ':')) + '\n', encoding='utf-8')
        voci = ', '.join(f'{v} ({len(x["1"])} note)' for v, x in risultato.items() if isinstance(x, dict))
        print(f'{brano.name}: note.json scritto — {voci}')


if __name__ == '__main__':
    main()
