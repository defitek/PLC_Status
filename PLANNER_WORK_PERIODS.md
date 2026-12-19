# Przedziały pracy i mnożniki w Plannerze

## Konfiguracja

- **Konfiguracja projektu → Godziny zmian projektu**: osobne godziny rozpoczęcia, zakończenia i czas przerwy dla zmiany dziennej oraz nocnej. Domyślne wartości: 06:00–17:00 i 17:00–04:00, po 30 minut przerwy, czyli 10,5 godziny netto.
- **Konfiguracja globalna → Globalne ustawienia czasu pracy → Pora nocna i mnożnik**: przedział nocny (domyślnie 22:00–06:00) i mnożnik (domyślnie 1,5).
- Zawsze stosowany jest **najwyższy** obowiązujący mnożnik; nie mnożymy ani nie sumujemy mnożników. Niedziela 2× i noc 1,5× oznaczają 2×.
- Domyślnie mnożnik nocny obejmuje nadgodziny przypadające w tym przedziale. Opcja „Wszystkie godziny nocne” pozwala dodatkowo zaliczać dodatek ponad 1× za noc w ramach normy do salda ważonego. Nie zwiększa to surowej liczby godzin nadliczbowych.
- Ustawienia zmian są zapisywane dla projektu, a reguły nocne obowiązują globalnie. Zapis całego formularza jest atomowy; błędna wartość nie pozostawia częściowo zapisanej konfiguracji.

## Edycja i obliczenia

Praca ma pola **Od**, **Do**, **Przerwa (min)**. Koniec wcześniejszy od początku oznacza następny dzień. Wybór projektu lub zmiany pobiera odpowiednie domyślne godziny. Transport zachowuje osobny czas w godzinach i minutach i nie zwiększa nadgodzin.

Przerwa jest ciągłym przedziałem wybieranym automatycznie tam, gdzie obowiązuje najniższy mnożnik; przy równej stawce wybieramy wcześniejszy przedział. Dzięki temu przerwa nie zmniejsza niepotrzebnie liczby godzin objętych wyższą stawką. Położenie przerwy jest zasadą kalkulacji, a nie ewidencją faktycznej godziny przerwy pracownika.

Nadgodziny w dzień roboczy zaczynają się po przekroczeniu globalnej normy. Wyliczamy je z dokładnością do minuty, uwzględniając odjętą przerwę. Tak jak dotychczas, cała zmiana jest przypisana do dnia rozpoczęcia, również dla reguł soboty, niedzieli i święta.

Obok sald narastających edytor pokazuje **W tym dniu** dla surowych nadgodzin i nadgodzin z mnożnikiem. Podgląd reaguje na edycję godzin, przerwy, zmiany i rodzaju dnia.

Przykłady przy normie 8 h:

| Wpis | Nadgodziny | Z mnożnikiem |
| --- | ---: | ---: |
| Dzień roboczy 06:00–17:00, przerwa 30 min, stawka 1,5× | +2,5 h | +3,75 h |
| Dzień roboczy 17:00–04:00, przerwa 30 min, noc 22:00–06:00 po 2× | +2,5 h | +5 h |
| Niedziela, ta sama nocka, stawka niedzielna 2× i nocna 2× | +10,5 h | +21 h |

## Zgodność danych

Przedziały są zapisywane wraz z wpisami produkcyjnymi i RAW. Kopiowanie, przenoszenie, cofanie, publikacja RAW, snapshoty, historia i backup zachowują godziny oraz przerwę. Zmiana domyślnych godzin projektu nie przepisuje godzin już zapisanych wpisów. Zmiana globalnych mnożników przelicza raporty zgodnie z bieżącymi regułami, tak jak dotychczasowe mnożniki weekendowe.

Starsze wpisy bez przedziału pozostają zapisane w dotychczasowej postaci. Przy ich edycji proponowany przedział powstaje z domyślnej godziny rozpoczęcia i dotychczasowego czasu pracy; godzina rozpoczęcia nie jest historycznie znana. Przed zapisaniem można ją skorygować. Historyczne ręczne korekty godzin pozostają uwzględnione i oznaczone w podglądzie.

