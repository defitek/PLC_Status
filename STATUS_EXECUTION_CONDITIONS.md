# Warunki wykonania Statusu

Konfigurator tabeli zawiera przycisk „Warunki wykonania” dla wybranej grupy
lub podgrupy. Grupa określa domyślne warunki swoich punktów. Podgrupa dziedziczy
je z grupy albo definiuje własny, kompletny zestaw. W szczegółach punktu można
włączyć indywidualny wyjątek lub wrócić do dziedziczenia. Pusty własny zestaw
wyłącza warunki w tym zakresie. Wszystko zapisuje się przyciskiem „Zapisz warunki”.

Warunki zawierają:
- wspólne zależności do rekordów Statusu, Zadań i Otwartych punktów;
- zapotrzebowanie ze słownika projektu (lista wymagań, bez nowego mechanizmu
  automatycznego potwierdzania dostaw, załączników czy akceptacji);
- kolejność podpunktów tego samego wiersza, np. „Checked wymaga Delivered”.

Zależności wspólne korzystają z dotychczasowej kolejki i blokad zależności.
Warunek podpunktu sprawdzany jest na serwerze przy zmianie na stan kończący
punkt, również przy zapisie całego formularza. Cykle i odwołania do obcych
projektów są odrzucane. Zmiana domyślnych warunków obejmuje istniejące i nowe
punkty dziedziczące; nie zmienia wyjątków ani nie cofa historycznie wpisanych
ukończeń podpunktów. Zmiana nazwy podpunktu aktualizuje reguły. Usunięcie lub
zmiana typu podpunktu używanego w regule wymaga wcześniejszego usunięcia odwołań.
Usunięcie rekordu zależności lub pozycji zapotrzebowania usuwa też jego odwołania
z domyślnych warunków i wyjątków, aby nie blokować późniejszej edycji punktów.

Konfiguracja grup i podgrup wymaga Managera lub wyższej roli. Wyjątki punktów
korzystają z uprawnień edycji rekordu i jego blokad. Zapis jest atomowy; konflikt
wersji wymaga ponownego otwarcia edytora. Migracja 077 zachowuje dotychczasowe
indywidualne zależności i zapotrzebowanie jako wyjątki.

## Kopiowanie i pliki

JSON przenosi warunki podpunktów po nazwach, zapotrzebowanie po nazwach słownika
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

Status, Zadania, Otwarte punkty i Kamienie milowe mają panel komentarzy po prawej
na ekranach szerszych niż 860 px. Formularz i komentarze przewijają się osobno,
a pole dodawania komentarza pozostaje dostępne. Na mniejszych ekranach są
zakładki „Dane”, „Komentarze (liczba)” i „Historia”, dostępne także z klawiatury.
Przełączanie nie przebudowuje pól ani nie kasuje szkiców. Zagnieżdżone okna
zachowują wybraną zakładkę, szkic i pozycje przewijania rekordu źródłowego.
