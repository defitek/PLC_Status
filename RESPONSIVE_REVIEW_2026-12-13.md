# Przegląd responsywności okien i modułów

Zakres: 22 okna zadeklarowane w `public/index.html` oraz dynamiczne okno snapshotów Plannera. Współdzielone okna sprawdzane są w różnych zastosowaniach, również otwierane nad innymi popupami. Przegląd dotyczy układu; nie zmienia zaakceptowanych procesów pracy.

## Poprawione problemy

- Proste potwierdzenia korzystały z szerokości pełnego formularza. Mają osobny, kompaktowy rozmiar.
- Formularze z jednym polem zajmowały niepotrzebnie dużo miejsca. Dopasowano ich szerokość.
- Checklisty, listy elementów grup funkcyjnych i podsumowanie dzienne dziedziczyły zbyt szerokie okna. Otrzymały rozmiary odpowiednie do zawartości.
- Puste listy wyboru wymuszały minimalną wysokość 240 px. Usunięto tę pustą przestrzeń.
- Podsumowanie dzienne wymuszało minimalną wysokość 520 px. Usunięto ją.
- Długie formularze rekordów i akcji były ściskane w dodatkowym obszarze przewijania. Teraz wykorzystują wysokość popupu, który zapewnia przewijanie.
- Na telefonie edytor dnia Plannera ściskał listę pracy i transportów pod panelami korekt, obcinając widoczne pola. Formularz może teraz rosnąć do naturalnej wysokości i przewijać się w popupie; usunięto również pionową bazę flex dla opisu przycisków dodawania.
- Filtry w oknach wyboru powiązanych elementów nie dopasowywały się do szerokości telefonu. Na wąskim ekranie są układane pionowo.
- Pole dodawania elementów listy grupy funkcyjnej i jego przycisk nie miały wygodnego układu mobilnego. Na telefonie są umieszczone w kolejnych wierszach.
- Długie nagłówki i przycisk powrotu mogły wymuszać szerokość formularza. Dopuszczono zawijanie tekstu.
- W szczegółach zależności i odpraw pozostawała pusta przestrzeń mimo automatycznej wysokości popupu. Przyczyną były `height: auto` przy pozycjonowaniu modalnym oraz `flex: 1` wewnętrznego kontenera. Zastosowano `height: fit-content` i naturalną wysokość kontenera treści.
- Ukryte natywne checkboxy uprawnień użytkowników były pozycjonowane względem całego popupu, poza przewijaną tabelą. Na telefonie powodowały przepełnienie o 333 px. Powiązano ich pozycjonowanie z etykietą pola; przewijanie pozostaje wyłącznie w tabeli.
- Podczas otwierania porównania KPI występował błąd JavaScript: kod traktował obiekt trendów jako tablicę. Okno korzysta teraz z tygodniowej serii, zachowując obsługę starszej tablicowej postaci danych.

Wcześniejszy commit `46394d2` rozszerzył konfigurator na szerokość strony i dopasował rozmiary jego paneli. Obecny przegląd rozszerza sprawdzenie na pozostałe okna aplikacji.

## Pokrycie

| Obszar | Sprawdzone okna i warianty |
| --- | --- |
| Status | Dodawanie i edycja punktów, dodawanie zbiorcze, konfigurator i jego panele, grupy/kolumny/podpunkty, zestawy stanów, import/kopiowanie, Pivot |
| Praca | Zadania, otwarte punkty, kamienie milowe, checklisty, wybór powiązań i elementów kamienia milowego, przechodzenie między powiązanymi rekordami |
| Zależności | Wybór punktu, konfiguracja zależności, szczegóły i okna otwierane nad szczegółami |
| Odprawy | Przygotowanie planu, podsumowanie, plan publiczny, wybór tematów, szczegóły zadania nad odprawą |
| Komunikacja | Formularz wiadomości, jej szczegóły, przekazanie statusu, powiązania, podsumowanie dzienne |
| Planner | Dzień pracy z pracą i transportem, historia, zmiany do przekazania, zapotrzebowanie, statystyki, wykresy, snapshoty i ich zakładki, RAW |
| Kalendarz | Adnotacja, lista adnotacji, filtry |
| Konfiguracja | Wszystkie panele otwierane z konfiguratora, formularze kont i sterowników, punkty i listy grup funkcyjnych |
| Pozostałe | Wybór projektu, wybór motywu, eksport, potwierdzenia, hasło, bezpieczeństwo konta, szczegóły KPI i porównanie obszarów |

## Automatyczna weryfikacja

`e2e/dialog-layout.spec.js` otwiera rzeczywiste renderery okien i sprawdza:

- pozostawanie całej ramki w obszarze ekranu;
- brak poziomego wypływania formularzy poza popup;
- dopasowanie wysokości szczegółów do zawartości;
- zachowanie okna źródłowego podczas otwierania kolejnego popupu;
- odwiedzenie każdego typu okna zadeklarowanego w aplikacji (konfigurator ma osobny test wszystkich paneli).

Profile: desktop 1440 × 900, laptop 1280 × 720, telefon 390 × 844. Osobny test konfiguratora dodatkowo sprawdza szerokości 1920, 1440, 1280 i 390 px. Testy istniejących przepływów obejmują wypełnione rekordy, konfiguracje, tabele oraz okna zagnieżdżone. Przegląd obejmuje reprezentatywne warianty danych, nie każdą możliwą kombinację treści i uprawnień.

Szerokie tabele i wykresy zachowują czytelne minimalne szerokości oraz własne przewijanie. Nie ściskamy wszystkich kolumn do szerokości telefonu.

Wynik weryfikacji: pełny przebieg 156 scenariuszy zakończył się wynikiem 154/156. Usunięto wykryte przepełnienie panelu użytkowników; w drugim scenariuszu poprawiono oczekiwanie testu na zakończenie zapisu, zanim zamknie konfigurator. Końcowy przebieg 9 scenariuszy (pełny przegląd okien, konfigurator statusu oraz wszystkie panele konfiguracji na desktopie, laptopie i telefonie) zakończył się wynikiem 9/9. Kontrola składni JavaScript i `git diff --check` przeszły.
