# Przegląd aplikacji — 12.12.2026

Zakres: Zadania, Otwarte punkty, Zależności zewnętrzne, Kamienie milowe, Odprawy, Komunikacja, Moja praca, Status, Planner, Kalendarz, konfiguracja, uprawnienia, zapis i odczyt danych. Punktem odniesienia jest commit `aa9a123` na `main`. Poprawki dotyczą potwierdzonych błędów; propozycje zmiany reguł pracy poniżej **nie zostały wdrożone**.

Przegląd obejmuje kod, izolowane bazy testowe, API oraz interfejs. Nie obejmuje inspekcji rzeczywistych danych produkcyjnych ani potwierdzenia wdrożenia na Railway. Nie dodano migracji i nie przepisywano istniejących danych użytkowników.

## Naprawione błędy

### Zadania i otwarte punkty

- **B01. Niepełny zapis zadania.** Błąd odpowiedzialnego, checklisty lub wymagań mógł pozostawić utworzony rekord albo częściowo zmienioną checklistę. Cała operacja jest teraz atomowa, łącznie z historią i powiadomieniami.
- **B02. Niepełne ukończenie zadania cyklicznego.** Błąd utworzenia kolejnego wystąpienia pozostawiał poprzednie jako ukończone. Nieudana operacja przywraca również poprzedni stan i historię.
- **B03. Termin i dane następnego wystąpienia.** Przy jednoczesnej zmianie deadline’u i ukończeniu cykl był liczony od starej daty. Używana jest ostatecznie zapisana data, a nowy rekord otrzymuje zapisane checklisty i powiązania.
- **B04. Obejście uprawnień przez „Pomiń wystąpienie”.** Pominięcie usuwa bieżące wystąpienie, ale nie sprawdzało praw do jego usunięcia. Obowiązują te same uprawnienia i powiadomienia o usunięciu co przy zwykłym usuwaniu; przycisk respektuje te uprawnienia.
- **B05. Nieprawidłowy odstęp cyklu.** Włączony cykl przyjmował wartości ułamkowe lub zastępował zero inną wartością. Wymagana jest liczba całkowita 1–3650. Wyłączony cykl nadal dopuszcza zero.
- **B06. Nowe zablokowane zadanie bez uzasadnienia.** Wymóg komentarza obejmuje teraz również tworzenie zadania w stanie „Zablokowane” lub „NOK / wymagany retest”, zarówno w API, jak i w formularzu.
- **B07. Odzyskiwanie usuniętych sterowników z checklisty.** Edycja zadania obszarowego bez ponownego przesyłania checklisty przywracała celowo usunięte sterowniki. Zapis zachowuje istniejący wybór, jeżeli zakres się nie zmienia.
- **B08. Grupa funkcyjna z innego sterownika.** API zadania dopuszczało niezgodną parę sterownik–grupa. Taki zapis jest odrzucany.
- **B09. Nieznane stany i priorytety.** Uzupełniono brakującą walidację priorytetu zadania, stanu i priorytetu otwartego punktu oraz stanu i priorytetu kamienia milowego według wspólnego modelu.
- **B10. Odpowiedzialny spoza projektu.** Otwarty punkt mógł otrzymać osobę nieaktywną lub nienależącą do projektu. Obowiązuje walidacja aktywnego konta i członkostwa.
- **B11. Nieskuteczne wyczyszczenie przypomnienia.** Puste pole przy tworzeniu otwartego punktu było zastępowane domyślną datą. Jawne wyczyszczenie pozostawia pole puste; pominięcie pola przy tworzeniu nadal uruchamia domyślny termin.
- **B12. Utrata powiązań przy nieudanym usunięciu.** Usuwanie zależności następowało przed usunięciem rekordu, bez wspólnej transakcji. Nieudane usunięcie zadania, punktu lub kamienia milowego nie pozostawia częściowo usuniętych danych ani powiadomień.
- **B13. Wyszukiwanie i nagłówki po angielsku.** Wyszukiwanie zadań i punktów uwzględnia polskie etykiety stanów, priorytetów i wyświetlane daty. Grupowanie zadań po stanie pokazuje polskie nagłówki.
- **B14. Brak możliwości dodania pierwszego podzadania w szybkim oknie checklisty.** Sekcja z przyciskiem dodawania jest dostępna także przy pustej checkliście.

