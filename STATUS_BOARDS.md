# Tablice statusu w projekcie

Każda tablica ma własne grupy, podgrupy, kolumny oraz punkty. Grupy mogą mieć te same nazwy na różnych tablicach. Hierarchia projektu, sterowniki, grupy funkcyjne, użytkownicy i słownik stanów (np. Gotowe, Zablokowane) pozostają wspólne dla projektu. Tablica „Programowanie offline” nie steruje trybem pracy w Plannerze.

## Dane i uprawnienia

- Migracja 071 przypisuje dotychczasowe grupy i punkty do pierwszej tablicy „Status projektu”. Zachowuje identyfikatory, komórki, historię, komentarze i odnośniki. Migracja działa raz.
- Manager projektu i wyższe role mogą tworzyć tablice, zmieniać ich nazwy, opisy, pozycje i aktywność. Użytkownicy mają dotychczasowe prawa do punktów.
- Projekt obsługuje do 100 tablic. Automatyczne wpisy starszych modułów bez wskazanej tablicy trafiają do pierwszej aktywnej tablicy według ustawionej kolejności.
- Przyciski „Deaktywuj tablicę” i „Aktywuj tablicę” znajdują się w Konfiguratorze → Tabele i pola statusu. Deaktywacja (wcześniej opisana jako archiwizacja) zachowuje dane i istniejące odnośniki. Edycja punktów i konfiguracji wymaga ponownego aktywowania tablicy. Co najmniej jedna tablica pozostaje aktywna.
- Kopiowanie tablicy domyślnie przenosi sam efektywny układ. Dziedziczone pola są materializowane jako niezależne kolumny. Zmiany źródła nie zmieniają kopii. Dziedziczenie konfiguracji jest dostępne wewnątrz jednej tablicy.
- Osobny wybór pozwala skopiować aktualne punkty, wartości i przypisania. Kopie mają nowe identyfikatory i nowy wpis utworzenia. Komentarze, wcześniejsza historia, zależności oraz powiązania pozostają w źródle. Powiązanie ze wzorcem automatycznie generowanych kontroli grup funkcyjnych nie jest kopiowane.
- Przenoszenie istniejących punktów i grup między tablicami jest blokowane; służy do tego jawne kopiowanie.

## Interfejs i odczyt

Zakładki w Statusie i konfiguratorze wybierają tablicę. Zakres hierarchii pozostaje bez zmian. Punkty, grupy, kolumny i postęp widoku pochodzą z wybranej tablicy. Zapisane widoki zawierają identyfikator tablicy; dotychczasowe widoki bez tego identyfikatora pozostają kompatybilne.

Opcja „Kolejność tablic” w Konfiguratorze → Tabele i pola statusu → Opcje tablicy otwiera listę ze strzałkami góra/dół, dostępną dla Managera projektu i wyższych ról. Kolejność jest wspólna dla projektu i obowiązuje po wybraniu „Zapisz kolejność”. Anulowanie pozostawia dotychczasowy układ. Lista obejmuje również zarchiwizowane tablice; jej zapis nie zmienia punktów ani bieżąco wybranej zakładki.

Nieaktywne tablice pozostają widoczne w konfiguratorze, ale są pomijane w zakładkach Statusu, bieżących listach punktów, wyszukiwaniu, kalendarzu, nowych tematach odpraw, licznikach i podsumowaniach projektu. Istniejące odnośniki i odprawy zachowują dostęp do szczegółów po identyfikatorze punktu. Aktywacja przywraca widoczność z dotychczasowymi punktami, stanami, wartościami i historią; nie tworzy kopii.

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

## Punkty domyślne

Konfigurator → Tabele i pola statusu ma listę grup i podgrup po lewej oraz jeden edytor po prawej. Wybór tablicy i menu „Opcje tablicy” znajdują się na górze. Grupy są ułożone zwarto od góry, a nadmiar elementów przewija się wewnątrz listy. Kliknięcie nazwy grupy wybiera jej ustawienia, a osobna strzałka rozwija podgrupy. Gałęzie przy otwarciu pozostają zwinięte. Na małym ekranie listę otwiera przycisk „Wybierz grupę”.

