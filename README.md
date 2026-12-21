# PLC Commissioning Hub

Aktualna wersja aplikacji: **1.0.0**. Repozytorium utrzymuje jedną bieżącą wersję produktu.

Nazwy `migrateToV...` w `database/migrations.js` są wewnętrznymi, idempotentnymi migracjami schematu SQLite. Nie są osobnymi wersjami aplikacji i pozostają w kodzie wyłącznie po to, aby istniejący wolumen Railway został bezpiecznie zaktualizowany bez utraty danych.

## Zakres aplikacji

- Overview gotowości projektu i hierarchii obszarów;
- Status, Zadania, Otwarte punkty, Cele i Przekazanie statusu;
- graficzne zależności i kolejki pracy;
- Planner, Kalendarz, zapotrzebowanie manpoweru, nieobecności i kolizje projektów;
- Informator, powiadomienia i automatyzacje;
- kampanie testowe, bramy gotowości, odprawy, baza wiedzy i oceny miesięczne;
- role projektowe, blokady edycji, historia zmian i zapisane widoki;
- szyfrowane lokalnie backupy projektów.

## Wymagania

- Node.js 24 lub nowszy z `node:sqlite`;
- trwały katalog dla pliku SQLite;
- Redis dla trwałych sesji i wspólnego limitera logowania przy wielu replikach;
- HTTPS w środowisku produkcyjnym.

## Uruchomienie lokalne

```bash
npm ci
APP_USER=admin \
APP_PASSWORD=ustaw-dlugie-losowe-haslo \
MFA_ENCRYPTION_KEY=$(openssl rand -hex 32) \
DB_PATH=./data/plc-status.db \
SEED_DEMO_DATA=false \
npm start
```

Przy pierwszym uruchomieniu produkcyjnym `APP_PASSWORD` jest wymagane. Aplikacja nie tworzy produkcyjnego administratora z domyślnym hasłem.

## Railway

Repozytorium zawiera `Dockerfile`. Usługa nasłuchuje na wartości `PORT` dostarczonej przez Railway.

Ustaw zmienne:

```text
DB_PATH=/app/data/plc-status.db
APP_USER=admin
APP_PASSWORD=<długie losowe hasło pierwszego administratora>
MFA_ENCRYPTION_KEY=<64 znaki hex wygenerowane przez openssl rand -hex 32>
SEED_DEMO_DATA=false
REDIS_URL=<adres prywatny usługi Redis Railway>
```

Podłącz Railway Volume do `/app/data`. SQLite powinien pracować na jednej replice aplikacji. `REDIS_URL` zachowuje sesje po restarcie i pozwala bezpiecznie współdzielić sesje oraz limiter logowania; przy wielu replikach pozostaje wymagany, ale sama baza danych powinna wtedy zostać przeniesiona z SQLite do serwera SQL.

`MFA_ENCRYPTION_KEY` szyfruje sekrety MFA w bazie. Klucza nie należy zmieniać po włączeniu MFA użytkownikom, ponieważ istniejące sekrety przestaną być możliwe do odszyfrowania.

Endpoint kontrolny:

```text
GET /api/health
```

zwraca wydanie `1.0.0` oraz aktywny typ magazynu sesji.

## Bezpieczeństwo

- sesje mają ciasteczka `HttpOnly`, `SameSite=Lax` i `Secure` pod HTTPS;
- Redis może przechowywać sesje oraz liczniki nieudanych logowań między restartami;
- MFA TOTP można włączyć w nagłówku przez **Bezpieczeństwo**;
- administrator systemu ma dostęp do dziennika logowań, MFA, resetów haseł i zmian dostępu;
- dane użytkowników, Plannera i rekordy są filtrowane po bieżącym projekcie oraz roli;
- nagłówki CSP, HSTS, `frame-ancestors` i `nosniff` są ustawiane przez aplikację;
- błędy serwera nie ujawniają SQL ani wewnętrznych ścieżek;
- backup pobierany w interfejsie jest szyfrowany AES-GCM kluczem wyprowadzanym z hasła w przeglądarce. Hasło backupu nie jest wysyłane na serwer.

## Backup i przywracanie

