# WebAssembly-Kern

Ein handgeschriebener Kern für das Netz (drei LSTM-Schichten mit 400 Einheiten,
Fenster über den Text, Mischungsdichte-Ausgabe) in C, mit clang nach
WebAssembly mit SIMD übersetzt. Die App rechnet damit, wenn in den
Einstellungen „Rechenkern: Schnell (WebAssembly)“ gewählt ist; Standard bleibt
„Bisher (JavaScript)“. C statt Rust: beide gehen durch denselben
WebAssembly-Teil von LLVM, die Sprache ändert am Tempo nichts Messbares.

- `hwsyn_kernel.c`: der Kern. `-DWQ=0` float32-Gewichte (das nutzt die App),
  `-DWQ=16` int16-Gewichte (nur gemessen, siehe unten).
- `build.sh`: baut `../../web/js/engine/kernel.wasm` (float32, eingecheckt, die
  App hat keinen Build-Schritt; sie rechnet die Aktivierungen der Ausgabe in
  JavaScript) sowie `hwsyn_f32.wasm` und `hwsyn_i16.wasm` mit `-DHW_OUT`, die
  zusätzlich die Ausgabe nach den Aktivierungen schreiben, wie es `bench.mjs` und
  `bench.html` lesen. Braucht clang mit dem
  Ziel wasm32 und wasm-ld, kein emscripten, keine libc. Mit einem Pfad als
  Argument baut es nur die float32-Datei dorthin.
  `tests/engine/kernel-build.test.mjs` baut neu und vergleicht Byte für Byte
  (gleich mit Ubuntu clang 18.1.3; ohne clang wird der Test übersprungen).
- Die Einbindung: `web/js/engine/kernel.js` (Gewichte beim Laden aus model.json
  + model.bin in den Speicher des Kerns umpacken, 14,8 MB je Worker; Selbstprüfung
  gegen JavaScript), `engine.js: Run` (der Kern rechnet nur den Schritt des Netzes,
  Zufall, Auswahl, Stopp und Prüfungen bleiben in JavaScript).
- `bench.mjs`, `bench.html`, `hwsyn_*.mjs`, `export_hws.py`: die ursprüngliche
  Tempo-Untersuchung, von der App nicht benutzt.

## Gemessen (7. Dezember 2026)

Ein Server mit 4 Kernen, die sich andere Aufgaben teilten (Last 3 bis 5),
Node 22 und Chromium (Playwright), das trainierte Modell des Schreibers,
Bias 0,8, abwechselnd gemessen. Schritte pro Sekunde, Median:

| | JavaScript | WebAssembly float32 | Faktor |
|---|---|---|---|
| Node, 1 Thread | 165–170 | 1 350–1 985 | 8–12 |
| Node, 4 Threads gleichzeitig (je Thread) | 67–75 | 626–835 | 8–11 |
| Chromium, 1 Worker | 182–194 | 1 294–1 953 | 7–10 |
| Chromium, 4 Worker gleichzeitig (je Worker) | 89–92 | 873–1 006 | 10–11 |

Je drei Durchgänge. Die CPU-Drosselung von Chromium (4-fach) wirkt nicht auf
Worker: gedrosselt kamen dieselben Werte heraus (1 Worker 178–195 / 1 721–1 964,
4 Worker 85–91 / 752–1 074). Wie schnell ein Tablet ist, zeigt „Tempo messen“
in den Einstellungen.

int16-Gewichte: in Node 2 400–3 700 Schritte pro Sekunde (1,8-mal float32), aber
die Ausgaben weichen sichtbar ab: die Kopf-Werte vor den Aktivierungen um bis
zu 0,014 (Bias 0,8) bis 0,10 (Bias 1), schon im ersten Schritt um 5e-5; auf den
aufgezeichneten Referenzschritten trennt sich die int16-Fassung in 1 bis 3 von
18–29 Stücken je Satz von der Referenz (andere Komponente gezogen), float32 in
keinem. Deshalb nicht in der App.

In der App (Seite, Chromium, 3 Worker wie bei 4 Kernen, je drei Durchgänge
abwechselnd, Last 3 bis 10 durch andere Aufgaben, daher die Spannen):

| | Bisher | Schnell |
|---|---|---|
| Beispiel aus „Formatierung“ (21 Stücke): alles geschrieben | 29–50 s | 3,3–6,9 s |
| … erstes Stück fertig | 2,2–5,1 s | 0,7–1,2 s |
| … Stift beginnt | 12–27 s | 2,5–4,8 s |
| Eine Seite Fließtext (1 500 Zeichen, 76 Stücke): alles geschrieben | 95–282 s | 9,5–31 s |
| … erstes Stück fertig | 2,7–8,0 s | 0,7–1,6 s |
| … Stift beginnt | 16–49 s | 2,3–5,8 s |

Der Stift wartet, bis die ersten 12 Stücke die Buchstabengröße festgelegt haben;
deshalb beginnt er mit Schnell so viel früher.
