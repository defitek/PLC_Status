// TXT layout format shared by the UI and round-trip regression tests.
export function parseStatusLayoutText(source, existingGroups = []) {
  const groups = []; const errors = []; let currentGroup = null; let existingScope = null;
  const sameName = (left, right) => String(left || '').toLocaleLowerCase('pl') === String(right || '').toLocaleLowerCase('pl');
  const groupNames = new Set(); const columnNames = new Map();
  String(source || '').replace(/\r\n?/g, '\n').split('\n').forEach((rawLine, index) => {
    const lineNumber = index + 1;
    if (!rawLine.trim()) return;
    const leadingTabs = rawLine.match(/^\t*/)?.[0].length || 0;
    if (/^ +\S/.test(rawLine) || /^\t+ +\S/.test(rawLine)) {
      errors.push(`Wiersz ${lineNumber}: do definiowania poziomu użyj tabulatorów, nie spacji.`); return;
    }
    if (leadingTabs > 2) { errors.push(`Wiersz ${lineNumber}: dozwolone są maksymalnie dwa tabulatory na początku.`); return; }
    const content = rawLine.slice(leadingTabs);
    if (leadingTabs === 0) {
      if (content.includes('\t')) {
        const parts = content.split('\t').map(part => part.trim());
        const parent = groups.find(group => group.name.toLocaleLowerCase('pl') === parts[0].toLocaleLowerCase('pl'));
        if (parts.length !== 2 || !parts[1] || !parent) { errors.push(`Wiersz ${lineNumber}: podgrupa wymaga istniejącej grupy i nazwy podgrupy rozdzielonych tabulatorem.`); return; }
        if (parent.subgroups.some(subgroup => subgroup.name.toLocaleLowerCase('pl') === parts[1].toLocaleLowerCase('pl'))) { errors.push(`Wiersz ${lineNumber}: podgrupa występuje więcej niż raz.`); return; }
        currentGroup = { name: parts[1], description: '', columns: [] };
        existingScope = (existingGroups.find(group => sameName(group.name, parent.name))?.subgroups || []).find(subgroup => sameName(subgroup.name, parts[1]));
        parent.subgroups.push(currentGroup); columnNames.set(currentGroup, new Set()); return;
      }
      const name = content.trim(); const normalized = name.toLocaleLowerCase('pl');
      if (!name) { errors.push(`Wiersz ${lineNumber}: podaj nazwę grupy.`); return; }
      if (groupNames.has(normalized)) { errors.push(`Wiersz ${lineNumber}: grupa „${name}” występuje w imporcie więcej niż raz.`); return; }
      groupNames.add(normalized);
      currentGroup = { name, description: '', columns: [], subgroups: [] };
      existingScope = existingGroups.find(group => sameName(group.name, name));
      groups.push(currentGroup); columnNames.set(currentGroup, new Set()); return;
    }
    if (!currentGroup) { errors.push(`Wiersz ${lineNumber}: najpierw podaj grupę bez tabulatora.`); return; }
    const usedNames = columnNames.get(currentGroup);
    if (leadingTabs === 1) {
      const [rawName, ...details] = content.split('\t');
      const name = rawName.trim(); const normalized = name.toLocaleLowerCase('pl');
      if (!name) { errors.push(`Wiersz ${lineNumber}: podaj nazwę kolumny podstawowej.`); return; }
      if (usedNames.has(normalized)) { errors.push(`Wiersz ${lineNumber}: element „${name}” jest już zdefiniowany w grupie „${currentGroup.name}”.`); return; }
      usedNames.add(normalized);
      currentGroup.columns.push({ name, description: details.join(' ').trim(), column_role: 'basic', field_type: 'text', include_in_progress: 0 });
      return;
    }
    const fields = content.split('\t');
    if (fields.length < 3) { errors.push(`Wiersz ${lineNumber}: podpunkt wymaga nazwy, opisu oraz wartości TAK albo NIE, rozdzielonych tabulatorami.`); return; }
    const typeLabel = fields.at(-1).trim().toLocaleUpperCase('pl');
    const explicitType = fields.length >= 4 && ['TEKST', 'STATUS'].includes(typeLabel);
    if (explicitType) fields.pop();
    const name = fields.shift().trim(); const progressFlag = fields.pop().trim().toLocaleUpperCase('pl'); const description = fields.join(' ').trim();
    const normalized = name.toLocaleLowerCase('pl');
    if (!name) { errors.push(`Wiersz ${lineNumber}: podaj nazwę podpunktu statusowego.`); return; }
    if (!['TAK', 'NIE'].includes(progressFlag)) { errors.push(`Wiersz ${lineNumber}: flaga postępu musi mieć wartość TAK albo NIE; po niej można podać typ TEKST lub STATUS.`); return; }
    const existingColumn = (existingScope?.columns || []).find(column => sameName(column.name, name));
    // Older exports lacked a type. Preserve an existing field instead of converting it.
    const fieldType = explicitType ? (typeLabel === 'TEKST' ? 'text' : 'status') : existingColumn?.field_type === 'text' ? 'text' : 'status';
    if (explicitType && fieldType === 'text' && progressFlag === 'TAK') { errors.push(`Wiersz ${lineNumber}: pole tekstowe nie może być wliczane do postępu. Ustaw NIE przed TEKST.`); return; }
    if (usedNames.has(normalized)) { errors.push(`Wiersz ${lineNumber}: element „${name}” jest już zdefiniowany w grupie „${currentGroup.name}”.`); return; }
    usedNames.add(normalized);
    currentGroup.columns.push({ name, description, column_role: 'subpoint', field_type: fieldType, include_in_progress: fieldType === 'status' && progressFlag === 'TAK' ? 1 : 0 });
  });
  if (!groups.length && !errors.length) errors.push('Wklej co najmniej jedną grupę wraz z jej kolumnami.');
  return { groups, errors, layout: { format: 'plc-status-layout', version: 1, exported_at: new Date().toISOString(), groups } };
}

export function serializeStatusLayoutText(groups) {
  const cleanCell = value => String(value || '').replace(/[\t\r\n]+/g, ' ').trim();
  const lines = [];
  const appendColumns = columns => {
    for (const column of columns || []) {
      const role = column.column_role || (column.field_type === 'text' ? 'basic' : 'subpoint');
      const name = cleanCell(column.name); const description = cleanCell(column.description);
      if (role === 'basic') lines.push(`\t${name}${description ? `\t${description}` : ''}`);
      else {
        const text = column.field_type === 'text';
        lines.push(`\t\t${name}\t${description}\t${!text && Number(column.include_in_progress) ? 'TAK' : 'NIE'}\t${text ? 'TEKST' : 'STATUS'}`);
      }
    }
  };
  for (const group of groups) {
    lines.push(cleanCell(group.name)); appendColumns(group.columns);
    for (const subgroup of group.subgroups || []) {
      lines.push(`${cleanCell(group.name)}\t${cleanCell(subgroup.name)}`); appendColumns(subgroup.columns);
    }
  }
  return lines.join('\r\n') + '\r\n';
}
