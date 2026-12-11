# Przegląd Statusu — 11.12.2026

Przegląd obejmował konfigurator, widok zwykły i Pivot, filtrowanie, dziedziczenie kolumn, zestawy stanów, wyliczanie ukończenia, zapis punktów, punkty domyślne, kopiowanie, import/eksport i backupy. Weryfikacja została przeprowadzona na kodzie oraz bazach testowych. Nie jest to audyt danych znajdujących się na produkcji.

## Poprawione błędy

| Nr | Błąd i skutek | Poprawka |
|---|---|---|
| 1 | Po odznaczeniu Pivot formularz pomijał checkbox w żądaniu. Serwer odczytywał brak pola jako pozostawienie poprzedniego ustawienia. | Formularze grupy i podgrupy wysyłają jawnie `pivot_view: 0` albo `1`. Powrót do zwykłego widoku działa również po przeładowaniu strony. |
| 2 | Odznaczenie „Dostępny przy zmianie statusu” nie wyłączało stanu na listach — brak pola uruchamiał domyślną wartość serwera. | Formularz zapisuje jawne wartości obu flag stanu. Dotychczasowe wartości punktów pozostają zachowane. |
| 3 | Strzałki kolejności stanów korzystały z obsługi innego słownika. Kliknięcie nie porządkowało stanów. | Dodano prawidłowy wybór kolekcji stanów przy obsłudze strzałek. Kolejność nadal jest wspólna dla słownika projektu. |
| 4 | Paski postępu w Statusie uznawały za ukończone wyłącznie `Done` i `N/A`, ignorując własne stany oznaczone jako ukończone. | Postęp korzysta z `counts_as_done` w konfiguracji stanów. |
| 5 | Zmiana flagi ukończenia stanu nie aktualizowała zbiorczego stanu już istniejących punktów ani ich zależności. | Zapis definicji przelicza dotknięte punkty, uwzględnia zależności i zapisuje pochodne zmiany w historii z autorem operacji. Dane poszczególnych komórek pozostają bez zmian. Zapis odbywa się w jednej transakcji. |
| 6 | Zbiorczy stan punktu mógł uwzględniać zachowane komórki z poprzedniego układu, których nie było w aktualnym widoku. | Agregacja korzysta z efektywnych kolumn aktualnej grupy/podgrupy. Zachowane starsze wartości nie są usuwane, ale nie wpływają na wynik bieżącego układu. |
| 7 | Sam zapis Pivot lub opisu uruchamiał ponowne przeliczanie punktów. Mogło to zmienić stan i datę aktualizacji punktu, np. po automatycznym zwolnieniu blokady zależności. | Przeliczanie układu następuje przy zmianie źródła dziedziczenia. Zapis ustawienia widoku lub opisu nie zmienia punktów. |
| 8 | Błąd wyboru źródła dziedziczenia podczas tworzenia grupy/podgrupy mógł pozostawić częściowo utworzony element mimo zgłoszenia błędu. | Zapis zakresu jest chroniony transakcją z punktem zapisu. Nieudana operacja jest wycofywana w całości. |

Regresje odtwarzają m.in. wyłączenie Pivot dla grupy i podgrupy, zapis odznaczonych flag, zmianę kolejności, własny stan ukończony, przeliczenie zależności, zachowane komórki dawnego układu i błędne dziedziczenie. Dodatkowo sprawdzono istniejące przepływy Statusu oraz układ desktopowy, laptopowy i mobilny.

## Ocena konceptu

Zachowałbym strukturę **tablica → grupa/podgrupa → punkt → podpunkty**. Tablice rozdzielają etapy projektu, zestawy stanów definiują dostępne odpowiedzi, a Pivot zmienia orientację widoku. To wystarcza do różnych typów kontroli bez dodawania kolejnych modułów.

Największe ryzyka to szeroki wpływ konfiguracji na istniejące punkty, kilka osobnych zapisów jednego formularza oraz renderowanie dużych tablic naraz. Własne i dziedziczone układy, tekstowe i statusowe podpunkty oraz zestawy stanów tworzą wiele kombinacji, więc warto dalej utrzymywać testy obejmujące ich połączenia, a nie tylko pojedyncze przyciski.

## Propozycje — niewdrożone

1. **Podgląd wpływu konfiguracji.** Przed usunięciem kolumny, zmianą jej typu albo źródła dziedziczenia pokazywać liczbę dotkniętych punktów, zakresów i zapisanych wartości. Manager zobaczy konsekwencje przed zapisem.
2. **Jeden zapis całego punktu.** Formularz punktu obecnie zapisuje rekord, a następnie jego komórki osobnymi żądaniami. Jeden atomowy zapis po wcześniejszym zebraniu wymaganych komentarzy ograniczyłby ryzyko częściowego zapisu, gdy kolejny krok zostanie anulowany lub wystąpi błąd sieci.
3. **Wersje konfiguracji z podglądem różnic.** Oddzielić przywracanie układu od przywracania danych pracowników i chronić przed nadpisaniem zmian innego managera przy równoległej edycji grupy. Zmiana typu pola lub usunięcie kolumny wymagałyby jawnych zasad zachowania wartości przy powrocie do wcześniejszej wersji.
4. **Ładowanie i renderowanie dużych tablic partiami.** Przy dużych zakresach rozważyć sekcje per sterownik i wirtualizację wierszy/kolumn. Obliczenia i eksport muszą nadal obejmować pełny wybrany zakres, a nie tylko fragment widoczny na ekranie. Potrzebny byłby najpierw pomiar na reprezentatywnej liczbie punktów.
5. **Reguła ukończenia dla stanów systemowych — do ustalenia.** Obecna konfiguracja pozwala oznaczyć np. „Nigdy nie sprawdzone” lub „Zablokowany” jako ukończone. Warto ustalić, czy taka swoboda jest zamierzona, ponieważ wpływa na postęp i zwalnianie zależności. Nie ograniczono tej opcji: wymagałoby to decyzji o regułach projektu, a nie tylko poprawienia błędu technicznego.

Powyższe propozycje nie zostały zaimplementowane. Nie dodano nowych funkcji ani zbiorczej operacji modyfikującej dane produkcyjne podczas startu aplikacji.
