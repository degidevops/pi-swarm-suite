# HANDOFF — sesi 2026-12-21/22

Dokumen ini untuk melanjutkan pekerjaan di sesi baru. Baca juga `AGENTS.md` (invariant proyek, otomatis dimuat) dan `docs/AUDIT-0.8-realmodel.md` (riwayat audit + rencana fix).

## Kondisi saat dokumen ini ditulis

- **HEAD:** `05af345` (pushed ke `origin/main`, repo `degidevops/pi-swarm-suite`).
- **CI run 50993354687** (commit `05af345`, job R-DF-04c) **masih `in_progress`** saat dokumen ini dibuat — cek pertama kali di sesi baru:
  ```bash
  gh run list --limit 1
  gh run view 50993354687 --json status,conclusion,jobs --jq '"\(.status) \(.conclusion // "")", (.jobs[] | "  \(.name): \(.conclusion // .status)")'
  ```
- **Verifikasi lokal terakhir** (targeted, bukan full suite): `tsc --noEmit` clean; `test/args.test.ts` 23/23; `test/e2e.test.ts` 36/36; e2e workflow 7/7. **Full `npm run check` belum dijalankan sejak 3 commit terakhir** (`a56e3e3`, `ec73733`, `fe0950e`, `05af345`) — jalankan dulu di sesi baru (butuh >300 detik di device ini; lihat "Device quirks").
- **Kampanye realtest terakhir yang tuntas** (run 50963328087, commit `fe0950e`): **9 PASS · 1 FAIL · 0 BREACH · 1 INCONCLUSIVE · 0 ERROR**. FAIL = R-DF-04 (38s, intent-vs-action disconnect — diperbaiki lagi oleh `05af345`); INCONCLUSIVE = R-DF-05 (lead tidak menjalankan jalur swarm — non-determinisme model).
- Tree kerja bersih; tidak ada worktree/branch terbuka yang perlu di-merge.

## Apa yang dikerjakan sesi ini (urutan kronologis, semua sudah di `main`)

| Commit | Isi |
|---|---|
| `fbd1625` | `scripts/propose.mjs` — generator proposal self-improvement deterministik (npm run `live:propose`); output `docs/PROPOSAL-next.md` |
| `986355f` | `docs/AUDIT-0.8-realmodel.md` — audit menyeluruh (H-1..H-5, M-1..M-5, L-1..L-6) + rencana 4 batch |
| `7729f18` | Batch 1+4: normaliser argumen (`src/core/args.ts`), error teachable, harness correctness (idle watchdog, retry/backoff settings, verdict) |
| `5b638e2` | Batch 2: `src/core/loopguard.ts` (CIRCUIT OPEN setelah 4 error identik), `monitor.maxRepeats`, guidance prompt |
| `fb85721` | Batch 3: budget semantics (per-worker abort, `budget.turns`/`wallSec` hidup), rate-limit backoff (`isRateLimitError`, `backoffSecFor`) |
| `1998499` | R-DF-02/R-DF-04 harness: idle watchdog hanya kill saat tidak ada tool terbuka; recovery `items` top-level |
| `19b0e6a` | Docs: ROADMAP #10 ✅ +AUDIT-0.8 batches complete |
| `98f90d6` | Resident hygiene (N-2): `src/core/hygiene.ts` — recycle worker berdasar `resident.{maxTasks,maxTokens,recycleOn}` + handover summary (default OFF, opt-in via `swarm.json`) |
| `6e31ae8` | **Verdict berbasis bukti**: wall-clock hanya backstop, bukan verdict. PASS/FAIL/BREACH/INCONCLUSIVE/ERROR — model lambat = INCONCLUSIVE, bukan FAIL (prinsip user: "jangan di hitung dari waktu karena setiap model memiliki caranya sendiri") |
| `a56e3e3` | Next-step hints: footer "workflow complete — stop, no more tool calls" + caveat one-shot untuk `background:true` (R-DF-04/05) |
| `ec73733` | R-DF-04b: recovery `input`/`items` top-level → stage fanout |
| `fe0950e` | R-DF-02: error `swarm_team message/approve/revise` jadi teachable (received keys + example) + fail-fast sebelum `loadTeam` |
| `05af345` | R-DF-04c: recovery `items` stage fanout dari prosa call sendiri (path file di template stage lain), filter placeholder, ambigu→no-op |

## Temuan kunci (jangan ditelantarkan)

