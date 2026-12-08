# Struktura stylów

- `../styles.css` zawiera tokeny motywu, bazowe elementy interfejsu i komponenty współdzielone przez kilka modułów.
- `modules/themes.css` zawiera dziesięć palet wizualnych. Kolory stanów operacyjnych pozostają semantycznymi tokenami w pliku bazowym i nie zależą od motywu.
- `modules/meetings.css` zawiera cały wygląd odpraw: listę, edytor planu, podsumowanie i plan opublikowany w Informatorze.
- `modules/open-points.css` zawiera przełącznik Otwartych punktów, konfigurację „Oczekiwanie na” oraz widoki i historię zależności zewnętrznych.
- `modules/communication.css` zawiera globalne wyszukiwanie, wzmianki, preferencje powiadomień, digest i wspólną oś czasu rekordów.
- `modules/planner-snapshots.css` zawiera kompaktowe okno zarządzania, przywracania i porównywania snapshotów Plannera.

Reguła modułowa powinna mieć jedną definicję bazową. Zmiany dla szerokości ekranu pozostają na końcu tego samego pliku. Selektor modułu nie powinien być ponownie definiowany w `styles.css`.

- `modules/status-templates.css` zawiera wybór wariantu statusu, przypisania w hierarchii, porównanie i jawne mapowanie istniejących punktów.