### Kamienie milowe

- **B15. Częściowy zapis kamienia milowego.** Nieprawidłowy powiązany element mógł pozostawić nowy rekord albo zmienioną nazwę. Zapis jest atomowy.
- **B16. Błędny postęp zależny od widocznego zakresu.** Postęp był liczony z kolekcji aktualnie załadowanych w przeglądarce i ignorował m.in. „Nie dotyczy”. Serwer oblicza go ze wszystkich powiązań i konfiguracji stanów zaliczanych jako ukończone.
- **B17. Niedziałający Enter na przyciskach wewnątrz kafelka.** Obsługa klawiatury całej karty blokowała domyślne działanie jej przycisków. Enter i spacja obsługują kartę tylko wtedy, gdy to ona ma fokus.

### Zależności zewnętrzne

- **B18. Ponowne aktywowanie zależności zamkniętego punktu.** Aktualizacja komunikacji mogła przywrócić oczekiwanie mimo zamknięcia punktu. API odrzuca tę operację, a szczegóły nie oferują niedostępnych akcji konfiguracji i aktualizacji.
- **B19. Przenoszenie historii na inny punkt.** Edycja API pozwalała podmienić źródłowy otwarty punkt istniejącej zależności. Źródło pozostaje niezmienne.
- **B20. Właściciel follow-upu spoza projektu.** Dodano kontrolę aktywnego konta i członkostwa w projekcie.
- **B21. Powielanie obsługi otwierania szczegółów.** Wiązanie zdarzeń w oknie szczegółów obejmowało również przyciski tabeli w tle. Obsługa jest ograniczona do właściwego kontenera, co zapobiega wielokrotnemu uruchamianiu nawigacji.

### Odprawy i komunikacja

- **B22. Omijanie reguł rekordu przez decyzję z odprawy.** Bezpośrednie aktualizacje SQL pomijały blokady edycji, wymagane zależności, komórki Statusu i automatyczne zamknięcie zależności zewnętrznej. Zmiany korzystają ze wspólnych operacji zapisu zadań, punktów, Statusu i kamieni milowych. Błąd wycofuje całą odprawę.
- **B23. Niepełna publikacja odprawy.** Błąd zapisu opublikowanej wersji mógł pozostawić wpis w Informatorze. Wpis, snapshot publikacji i powiadomienia są zapisywane atomowo.
- **B24. Komentarze i powiadomienia wywołane samą edycją planu odprawy.** Zmiana tekstu „Co jest do zrobienia” tworzyła komentarz w rekordzie. Komentarz wynikający z decyzji/podsumowania wymaga teraz zatwierdzenia podsumowania pozycji.
- **B25. Publiczne szkice wiadomości.** Szkice Informatora były dostępne pracownikom na liście, w wyszukiwaniu, osi czasu oraz przez utworzenie działania z wiadomości. Zastosowano wspólną widoczność; szkice nie wymagają potwierdzenia, nie zwiększają licznika w wyborze projektu i nie generują nowych powiadomień. Przejście szkic → publikacja wysyła powiadomienie.
- **B26. Ujawnianie nieopublikowanej wersji odprawy.** Wyszukiwarka, oś czasu, historia i historia pojedynczego rekordu mogły ujawnić roboczy tytuł lub ustalenie. Pracownik korzysta z opublikowanego snapshotu; przypisania do nieopublikowanych tematów są ukrywane. Manager zachowuje widok roboczy.
- **B27. Powiadomienia po usuniętej wiadomości.** Usunięcie wiadomości pozostawiało powiadomienia prowadzące do nieistniejącego wpisu. Są usuwane w tej samej transakcji.
- **B28. Grupowanie wymazywało @wzmianki i przypisania.** Zwykła zmiana obserwowanego elementu mogła nadpisać ostatnie nieprzeczytane powiadomienie o wzmiance lub przypisaniu. Grupowane są zwykłe aktualizacje; wzmianki i przypisania zachowują własną treść.

