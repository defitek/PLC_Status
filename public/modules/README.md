# Moduły aplikacji przeglądarkowej

- `../app.js` inicjalizuje aplikację i składa widoki funkcjonalne.
- `status-configurator.js` obsługuje wybór tablicy i zakresu, drzewo grup, menu operacji oraz zapisywaną kolejność.
- `status-columns.js` obsługuje edycję kolumn bezpośrednio w tabeli, lokalne szkice, anulowanie i wspólny zapis zmienionych pól.
- `status-defaults.js` obsługuje edytor wierszy w panelu, lokalne szkice, wybór sterowników, podgląd i zapis.
- `status-boards.js` obsługuje tablice statusu i operacje importu oraz kopiowania.
- `table-tools.js` obsługuje sortowanie, filtrowanie, widoczność kolumn oraz zapisane widoki tabel.

Moduły otrzymują stan i funkcje aplikacji przez jawnie przekazany obiekt zależności. Dzięki temu nie importują `app.js` i nie tworzą cykli zależności.
