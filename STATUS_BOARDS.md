# Tablice statusu w projekcie

Każda tablica ma własne grupy, podgrupy, kolumny oraz punkty. Grupy mogą mieć te same nazwy na różnych tablicach. Hierarchia projektu, sterowniki, grupy funkcyjne, użytkownicy i słownik stanów (np. Gotowe, Zablokowane) pozostają wspólne dla projektu. Tablica „Programowanie offline” nie steruje trybem pracy w Plannerze.

## Dane i uprawnienia

- Migracja 071 przypisuje dotychczasowe grupy i punkty do pierwszej tablicy „Status projektu”. Zachowuje identyfikatory, komórki, historię, komentarze i odnośniki. Migracja działa raz.
- Manager projektu i wyższe role mogą tworzyć tablice, zmieniać ich nazwy, opisy, pozycje i aktywność. Użytkownicy mają dotychczasowe prawa do punktów.
- Projekt obsługuje do 100 tablic. Automatyczne wpisy starszych modułów bez wskazanej tablicy trafiają do pierwszej aktywnej tablicy według ustawionej kolejności.
- Archiwizacja zachowuje dane i istniejące odnośniki. Edycja punktów i konfiguracji wymaga przywrócenia tablicy. Co najmniej jedna tablica pozostaje aktywna.
- Kopiowanie tablicy domyślnie przenosi sam efektywny układ. Dziedziczone pola są materializowane jako niezależne kolumny. Zmiany źródła nie zmieniają kopii. Dziedziczenie konfiguracji jest dostępne wewnątrz jednej tablicy.
- Osobny wybór pozwala skopiować aktualne punkty, wartości i przypisania. Kopie mają nowe identyfikatory i nowy wpis utworzenia. Komentarze, wcześniejsza historia, zależności oraz powiązania pozostają w źródle. Powiązanie ze wzorcem automatycznie generowanych kontroli grup funkcyjnych nie jest kopiowane.
- Przenoszenie istniejących punktów i grup między tablicami jest blokowane; służy do tego jawne kopiowanie.

## Interfejs i odczyt

Zakładki w Statusie i konfiguratorze wybierają tablicę. Zakres hierarchii pozostaje bez zmian. Punkty, grupy, kolumny i postęp widoku pochodzą z wybranej tablicy. Zapisane widoki zawierają identyfikator tablicy; dotychczasowe widoki bez tego identyfikatora pozostają kompatybilne.

Pełne kolekcje projektu pozostają dostępne do zależności, odpraw i odnośników. Otwieranie szczegółów innej tablicy zachowuje źródłowy ekran; nazwa tablicy jest widoczna w szczegółach, tytułach wyników wyszukiwania, zależnościach i odprawach. Wyszukiwanie obejmuje też nazwę tablicy.

Przegląd pokazuje oddzielne wyniki tablic liczone po punktach. W Statusie postęp nagłówków i bieżącej tablicy jest liczony zgodnie z jej podpunktami uwzględnianymi w postępie. Ogólne KPI i dotychczasowe trendy całego projektu pozostają zbiorcze; ich historyczny podział na tablice wymaga oddzielnej rozbudowy modelu trendów.

## Import, eksport i backup

- TXT dotyczy jednej wybranej tablicy i zachowuje dotychczasowy format, w tym typy TEKST/STATUS. Nazwa tablicy nie jest zapisana w TXT — przed importem trzeba wybrać właściwą tablicę.
- JSON pojedynczego układu `plc-status-layout`, wersja 1, zawiera dodatkową informację `board` (nazwa i opis). Starsze pliki bez tego pola nadal działają.
- Eksport zestawu używa `plc-status-boards`, wersja 1: tablice w kolejności z konfiguratora, każda z nazwą, opisem i grupami. Eksport obejmuje również zarchiwizowane tablice; przy imporcie jako nowe powstają tablice aktywne.
- Przy imporcie JSON użytkownik wybiera aktualizację bieżącej tablicy lub utworzenie nowych. Aktualizacja istniejącej tablicy jest dozwolona dla jednego układu naraz. Powtarzające się nazwy nowych tablic otrzymują dopisek „import”. Import zestawu jest atomowy.
- Import układów nie usuwa pominiętych pól i nie przenosi wartości użytkowników ani historii. Aktualizacja zachowuje identyfikatory istniejących pól i punktów.
- Eksport XLSX bieżącego Statusu obejmuje wybraną tablicę. Eksporty zbiorcze zawierają kolumnę z nazwą tablicy, a podsumowania kategorii rozdzielają tablice.
- Backup projektu w wersji 2 zawiera wszystkie tablice i ich przypisania. Nadal można odtworzyć backupy w wersji 1 i wcześniejsze obsługiwane formaty; brak tablic oznacza odtworzenie jednej tablicy projektu. Odtworzenie backupu wersji 2 wymaga aplikacji obsługującej tablice.

## Możliwe dalsze rozszerzenia

Osobny słownik stanów, uprawnienia per tablica, przepływy akceptacji między tablicami oraz historyczne KPI per tablica nie są częścią tego modelu. Tablice są niezależnymi etapami kontroli, a nie powiązanymi automatycznie kopiami tych samych punktów.