### Status, Planner, Kalendarz i Moja praca

- **B29. Częściowy zapis Statusu i przekazania statusu.** Błąd odpowiedzialnego lub zakresu sekcji mógł pozostawić niekompletny rekord. Wprowadzono atomowy zapis.
- **B30. Niepełny zapis danych kalendarza.** Zapis adnotacji wraz z zakresami oraz wielokrotnych przypięć elementów jest atomowy. Jeden nieprawidłowy element nie pozostawia częściowo przypiętej listy.
- **B31. Brak zadań i punktów mających tylko jedną datę w kalendarzu.** Sam deadline lub sam start jest pokazywany jako zdarzenie jednodniowe. Rekord bez obu dat nadal nie trafia do kalendarza samoczynnie.
- **B32. Nieskuteczne ręczne przypięcie zadania do dnia.** Zadanie bez pary start–deadline nie pojawiało się mimo przypięcia. Jawne przypięcie jest pokazywane pod wybraną datą, bez zmieniania terminów zadania.
- **B33. Przyjmowanie nieistniejących dat.** Weryfikowano jedynie format tekstu, więc np. 30 lutego trafiał do danych. Sprawdzana jest rzeczywista data, również w latach przestępnych; komunikat walidacji zakresu snapshotu został zachowany.
- **B34. Niekompletny „Mój plan manpoweru”.** Brakowało urlopów, dni wolnych, komentarzy dnia i kodu wybranego auta. Transport odczytywany jest globalnie, niezależnie od projektu, który pierwotnie go zapisał.
- **B35. Inne kafelki w Mojej pracy niż w Plannerze.** Oba widoki używają tego samego mechanizmu segmentów projektu i transportu oraz kolejności aktywności. Ujednolicono kolory, tekstury offline/nocy, wypełnienie i centrowanie etykiet. Urlopy i wolne mają własne kafelki; dodano przewijanie planu w wąskim oknie i wskaźnik komentarzy.
- **B36. Zaniżone ukończenie Statusu w Mojej pracy.** Licznik oraz lista najbliższych punktów respektują stany oznaczone w konfiguracji jako ukończone, zamiast sprawdzać wyłącznie literalne `Done`.
- **B37. Brak autora/daty ukończenia własnego stanu.** Zależności rozpoznawały własny stan jako ukończony, ale wyszukiwanie zdarzenia ukończenia znało tylko `Done`/`N/A`. Korzysta teraz z konfiguracji stanów ukończonych.

### Mechanizmy wspólne

- **B38. Wielokrotne wysłanie formularza.** Ponowny submit podczas trwającego zapisu mógł utworzyć drugi rekord. Formularz ma blokadę zapisu i wyłączony przycisk do zakończenia operacji.
- **B39. Opóźniony zapis oddziaływał na inne okno.** Zakończenie zapisu wcześniej otwartego zadania mogło zamknąć kolejny rekord albo odświeżyć jego zdjęcia. Wynik jest przypisany do źródłowego okna; identyfikator zapisanego rekordu jest zachowany także przed dalszymi operacjami formularza.
- **B40. Opóźniona oś czasu, komentarz lub blokada nadpisywały inny rekord.** Odpowiedzi asynchroniczne sprawdzają tożsamość okna przed zmianą widoku, komentarza, trybu edycji i historii.
- **B41. Mieszanie konfiguracji po przełączeniu projektu.** Spóźniona odpowiedź ze starego projektu mogła trafić do nowej pamięci podręcznej. Wydzielony mechanizm cache zapisuje odpowiedź wyłącznie do instancji, która rozpoczęła żądanie; zachowuje unieważnianie, czas ważności i współdzielenie trwających odczytów.
- **B42. Niespójny rozmiar zakładek Priorytetów.** Po wprowadzeniu kompaktowego przełącznika widoków zakładki Centrum operacyjnego pozostawały wyższe. Mają teraz tę samą minimalną wysokość i odstępy wewnętrzne.
- **B43. Zasłanianie Plannera na telefonie.** Rozbudowany przypięty panel managerski pokrywał znaczną część ekranu i utrudniał kliknięcie komórki. Belki na małym ekranie są przewijane poziomo i pozostają kompaktowe, a wysokość obszaru planu uwzględnia nagłówek. Sumy poszczególnych projektów nie nakładają się już pionowo jako kolejne przypięte stopki; przypięta pozostaje suma ogólna.