Wybrana grupa lub podgrupa ma zakładki „Kolumny i podpunkty” oraz „Punkty domyślne”. Kolumny podstawowe i podpunkty mają osobne sekcje z dodawaniem i ustawianiem kolejności. Nazwę i opis edytuje się bezpośrednio w tabeli; dla podpunktów dostępne są też typ pola oraz znacznik wliczania do postępu. Każdy własny wiersz ma przycisk „Usuń”. „Zapisz zmiany” zapisuje razem zmienione kolumny wybranego zakresu, a „Anuluj zmiany” wczytuje aktualną konfigurację. Duplikaty nazw, konflikt równoległej edycji lub błąd zapisu wycofują cały zestaw; szkic i komunikat błędu pozostają w panelu. Edycja nie zapisuje się przy opuszczeniu pola. Zmiana typu podpunktu na tekst wyłącza jego udział w postępie. Szkice kolumn są zachowywane przy przełączaniu zakresów i zakładek; zamknięcie okna wymaga potwierdzenia ich odrzucenia. Dziedziczony układ wskazuje źródło i umożliwia przejście do niego. „Opcje grupy/podgrupy” dotyczą tylko aktualnie wybranego zakresu. „Ułóż kolejność” porządkuje grupy, a kolejność podgrup jest dostępna w opcjach grupy. Kolejność zatwierdza się osobnym zapisem. Import, eksport, zarządzanie tablicą i wspólny słownik stanów są dostępne w „Opcjach tablicy”.

- Manager i wyższe role definiują osobne zestawy rzeczywistych wierszy dla grupy i każdej podgrupy. W edytorze dostępne są efektywne kolumny tekstowe, również dziedziczone. Kolumny podstawowe tworzą nazwę punktu — nie trzeba wpisywać osobnego tematu. Pole „Nazwa punktu” jest widoczne wyłącznie w układzie bez kolumn podstawowych lub dla wcześniejszych wierszy używających nazwy zastępczej przy pustych kolumnach. Pola stanów zaczynają od „Nigdy nie sprawdzone”.
- Drzewo zakresu obejmuje projekt, obszary, podobszary i sterowniki. Zaznaczenie obszaru wybiera jego obecne sterowniki; można odznaczyć pojedyncze pozycje. Zapisany zakres jest listą sterowników z chwili zapisu, więc nowo dodany sterownik wymaga ponownego wyboru zakresu i zapisu.
- „Podgląd tworzenia” pokazuje liczbę nowych punktów, istniejących punktów zachowanych bez zmian oraz punktów ręcznie usuniętych. Dopiero potem aktywny jest przycisk „Zapisz i utwórz brakujące punkty”. „Anuluj zmiany” wczytuje zapisane wiersze i zakres bieżącej sekcji. Szkice są zachowywane przy przełączaniu grup, podgrup, zakładek i tablic w ramach projektu. Zamknięcie konfiguratora wymaga potwierdzenia odrzucenia niezapisanych szkiców. Błąd podglądu lub zapisu jest widoczny w edytorze i zachowuje wprowadzone dane.
- Każdy sterownik ma niezależne punkty. Stabilny identyfikator wiersza chroni przed duplikatami po ponownym zapisie, także po zmianie nazwy istniejącego punktu. Istniejący ręczny punkt o tym samym temacie, w tym samym sterowniku, grupie i podgrupie, zostaje powiązany z definicją bez zmiany jego danych.
- Edycja definicji dotyczy przyszłych utworzeń. Nie nadpisuje istniejących wartości, postępu, przypisań, historii ani komentarzy. Odznaczenie sterownika lub usunięcie wiersza z definicji nie usuwa już utworzonych punktów. Ręcznie usunięty punkt nie jest automatycznie odtwarzany; nowe utworzenie wymaga nowego wiersza definicji.
- Zmiana układu lub równoległy zapis konfiguracji wymaga wczytania najnowszej wersji przez „Anuluj zmiany”; stary szkic nie nadpisuje nowszej konfiguracji. Usunięcie albo zmiana typu wykorzystywanej kolumny jest sygnalizowana; nieaktualne wartości można jawnie usunąć z definicji. Utworzone punkty pozostają objęte zwykłymi zasadami edycji kolumn.
- Jedna definicja obsługuje do 500 wierszy, pojedynczy zapis tworzy do 2000 nowych punktów. Definicje i punkty zapisują się w jednej transakcji; błąd wycofuje całą operację.
- JSON pojedynczego układu i zestawu tablic zawiera `default_points` dla grup i podgrup. Wartości odnoszą się do nazw kolumn, a nie lokalnych identyfikatorów. Eksport pomija zakresy sterowników, utworzone rekordy i ich historię. Import przenosi definicje; trzeba wybrać lokalny zakres i osobno zatwierdzić utworzenie punktów. Przy aktualizacji istniejącego zestawu jego lokalny zakres pozostaje zachowany. Starsze JSON bez tego pola nie zmieniają definicji.
- TXT nadal przenosi wyłącznie układ kolumn i podpunktów. Do przenoszenia wierszy domyślnych należy używać JSON. Kopiowanie całej tablicy przenosi definicje bez lokalnego zakresu; opcja kopiowania punktów zachowuje ich powiązanie z definicją, aby późniejsze zastosowanie nie tworzyło duplikatów.
- Backup projektu obejmuje definicje, lokalne zakresy i rejestr utworzeń, w tym ręcznych usunięć. Migracja 072 dodaje indeks rejestru; nowe tabele nie zmieniają istniejących punktów.

