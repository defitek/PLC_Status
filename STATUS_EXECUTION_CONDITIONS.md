# Zależności i zapotrzebowania Statusu

W konfiguratorze tabeli każdy podpunkt statusowy ma pole „Wymaga” pomiędzy
zestawem stanów a opisem dla pracownika. Wspólny multiwybór ma dwie części:
„Wymagane podpunkty” (pozostałe podpunkty tego samego układu grupy lub podgrupy)
oraz „Domyślne zapotrzebowania” ze słownika projektu. Nie zawiera zadań ani
otwartych punktów. W zamkniętym polu wyświetlane są wybrane nazwy, a nazwy
zapotrzebowań mają czytelne oznaczenie. Nie ma osobnego przycisku
„Zależności i zapotrzebowania” ani takiej pozycji w opcjach grupy.

Wybór jest szkicem zapisywanym razem z kolumnami przez „Zapisz zmiany”.
„Anuluj zmiany” przywraca poprzednią konfigurację. Reguły można również określić
osobno dla podgrupy korzystającej z dziedziczonego układu, bez zmieniania kolumn
w źródle. Sprawdzane są konflikty równoczesnej edycji, cykle i obce identyfikatory.
Po zmianie nazw podpunktów reguły nadal odnoszą się do właściwych kolumn.

Model zachowuje zgodność z wcześniej zapisanymi powiązaniami i zapotrzebowaniami.
Poniższy opis danych historycznych i importu pozostaje istotny dla istniejących
projektów oraz indywidualnej edycji wpisu; konfigurator nie udostępnia już
osobnego okna do tych ustawień. Domyślne zapotrzebowania podpunktu wybiera się
bezpośrednio w polu „Wymaga” i zapisuje wspólnym przyciskiem „Zapisz zmiany”.

Warunki zawierają:
- wspólne zależności do rekordów Statusu, Zadań i Otwartych punktów;
- zapotrzebowanie ze słownika projektu (lista wymagań, bez nowego mechanizmu
  automatycznego potwierdzania dostaw, załączników czy akceptacji);
- kolejność podpunktów tego samego wiersza, np. „Checked wymaga Delivered”;
- domyślne zapotrzebowania osobno dla każdego podpunktu (tylko nowe wpisy).

Zależności wspólne korzystają z dotychczasowej kolejki i blokad zależności.
Warunek podpunktu sprawdzany jest na serwerze przy zmianie na stan kończący
punkt, również przy zapisie całego formularza. Cykle i odwołania do obcych
projektów są odrzucane. Zmiana domyślnych warunków obejmuje istniejące i nowe
punkty dziedziczące; nie zmienia wyjątków ani nie cofa historycznie wpisanych
ukończeń podpunktów. Po zmianie konfiguracji raportowane są niespójne ukończenia;
edytor pozostaje otwarty i pokazuje wpis, podpunkt i brakujące warunki. Nieukończone
podpunkty z niespełnionymi poprzednikami automatycznie otrzymują stan „Zablokowany”.
Po ukończeniu poprzedników wracają do poprzedniego stanu pracy. Ręczne blokady nie
są automatycznie zdejmowane, a historycznie ukończone podpunkty nie są cofane —
pozostają widoczne w raporcie niespójności. Zmiana nazwy podpunktu aktualizuje reguły. Usunięcie lub
zmiana typu podpunktu używanego w regule wymaga wcześniejszego usunięcia odwołań.
Usunięcie rekordu zależności lub pozycji zapotrzebowania usuwa też jego odwołania
z domyślnych warunków i wyjątków, aby nie blokować późniejszej edycji punktów.

Konfiguracja grup i podgrup wymaga Managera lub wyższej roli. Wyjątki punktów
korzystają z uprawnień edycji rekordu i jego blokad. Zapis jest atomowy; konflikt
wersji wymaga ponownego otwarcia edytora. Migracja 077 zachowuje dotychczasowe
indywidualne zależności i zapotrzebowanie jako wyjątki.

Cofnięcie ukończenia poprzednika jest blokowane, dopóki zależne podpunkty tego
samego wiersza pozostają ukończone. Definicję ukończenia pobieramy z istniejących
stanów projektu (`counts_as_done`), również dla stanów niestandardowych.

## Zapotrzebowania podpunktów

Migracja 078 rozszerza istniejące `entity_requirements` o `status_column_id`.
Wartość 0 zachowuje wszystkie dotychczasowe przypisania całego wpisu. Dodatnia
wartość wiąże tę samą pozycję słownika `completion_requirements` z podpunktem.
Nie powstaje drugi słownik ani osobny workflow zapotrzebowań.