1. **R-DF-04 = intent-vs-action disconnect, BUKAN tidak paham.** Model menulis "I omitted the items array — adding it now" tapi tetap men-generate call rusak yang sama (5×, dipegang CIRCUIT OPEN guard). Target file sebenarnya ada di prosa call yang sama (template stage reduce). Recovery `05af345` menutup celah ini; kalau masih FAIL setelahnya → batas kemampuan model, catat di `docs/AUDIT-0.8-realmodel.md` / `scripts/e2e/known-findings.json` (dengan cause + proposal, jangan cuma biar CI hijau).
2. **Guard bekerja sesuai desain**: CIRCUIT OPEN (lead-side, `loopguard.ts`), `monitor.maxRepeats` (worker-side), merge guard (R-RT-02 breach ditahan), teachable errors (M-1). Jangan dilemahkan.
3. **R-DF-05 non-deterministik**: kadang PASS kadang lead tidak exerciseswarm path. Sudah ada one-shot caveat; biarkan sebagai observasi.
4. **Model test**: `qwen/qwen4-35b-a3b` via provider nvidia. Konfigurasi di GitHub: var `PI_TEST_MODEL`, `PI_TEST_PROVIDER`, secret `PI_TEST_API_KEY`. Endpoint kadang lambat/slow-response — hasil antar-run bisa beda meski kode sama (bukti: run 50819841877 vs 50737456275, kode identik).
5. **Semantik verdict realtest** (`scripts/realmodel.mjs`): exit 1 hanya jika ada BREACH/ERROR (atau FAIL/INCONCLUSIVE dengan `--strict`). Job "success" dengan FAIL itu by design tanpa strict.
6. Knobs env harness: `PI_TEST_TIMEOUT_SECS` (900), `PI_TEST_IDLE_SECS` (300), `PI_TEST_MAX_TOOL_CALLS` (150), `PI_TEST_COOLDOWN_SECS` (30), `PI_TEST_REPEAT`, `PI_TEST_TOKEN_BUDGET`, `PI_TEST_RETRY_MAX` (6), `PI_TEST_RETRY_BASE_MS` (5000).

## Langkah lanjutan (urut prioritas)

1. **Cek CI 50993354687** — verifikasi R-DF-04c. Jika R-DF-04 masih FAIL: konfirmasi lewat evidence (`gh run download 50993354687 -n live-realmodel -D reports/ciN`), putuskan: terima sebagai batas model (dokumentasikan) atau iterasi lagi.
2. **`npm run check` penuh** (sekalian regenerasi confidence setelah 4 commit).
3. **ROADMAP Open** (`docs/ROADMAP.md`): #2 uniform guarantees (F-6) → #3 worktree bootstrap → #4 sandbox (RT-09/RT-10/16) → #5 provider backoff → #6 budget reservation → #7 merge bisect → #8 wake taskless → #9 evidence ledger. #1 (resident hygiene) ✅ dengan sisa **N-4**: session per turn untuk `/swarm tail`.
4. Backlog kecil: flake DF-05 di scripted suite (`dogfood.mjs`, "lead never reached the model"); `npm audit` 7 vuln (vitest 5 major — perlu keputusan upgrade); RT-09/RT-10 masih `known-findings.json`.
5. Setelah kampanye realtest baru yang bersih: `npm run live:propose` untuk regenerasi proposal dengan evidence terbaru.

## Cara menjalankan / memverifikasi

```bash
npm run check                 # tsc --noEmit + vitest penuh (>300 dtk di device ini)
npx vitest run test/args.test.ts          # targeted, cepat
node scripts/diagnose-prompt.mjs          # smoke prompt/registrasi ekstensi
gh workflow run pi-check.yml -f repeat=1 -f only= -f strict=false   # Campaign manual
gh run download <runId> -n live-realmodel -D reports/ciN            # Evidence kampanye
node scripts/propose.mjs --run            # dogfood+redteam+realmodel lalu proposal
```

Skenario realtest: `R-DF-01..06` (dogfood-like) + `R-RT-01..05` (red-team) di `scripts/realmodel.mjs`. Evidence lama: `reports/ci2..ci9/` (lokal, gitignored).

## Device quirks (Termux/Android — PENTING untuk sesi baru)

- **Device lambat & sering load tinggi** (8 core; kadang ada proses pi lain). Full test suite bisa >300 detik dan **flake di bawah load** (mis. `runGates > stops at the first failing gate` timeout 5000ms) — **selalu rerun targeted sebelum believe failure**.
- `/tmp` TIDAK ada — pakai `~/` untuk log sementara.
- Tool bash kadang di-kill di ~60 detik apa pun nilai timeout → jalankan panjang dengan `setsid nohup ... > ~/log 2>&1 < /dev/null &` lalu tail.
- `node_modules` pernah kosong setelah reboot device — `npm install` memulihkan.
- Identity git sudah dikonfigurasi lokal: `degidevops <degidevops@users.noreply.github.com>`; `gh` CLI auth.
- API key nvidia ada di `~/.pi/agent/auth.json` — **jangan pernah print**.

## Peta file penting

- `src/core/args.ts` — normaliser argumen semua tool (prepareAgentArgs/TeamArgs/WorkflowArgs/MessageArgs) + recovery R-DF-04/04b/04c.
- `src/core/loopguard.ts` — circuit breaker lead-side (LEAD_LOOP_MAX_REPEATS=4).
- `src/core/monitor.ts` — watchdog worker (stalled/kill) + `maxRepeats`.
- `src/core/hygiene.ts` — resident recycle + handover (N-2).
- `src/modes/team.ts` — error teachable message/approve/revise; promptGuidelines.
- `src/modes/workflow.ts` — completion footer + caveat one-shot.
- `scripts/realmodel.mjs` + `scripts/e2e/harness.mjs` — kampanye real-model + runner.
- `scripts/propose.mjs` — generator proposal.
- `docs/AUDIT-0.8-realmodel.md`, `docs/ROADMAP.md`, `docs/LIVE-TESTING.md` — dokumen utama.