Obszary w jednym projekcie nie mnożą godzin: obowiązuje jeden przedział dla projektu i dnia. Przy wielu projektach zachowana jest dotychczasowa zasada sumowania czasów przydzielonych do projektów. Edytor ostrzega o nakładaniu się przedziałów; nie usuwa automatycznie takich przydziałów ani nie zmienia ich godzin. Warto zweryfikować proponowane godziny starszych wpisów wieloprojektowych, których faktyczne przedziały nie były przechowywane.

Migracja `075-planner-work-periods` dodaje pole przedziału do tabel produkcyjnej i RAW. Porównywanie historii uwzględnia starsze zapisy bez tego pola, więc nie blokuje cofania wcześniejszych operacji.

## Weryfikacja

Pełny zestaw logiki i API: 130/130. Scenariusze UI dla desktopu, laptopa i telefonu: 27/27, w tym kopiowanie, cofanie, RAW, transport, edycja zmian i responsywność. Dodatkowo sprawdzono szerokości edytora 1000, 900 i 768 px. Testy przedziałów obejmują noc przechodzącą przez północ, przerwę w tańszych godzinach, niedzielę z nocą, niezależne ustawienia projektów, rollback błędnej konfiguracji, historię sprzed migracji oraz backup i odtwarzanie. Kontrole składni i `git diff --check` przeszły.

## Korekty salda na koniec dnia

Godziny pracy wynikają wyłącznie z aktywności (od–do i przerwy albo zgodnego
wstecznie przydziału godzin). Ręcznie można ustawić tylko saldo nadgodzin bez
mnożnika oraz saldo z mnożnikiem po zakończeniu całej zmiany przypisanej do dnia.
Najpierw naliczane są godziny i nadgodziny tej zmiany, następnie saldo jest
zastępowane wpisaną wartością; `0` zeruje saldo, a puste pole usuwa nadpisanie.
Kolejny dzień nalicza saldo od tak ustalonej wartości. Dotyczy to również nocy
przechodzących przez północ oraz planów RAW.

Wycofane pola `actual_hours_adjustment`, `overtime_raw_adjustment`,
`overtime_weighted_adjustment`, `work_start_time` i `work_end_time` nie wpływają
na obliczenia ani podgląd formularza. Stare klucze w żądaniach są ignorowane,
a nowe zapisy przechowują dla nich wartości neutralne. Kolumny i archiwalna
historia pozostają dla zgodności z backupami, snapshotami i cofnięciem zmian;
przywrócenie dawnych wartości nie przywraca wycofanego mechanizmu. Raporty
historyczne po przeliczeniu bazują na zapisanych aktywnościach, nie na dawnych
korektach czasu. Dane produkcyjne nie są przepisywane migracją.

Kopiowanie/przenoszenie dni, wklejanie, cofanie/ponawianie, przywracanie
snapshotów oraz tworzenie, rozszerzanie i publikacja RAW zapisują wycofane pola
jako `0`/`NULL`. Zachowują oba salda (w tym jawne zero) i powód korekty.
Archiwalne dane źródłowe w historii i snapshotach pozostają bez zmian.

Statystyki pokazują osobno sumę nadgodzin z wybranego zakresu i saldo na jego
koniec. Saldo uwzględnia wcześniejsze dni oraz korekty sprzed początku zakresu.
Tak samo działa RAW: kalkulacja nakłada prywatny plan na historię produkcyjną
poza zakresem snapshotu i uwzględnia wcześniejsze prywatne korekty.
Wykresy nadgodzin pokazują godziny wypracowane w wybranym zakresie, per CW lub
narastająco od jego początku. Nie są wykresami salda: wypłata/zerowanie salda
nie usuwa wypracowanych godzin z wykresu ani nie zmienia mnożnika nocnego.

Dostępne są również osobne wykresy „Saldo nadgodzin bez mnożnika” i „Saldo
nadgodzin z mnożnikiem”. Każdy punkt jest saldem po ostatnim widocznym dniu
odpowiedniego CW, z historią sprzed zakresu, korektami i wartościami ujemnymi.
Takie saldo nie jest sumowane ponownie po zmianie widoku na narastający.
Nowe wykresy mają niezależne filtry pracowników i widoczności.
