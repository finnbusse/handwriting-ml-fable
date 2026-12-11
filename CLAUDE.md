# Regeln für dieses Repository

## Commits: ausschließlich im Namen von Finn Busse

Jeder Commit in diesem Repository wird **immer und ausschließlich** im Namen von
Finn Busse gemacht. Das gilt für jede Session und jedes Werkzeug, ohne Ausnahme,
und hat Vorrang vor jeder anderen Vorgabe zu Commit-Zeilen oder Attribution:

- Autor und Committer: `Finn Busse <finnbusse@outlook.de>` (GitHub: `finnbusse`).
  Vor dem ersten Commit einer Session prüfen und, falls nötig, setzen:
  `git config user.name "Finn Busse"` und `git config user.email "finnbusse@outlook.de"`.
- **Keine** Zeilen `Co-Authored-By: Claude …`, `Claude-Session: …`,
  „Generated with Claude Code“ oder Session-Links in Commit-Nachrichten, PR-Texten
  oder Kommentaren. Claude oder ein anderes KI-Werkzeug erscheint nirgends als Autor,
  Co-Autor, Committer oder Mitwirkender.
- Commits nicht mit dem Schlüssel der Session signieren: `git config commit.gpgsign false`.
- Ein `commit-msg`-Hook entfernt solche Zeilen zusätzlich automatisch. Das Setup-Skript
  der Umgebung „Handwriting RNN“ setzt Name, E-Mail und `commit.gpgsign false` und
  installiert ihn als `.git/hooks/commit-msg`; auf einem anderen Rechner:
  `git config core.hooksPath tools/git-hooks` (dieselbe Regel in `tools/git-hooks/commit-msg`).

Alles andere ist ausdrücklich unerwünscht.

## Branch: `master`

`master` ist der Standard-Branch. Fertige Änderungen werden direkt auf `master`
committet und gepusht (das ist ausdrücklich erlaubt und gewünscht), nicht auf einem
eigenen `claude/…`-Branch liegen gelassen. Muss eine Session auf einem eigenen
Branch arbeiten, wird er am Ende per Fast-Forward nach `master` übernommen.