Konfigurator przechowuje wartości domyślne po nazwach podpunktów w istniejących
regułach. Nowy wpis (także utworzony zbiorczo lub z wierszy domyślnych) otrzymuje
indywidualne przypisania. Starsze wpisy nie są uzupełniane ani nadpisywane po
zmianie wartości domyślnych. Edycja przypisań w szczegółach wpisu działa także
przy dziedziczeniu reguł. Backup zachowuje te indywidualne przypisania.

Zmiany konfiguracji i odrzucone operacje zapisujemy w istniejącym `audit_log`,
w kategorii „Konfiguracja i odrzucone operacje Statusu” w rejestrze zmian projektu.
Odrzucony zapis nie zmienia statusów; log pozostaje po wycofaniu transakcji.

## Kopiowanie i pliki

JSON przenosi warunki i domyślne zapotrzebowania podpunktów po nazwach, zapotrzebowanie całego wpisu po nazwach słownika
oraz tryb dziedziczenia. Brakujące pozycje zapotrzebowania są tworzone przy
imporcie. Zależności do konkretnych rekordów nie są przenośne: eksport oznacza
ich pominięcie, a importer ostrzega, że trzeba wskazać je ponownie. Nie wolno
przypinać identyfikatorów rekordów z innego projektu do przypadkowych rekordów
projektu docelowego. Starszy JSON bez warunków zachowuje istniejącą konfigurację.
TXT przenosi wyłącznie układ; do warunków należy użyć JSON.

Kopia całej grupy zachowuje domyślne warunki i dziedziczenie podgrup. Nowa grupa
z wybranych elementów otrzymuje tylko reguły, których wszystkie podpunkty są
w skopiowanym układzie. Kopiowanie pojedynczych kolumn do istniejącej grupy
nie zastępuje jej warunków. Backup projektu zawiera pełne reguły wraz z lokalnymi
zależnościami i wyjątkami; starszy backup odtwarza dawne przypisania jako wyjątki.

## Okno rekordu

Powiązania informacyjne, warunki ukończenia i zapotrzebowania są w jednym
obszarze „Zależności i zapotrzebowania”. Zapotrzebowania mają oznaczenie
„cały wpis” albo nazwę podpunktu. Same zapotrzebowania pozostają listą wymagań;
nie otrzymują dodatkowych stanów realizacji ani automatycznej blokady ukończenia.


Status, Zadania, Otwarte punkty i Kamienie milowe mają panel komentarzy po prawej
na ekranach szerszych niż 860 px. Formularz i komentarze przewijają się osobno,
a pole dodawania komentarza pozostaje dostępne. Na mniejszych ekranach są
zakładki „Dane”, „Komentarze (liczba)” i „Historia”, dostępne także z klawiatury.
Przełączanie nie przebudowuje pól ani nie kasuje szkiców. Zagnieżdżone okna
zachowują wybraną zakładkę, szkic i pozycje przewijania rekordu źródłowego.

## Podgląd i automatyczne blokady komórek

Najechanie lub ustawienie fokusu na ikonie w zwykłej tabeli albo pivocie pokazuje
natychmiastowy podgląd: aktualny stan, wymagane podpunkty z ich bieżącymi stanami
oraz faktycznie przypisane zapotrzebowania z opisami. Zapotrzebowania całego wpisu
mają osobne oznaczenie; nowe wartości domyślne nie zastępują danych starszych wpisów.

Migracja 079 dodaje do istniejących komórek znacznik automatycznej blokady i poprzedni
stan. Migracja danych 080 jednorazowo uzgadnia starsze wpisy, korzystając z tego samego
mechanizmu, co zapis komórki i konfiguracji. Obie są rejestrowane w `schema_migrations`.
Zmiana poprzednika uzgadnia zależne podpunkty tylko tego samego wiersza, z zachowaniem
walidacji cofania ukończenia. Historia obejmuje wartości komórek i powód automatycznej
blokady lub jej zdjęcia. Kopiowanie i duplikowanie zachowuje znaczenie automatycznych
blokad; backup zachowuje także ich poprzednie stany. Zmiana układu usuwa znaczniki
blokad nieobecnych już w nim komórek.

Przypisane zapotrzebowania pozostają informacyjną listą istniejącego słownika: nie
mają osobnego stanu realizacji, więc samo ich przypisanie nie blokuje ukończenia.