## Zestawy stanów podpunktów

W „Opcjach tablicy” → „Stany punktów statusowych” można zarządzać zestawami stanów. Dotychczasowy pakiet staje się zestawem „Domyślny” i nadal obowiązuje we wszystkich podpunktach bez własnego przypisania. Migracja 073 działa raz, zachowuje punkty, zapisane wartości i historię. Kolumny podstawowe zawsze są tekstowe; zestaw dotyczy tylko podpunktów typu „Status”. Własne i dziedziczone układy zachowują przypisania zestawów.

- Manager i wyższe role tworzą i edytują zestawy, wybierają ich stany oraz dodają nowe definicje. W tabeli podpunktów lista „Zestaw stanów” wybiera zestaw osobno dla każdego podpunktu. Zmiany przypisań wymagają „Zapisz zmiany”. Zestaw można także wybrać podczas dodawania podpunktu. Zmiana typu na tekst usuwa przypisanie.
- Definicje stanów są wspólne dla projektu: edycja nazwy, opisu, ikony lub znacznika ukończenia działa we wszystkich zestawach korzystających z danego stanu. Nowy stan trafia tylko do aktualnie wybranego zestawu; w innych można dołączyć go przez „Wybierz stany / edytuj zestaw”. Kolejność słownika i globalna widoczność stanu pozostają wspólne.
- „Nigdy nie sprawdzone”, „Gotowe do sprawdzenia” i „Zablokowany” są wymagane ze względu na stan początkowy i automatyczną obsługę zależności. Pozostałe stany można wybierać niezależnie dla każdego zestawu. Wymogi komentarza dla blokady i retestu nadal obowiązują. Własne stany oznaczone jako ukończone zamykają kontrolę; zbiorczy stan ukończonego punktu to „Done”, a wartości jego podpunktów zachowują własne nazwy.
- Zmiana zestawu lub jego zawartości nie nadpisuje wcześniejszych wartości. Stan spoza obecnego zestawu jest pokazany w formularzu jako „wcześniejszy stan”; po zmianie można wybierać już tylko dozwolone wartości. API kontroluje tę samą regułę, także przy tworzeniu i zbiorczej zmianie punktów.
- Lider projektu i Administrator systemu mogą usuwać nieużywane zestawy. Nie można usunąć domyślnego ani przypisanego zestawu, również gdy przypisanie znajduje się w nieaktywnej tablicy. Usunięcie stanu nadal wymaga, aby nie występował w zapisanych punktach.
- Kopiowanie grup i tablic zachowuje przypisania. JSON pojedynczego układu i zestawu tablic zawiera `state_sets` z definicjami oraz `state_set_name` przy kolumnach. Import mapuje je po nazwach i wartościach, bez korzystania z identyfikatorów źródłowej bazy. Identyczny zestaw jest używany ponownie; ta sama nazwa z innym składem otrzymuje dopisek „import”. Domyślny zestaw jest uzupełniany, a dotychczasowe stany nie są usuwane. Sprzeczna nazwa lub flaga ukończenia istniejącego stanu własnego zatrzymuje cały import; lokalne opisy, ikony i widoczność istniejących definicji pozostają zachowane.
- TXT nadal przenosi układ kolumn, bez zestawów stanów. Przy aktualizacji istniejących pól zachowuje ich zestawy, a nowe pola otrzymują domyślny. Eksport przypomina o użyciu JSON do przeniesienia zestawów. Starsze JSON bez informacji o zestawach działają tak samo. Backup obejmuje zestawy, ich skład i przypisania; starsze backupy otrzymują zestaw domyślny podczas odtwarzania.

## Możliwe dalsze rozszerzenia

Osobny słownik stanów, uprawnienia per tablica, przepływy akceptacji między tablicami oraz historyczne KPI per tablica nie są częścią tego modelu. Tablice są niezależnymi etapami kontroli, a nie powiązanymi automatycznie kopiami tych samych punktów.