## Tematy wymagające decyzji — bez wdrożenia

| ID / priorytet | Obserwacja | Proponowane rozwiązanie i potrzebna decyzja |
| --- | --- | --- |
| D01 / wysoki | Zadanie może być „Gotowe” z nieukończoną checklistą. Ręczny stan kamienia milowego również może różnić się od postępu powiązań. | Wymagać ukończenia kontroli albo świadomego wyjątku z uzasadnieniem. Dla kamienia milowego rozdzielić „postęp działań” i „akceptację kamienia”. |
| D02 / wysoki | Zapis planowanych terminów w szkicu odprawy może nadal zmieniać terminy źródłowych rekordów. | Oddzielić deadline planu odprawy od deadline’u zadania/punktu. Uzgodnić, czy synchronizacja następuje przy publikacji, zatwierdzeniu podsumowania czy osobnym poleceniu. B24 usuwa komentarz z samej edycji opisu, nie zmienia tej reguły terminów. |
| D03 / wysoki | Odprawy i zależności zewnętrzne nie mają takiej samej ochrony przed równoczesnym zapisem jak podstawowe rekordy pracy. | Dodać wersję rekordu, odpowiedź 409 i porównanie zmian zamiast nadpisania nowszego planu. Uzgodnić sposób scalania konfliktów. |
| D04 / wysoki | Wybrany projekt jest częścią sesji API. Dwie karty przeglądarki z tą samą sesją mogą przełączać wspólny kontekst. | Jawny identyfikator projektu w każdym żądaniu oraz sprawdzenie uprawnień po stronie serwera. B41 naprawia cache przeglądarki, nie zmienia kontraktu sesji. |
| D05 / wysoki | Niepełna zależność dodana do już rozpoczętego/ukończonego rekordu albo ponownie otwarty poprzednik nie muszą cofnąć jego stanu. | Uzgodnić: blokada takiej operacji, ostrzeżenie z wyjątkiem czy automatyczne ponowne otwarcie. Nie zmieniano samoczynnie ukończonych rekordów. |
| D06 / średni | Pominięcie cyklu usuwa bieżący rekord, a więc również jego zdjęcia i dostęp do części powiązań. To obecny, wcześniej przyjęty model. | Seria z wystąpieniami „Pominięte”, bez kasowania historii. Potrzebna akceptacja zmiany sposobu przechowywania i prezentacji. |
| D07 / średni | Cykl miesięczny 31.01 → 28.02 może dalej prowadzić do 28.03. Ukończenie mocno zaległego zadania może utworzyć kolejny zaległy termin. | Uzgodnić kotwicę dnia miesiąca i politykę nadrabiania: każde wystąpienie czy pierwszy przyszły termin. |
| D08 / średni | „Tablica” otwartych punktów jest w praktyce widokiem przypomnień i pomija punkty poza oknem ostrzegawczym. | Nazwać ją „Przypomnienia” albo przygotować faktyczną tablicę stanów, a przypomnienia zachować osobno. |
| D09 / średni | Status zależności `resolved` jest prezentowany jako „Odpowiedź otrzymana”, podobnie jak `responded`. | Rozróżnić otrzymaną odpowiedź od zakończonej komunikacji, np. etykietą „Zakończona”. Uzgodnić archiwum i domyślną widoczność zamkniętych zależności. |
| D10 / średni | Zmiana „Oczekiwanie na” może zachować kontakt i terminy poprzedniego działu; ponowne otwarcie punktu zachowuje zakończoną zależność. | Wprowadzić jawny nowy etap komunikacji, z zachowaniem wcześniejszej historii i świadomym wyborem kontaktu/terminów. |
| D11 / średni | Edycja krytycznej wiadomości nie wymaga ponownego potwierdzenia od osób, które zaakceptowały starszą treść. | Potwierdzenia przypisywać do wersji publikacji. Uzgodnić, które zmiany są istotne i kto musi czytać ponownie. |
| D12 / średni | Powiadomienie o usunięciu zadania/punktu jest potrzebne, ale jego odnośnik prowadzi do usuniętego rekordu. | Podgląd nieedytowalnego snapshotu z nazwą, autorem i powodem usunięcia. Nie usuwać tego powiadomienia, bo realizuje regułę informowania Lidera/autora. |
| D13 / średni | Zmiana właściciela otwartego punktu nie ma identycznego powiadomienia jak przypisanie zadania. | Ujednolicić regułę powiadamiania o nowym przypisaniu; zatwierdzić odbiorców i grupowanie. |
| D14 / średni | Nowa zwykła aktualizacja obserwowanego elementu może anulować odłożenie jego wcześniejszego powiadomienia. | Uzgodnić, czy „Przypomnij później” obowiązuje cały rekord, czy wyłącznie zestaw zmian już widziany w chwili odłożenia. |
| D15 / średni | Etykieta odpowiedzialnych za zadanie łączy odpowiedzialnych głównych i wykonawców podzadań. Formularz głównych odpowiedzialnych pokazuje tylko pierwszą z tych grup. | Rozdzielić prezentację „Odpowiedzialni za zadanie” / „Wykonawcy podzadań”, zachowując obecną logikę przypisania. |
| D16 / średni | Moja praca agreguje bieżący projekt i projekty zaplanowane w najbliższych 14 dniach. Własne zadanie z innego projektu bez takiego planu może nie wejść do tej kolejki. | Uzgodnić domyślny zakres: wszystkie dostępne projekty czy zakres Plannera. Można rozdzielić „Moje działania” i „Kontekst najbliższego planu”. |
| D17 / średni | Lista zadań i lista otwartych punktów mają różne kolumny oraz różne domyślne traktowanie ukończonych pozycji. | Wspólny zestaw opcjonalnych kolumn i filtrów, w tym priorytet/start dla punktów; jednoznaczny przełącznik „Pokaż ukończone”. |
| D18 / średni | PATCH częściowo zachowuje pominięte pola, a częściowo zastępuje je pustymi wartościami. Normalny formularz wysyła pełny rekord. | Jawny model częściowych zmian i wersjonowanie wszystkich operacji, w tym usuwania/pominięcia cyklu. Nie przeprojektowywano całego API w ramach poprawek. |
| D19 / średni | Nieaktywna osoba przypisana historycznie może utrudnić późniejszy zapis rekordu. | Kolejka ponownego przypisania albo możliwość zachowania niezmienionego historycznego odpowiedzialnego. Nie usuwać go samoczynnie. |
| D20 / średni | Powiadomienia obserwujących potrafią zawierać techniczne nazwy pól, np. `due_date`. | Wspólny słownik nazw i semantyczna lista „co było → co jest” dla historii, osi czasu i powiadomień. Uzgodnić szczegółowość wiadomości. |
| D21 / wysoki przy dużych projektach | Odczyty list i Mojej pracy nadal wykonują wiele zapytań zależnych od liczby rekordów; klient pobiera pełne listy. | Zbiorcze odczyty powiązań, filtrowanie/paginacja na serwerze i osobne wyszukiwanie do selektorów powiązań. Zachować kontekst elementów poza aktualną stroną. Pomiar poniżej. |
| D22 / średni | Zapis rekordu i przesłanie zdjęć pozostają oddzielnymi żądaniami. Możliwy jest poprawnie zgłoszony częściowy sukces: zadanie zapisane, część zdjęć nie. | Zachować obecne bezpieczne ponawianie albo uzgodnić zapis wieloetapowy z jawnym statusem załączników. Nie obiecywać transakcji obejmującej kilka żądań HTTP. |
| D23 / niższy | Część tabel/wierszy używa klikalnych kontenerów, a nie wspólnego komponentu przycisku/odnośnika. Istnieją też starsze reguły CSS dla poprzednich kafelków. | Dalszy podział modułów i CSS oraz wspólne elementy obsługi klawiatury, filtrów, popupów i tooltipów. B17 naprawia potwierdzony błąd klawiatury kamienia milowego. |
| D24 / średni | Starsze automatyczne komentarze z edycji szkiców odpraw mogły już zostać zapisane jako zwykłe komentarze. Nie mają osobnego identyfikatora wersji planu. | Przygotować listę kandydatów do uporządkowania i zatwierdzić ją przed zmianą danych. Poprawka zapobiega nowym takim wpisom; nie usuwa automatycznie wcześniejszych komentarzy użytkowników. |

