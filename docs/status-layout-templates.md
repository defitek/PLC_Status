# Szablony tabel statusowych

## Zakres i dziedziczenie

Konfiguracja jest oddzielna dla każdego projektu. Dotychczasowy układ zachowuje identyfikatory grup, kolumn i punktów jako „Domyślny układ projektu” (wewnętrzny identyfikator szablonu 0).

Przypisanie można ustawić dla projektu, dowolnego obszaru/podobszaru lub konkretnego sterownika. Najbliższe przypisanie wygrywa; usunięcie przypisania przywraca dziedziczenie. Jawne przypisanie układu domyślnego do sterownika również stanowi wyjątek od obszaru nadrzędnego. Usuwanie obszaru lub sterownika usuwa jego przypisanie.

Przypisania i edycja szablonów są dostępne od Managera projektu wzwyż. Wspólny słownik stanów punktów pozostaje na poziomie projektu; niezależne są zestawy grup, podgrup, kolumn, opisów oraz zasady liczenia postępu.

## Niezależne warianty

„Utwórz wariant” kopiuje aktywny, rozwiązany układ źródła, również kolumny dziedziczone w obrębie grup. Kopia nie ma zależności dziedziczenia od źródła. Dwie grupy o nazwie Hardware w różnych szablonach mają niezależne identyfikatory. Dziedziczenie między grupami może odbywać się tylko wewnątrz jednego szablonu.

„Porównaj ze źródłem” pokazuje różnice pól. Zmiany źródła nie propagują się automatycznie. Manager zaznacza konkretne pola do przejęcia; pozostałe dodatki i wykluczenia wariantu pozostają nienaruszone. Nowe podpunkty przejęte ze źródła są niezweryfikowane. Zmiana źródła podczas porównywania wymaga ponownego porównania.

## Istniejące dane

Samo przypisanie szablonu zmienia wybór układu dla nowych punktów. Dotychczasowe punkty zachowują układ i wartości; ich sekcje mają etykietę szablonu również wtedy, gdy obowiązuje już inne przypisanie.

Do przeniesienia istniejących punktów służy podgląd przypisania z trybem „Przenieś punkty z jawnym mapowaniem wartości”. Wymaga wyboru docelowej grupy/podgrupy i jawnego powiązania zgodnych typów pól. Nazwy nie powodują automatycznego kopiowania wartości. Pola bez mapowania są puste lub niezweryfikowane. Operacja jest atomowa, sprawdza blokady edycji i odrzuca nieaktualny podgląd.

Usunięcie kolumny wycofuje ją z aktywnego układu i kalkulacji postępu. Wartości pozostają w archiwum rekordu. Wycofane pola można przywrócić w konfiguratorze. Przeniesienie zapisuje zmianę szablonu, stanu i wartości w historii; historia zachowuje również wcześniejsze wartości nadpisanych pól. Grupy i podgrupy zawierające punkty wymagają wcześniejszego przeniesienia punktów przed usunięciem. Jeśli nadal przechowują archiwalne wartości przeniesionych punktów, ich usunięcie jest blokowane; zamiast tego wycofuje się nieużywane pola.

## Import i eksport

- Konfigurator eksportuje tylko wybrany szablon i zaznaczone grupy/podgrupy. Nie eksportuje punktów ani przypisań hierarchii.
- JSON `plc-status-layout`, wersja 1, zawiera informacyjną nazwę szablonu i materializuje dziedziczone kolumny. Lokalne identyfikatory szablonów nie służą do importu do innego projektu.
- Cel importu wskazuje użytkownik, wybierając szablon w konfiguratorze. Import aktualizuje elementy o zgodnych nazwach tylko w tym szablonie i nie usuwa pominiętych elementów. Nie zmienia przypisań ani układów innych szablonów.
- Zmiana typu/roli pola zawierającego wartości jest blokowana. Należy utworzyć pole o innej nazwie i ewentualnie wycofać stare.
- TXT jest uproszczonym formatem: grupa bez wcięcia, kolumna podstawowa po jednym tabulatorze, podpunkt statusowy po dwóch, następnie opis i TAK/NIE. Nagłówek podgrupy to nazwa grupy oraz nazwa podgrupy rozdzielone tabulatorem. Nie zachowuje opisów grup ani podstawowych kolumn. Wielowierszowe opisy są spłaszczane do jednej linii. Tekstowe podpunkty wymagają JSON, ponieważ TXT nie zapisuje ich typu.
- Pełny backup projektu zawiera szablony, przypisania, punkty i archiwalne wartości. Backup z wariantami, przypisaniami lub wycofanymi polami ma wersję 2, aby starsza aplikacja nie przywróciła go bez tych danych. Nowa aplikacja nadal odczytuje wersję 1 i obsługiwane starsze backupy.

## Migracja

Migracja `069-status-layout-templates` zmienia unikalność nazw z projektu na projekt + szablon. Zachowuje wszystkie istniejące identyfikatory. Dla starej bazy przebudowa jednej tabeli odbywa się w transakcji z kontrolą kluczy obcych; po błędzie jest wycofywana, a kontrola kluczy zostaje ponownie włączona. Nie powstają automatyczne przypisania ani automatyczne migracje punktów.