Przed zmianą infrastruktury wykonaj snapshot Railway Volume. Backup projektu z interfejsu jest dodatkową kopią logiczną. Pliki `.plcbak` wymagają hasła ustawionego przy eksporcie; aplikacja nadal potrafi odtworzyć wcześniejsze, nieszyfrowane pliki JSON.

## Odnośniki do elementów projektu

Punkty statusu, zadania, otwarte punkty, kamienie milowe, odprawy i przekazania statusu mają trwałe identyfikatory. Ikona łańcucha w oknie elementu kopiuje pełny adres `/id=<identyfikator>`. Link otwiera rekord i właściwy projekt, także po logowaniu. Odnośnik nie jest publicznym udostępnieniem: strona oraz API wymagają aktywnej sesji i aktualnego dostępu do projektu. Cofnięcie dostępu, dezaktywacja konta lub projektu i zmiana roli są sprawdzane ponownie przy każdym otwarciu; pracownicy widzą wyłącznie opublikowaną wersję odprawy. Niedostępny element daje ogólną odpowiedź 404 bez ujawniania jego danych.

Edycja zachowuje identyfikator. Kopie i importowane nowe wpisy otrzymują nowe identyfikatory. Nowe backupy zachowują odnośniki przy odtwarzaniu projektu; backupy sprzed wprowadzenia tej funkcji nie zawierają identyfikatorów i otrzymują nowe. Usunięty element nie przekierowuje do innego rekordu.

## Import i eksport układu statusu

Status obsługuje niezależne tablice w jednym projekcie, np. „Programowanie offline” i „Uruchomienie”. Dotychczasowe dane pozostają w tablicy „Status projektu”. Zasady kopiowania, archiwizacji, importu oraz zgodności backupów opisano w [STATUS_BOARDS.md](STATUS_BOARDS.md).

Podpunkty mogą używać różnych [zestawów stanów](STATUS_BOARDS.md#zestawy-stanów-podpunktów). JSON przenosi ich definicje i przypisania; TXT zachowuje lokalne przypisania, ale nie eksportuje zestawów.

[Widok Pivot](STATUS_BOARDS.md#widok-pivot-i-filtr-stanów) obraca tabelę osobno dla punktów grupy i każdej podgrupy. Filtr stanów z multiwyborem działa wspólnie dla całej tablicy, także w Pivot.

Konfigurator tabel obsługuje JSON oraz TXT. JSON zachowuje role i typy pól, opisy, flagi postępu oraz definicje punktów domyślnych grup i podgrup. Punkty domyślne konfiguruje się w zakładce wybranej grupy lub podgrupy, wybierając zakres sterowników w hierarchii i zatwierdzając podgląd tworzenia. Import JSON nie tworzy punktów ani nie przenosi przypisań do sterowników — zakres wybiera się w projekcie docelowym. Istniejące punkty pozostają bez zmian. [Szczegółowe zasady](STATUS_BOARDS.md#punkty-domyślne). TXT przenosi wyłącznie układ i używa tabulatorów:

- bez wcięcia: nazwa grupy; nagłówek podgrupy to nazwa grupy i nazwa podgrupy rozdzielone tabulatorem;
- jeden tabulator: nazwa kolumny podstawowej i opcjonalnie opis po kolejnym tabulatorze; kolumna podstawowa zawsze jest tekstowa;
- dwa tabulatory: nazwa podpunktu, opis, flaga `TAK`/`NIE`, typ `TEKST`/`STATUS` — każde pole oddzielone tabulatorem. Dla typu `TEKST` obowiązuje `NIE`.

Eksport TXT zapisuje typ każdego podpunktu. Starsze wiersze bez typu nadal działają: import zachowuje typ istniejącego pola o tej samej nazwie w tej samej grupie/podgrupie; nowe podpunkty domyślnie otrzymują typ `STATUS`. TXT zapisuje opisy w jednym wierszu, zastępując tabulatory i podziały wiersza spacjami; JSON zachowuje opisy bez takiego uproszczenia.

Import aktualizuje elementy o tych samych nazwach bez usuwania pozostałych. Import i eksport dotyczą konfiguracji pól; nie przenoszą wartości wpisanych przez pracowników. Ponowny import układu zachowuje istniejące wartości.

## Testy

```bash
npm test
```

Testy obejmują tworzenie i migrację bazy, izolację projektów, role API, sesje, ochronę danych, Planner, backup/restore, zależności i główne przepływy funkcjonalne.