Rekomendowana kolejność dalszych decyzji: **D02 → D03/D04 → D01/D05 → D21 → pozostałe ujednolicenia**. Cele pozostają kamieniami milowymi.

## Pomiar odczytów

Izolowana baza: jeden sterownik, 100 zadań i 100 otwartych punktów, brak zdjęć i rozbudowanej historii. Mediana pięciu odczytów; liczba przygotowanych instrukcji SQL liczona bez operacji tworzenia fixture. To pomiar lokalny, nie czas odpowiedzi Railway ani przeglądarki.

| Odczyt | Liczba instrukcji SQL | Mediana |
| --- | ---: | ---: |
| Lista 100 zadań | 1301 | 33,92 ms |
| Lista 100 otwartych punktów | 901 | 27,61 ms |
| Moja praca przy tych danych | 2213 | 99,15 ms |

Niski czas na małej lokalnej bazie nie usuwa problemu liczby odczytów. W pierwszej kolejności warto zbiorczo pobierać checklisty, przypisania, komentarze, powiązania i hierarchię; nie zwiększać tylko limitów list.

## Weryfikacja

- **Baza, API i moduły wspólne: 128/128 testów**, `npm test`. W tym 40 nowych regresji rekordów i komunikacji, 4 regresje cache oraz dodatkowy test prywatności przez rzeczywiste endpointy API.
- **Interfejs: 150 różnych przypadków**, czyli 50 scenariuszy w rozdzielczościach 1440×900, 1280×720 i 390×844. Wykonano pełny przebieg 147 przypadków, a po poprawkach ukierunkowane powtórzenie 39 przypadków i końcowe 3 sprawdzenia Mojej pracy. Wszystkie przypadki, które początkowo nie przeszły, uzyskały wynik pozytywny po poprawkach; nowy test opóźnionej osi czasu sprawdzono na wszystkich trzech rozdzielczościach.
- Sprawdzono m.in. zdjęcia/Ctrl+V, kontrast motywów, filtry, tablice Statusu i Pivot, zapis konfiguracji, kopiowanie i usuwanie w Plannerze, RAW, snapshoty, godziny, kalendarz oraz zagnieżdżone okna. Porównanie kafelków Mojej pracy z Plannerem obejmuje również wszystkie 10 motywów.
- Poprawiono niezależność fixture testu grupowania Statusu: tworzy własną tablicę z dwoma sterownikami. Test wymiarów czeka na stabilny element po odświeżeniu SSE. Assercje układu i reguły biznesowe pozostały zachowane.
- W cięższym stanie danych po wielu scenariuszach odczyt widoku „Projekt” przekroczył początkowe 8 sekund oczekiwania testu układu. Test układu pozwala teraz poczekać do 20 sekund na dane; **nie jest to naprawa wydajności**. Optymalizacja odczytów pozostaje tematem D21.
- Kontrola składni zmienionych plików JavaScript i `git diff --check`: bez błędów.

Ograniczenia: automatyczne testy nie stanowią dowodu braku wszystkich błędów ani audytu rzeczywistych produkcyjnych danych. Przed zmianami reguł z sekcji D potrzebna jest decyzja właściciela produktu; nie wdrożono ich przy okazji napraw.
