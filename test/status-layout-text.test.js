import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../database.js';
import { parseStatusLayoutText, serializeStatusLayoutText } from '../public/modules/status-layout-text.js';

const column = (name, role, type, description = '', tracked = 0) => ({
  name, column_role: role, field_type: type, description, include_in_progress: tracked
});

test('TXT round trip preserves text subpoints, basic descriptions, types and progress flags in every scope', () => {
  const columns = [
    column('Device Name', 'basic', 'text', 'Nazwa urządzenia'),
    column('MAC Address', 'subpoint', 'text', 'Adres MAC urządzenia'),
    column('Komentarz', 'subpoint', 'text'),
    column('Green', 'subpoint', 'status', 'Czy urządzenie działa?', 1),
    column('PN', 'subpoint', 'status', '', 0)
  ];
  const groups = [{ name: 'Hardware', description: '', columns, subgroups: [{ name: 'Napędy', description: '', columns }] }];
  const text = serializeStatusLayoutText(groups);
  assert.ok(text.includes('\tDevice Name\tNazwa urządzenia\r\n'));
  assert.ok(text.includes('\t\tMAC Address\tAdres MAC urządzenia\tNIE\tTEKST\r\n'));
  assert.ok(text.includes('\t\tGreen\tCzy urządzenie działa?\tTAK\tSTATUS\r\n'));
  const parsed = parseStatusLayoutText(text);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.groups, groups);
  assert.deepEqual(parseStatusLayoutText(serializeStatusLayoutText(parsed.groups)).groups, groups);
});

test('old TXT files remain supported and retain the existing type in the matching group or subgroup', () => {
  const text = 'Hardware\n\tDevice Name\n\t\tMAC Address\tAdres MAC\tNIE\nHardware\tNapędy\n\t\tKomentarz\t\tNIE\nSafety\n\t\tMAC Address\tTo jest status\tTAK';
  const existing = [{ name: 'Hardware', columns: [column('MAC Address', 'subpoint', 'text')], subgroups: [{ name: 'Napędy', columns: [column('Komentarz', 'subpoint', 'text')] }] }];
  const parsed = parseStatusLayoutText(text, existing);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.groups[0].columns[1].field_type, 'text');
  assert.equal(parsed.groups[0].subgroups[0].columns[0].field_type, 'text');
  assert.equal(parsed.groups[1].columns[0].field_type, 'status', 'a same-named field in a different group must not affect inference');
  assert.equal(parseStatusLayoutText(text).groups[0].columns[1].field_type, 'status', 'new legacy subpoints still default to status');
  const explicit = parseStatusLayoutText('Hardware\n\t\tMAC Address\tZmieniony typ\tNIE\tSTATUS', existing);
  assert.equal(explicit.groups[0].columns[0].field_type, 'status');
});

test('TXT rejects text progress flags and malformed indentation while preserving legacy descriptions', () => {
  assert.match(parseStatusLayoutText('Hardware\n\t\tMAC\tAdres\tTAK\tTEKST').errors[0], /Wiersz 2.*tekstowe/);
  assert.match(parseStatusLayoutText('Hardware\n\t\tMAC\tAdres\tMOŻE\tTEKST').errors[0], /TAK albo NIE/);
  assert.match(parseStatusLayoutText('Hardware\n  Device Name').errors[0], /tabulatorów, nie spacji/);
  assert.match(parseStatusLayoutText('Hardware\n\t\t\tTest').errors[0], /maksymalnie dwa/);
  const parsed = parseStatusLayoutText('Hardware\r\n\t\tGreen\tOpis\tz tabulatorem\tTAK\r\n');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.groups[0].columns[0].description, 'Opis z tabulatorem');
  assert.equal(parsed.groups[0].columns[0].include_in_progress, 1);
});

test('reimporting TXT and JSON layout keeps text column IDs and the user-entered values', () => {
  const directory = mkdtempSync(join(tmpdir(), 'plc-layout-text-'));
  Object.assign(process.env, { APP_USER: 'layout-admin', APP_PASSWORD: 'test-password', SEED_DEMO_DATA: 'false' });
  const repository = openDatabase(join(directory, 'test.db'));
  try {
    const admin = repository.me(repository.authenticate('layout-admin').id);
    const area = repository.saveControllerGroup(null, { name: 'Layout area' });
    const plc = repository.saveController(null, { leaf_code: 'LAYOUT_PLC', group_id: area.id });
    const group = repository.saveStatusGroup(null, { name: 'Hardware' });
    const basic = repository.saveStatusColumn(group.id, null, null, column('Device Name', 'basic', 'text', 'Nazwa urządzenia'));
    const text = repository.saveStatusColumn(group.id, null, null, column('MAC Address', 'subpoint', 'text', 'Adres MAC'));
    const status = repository.saveStatusColumn(group.id, null, null, column('Green', 'subpoint', 'status', 'Test urządzenia', 1));
    const point = repository.saveStatus(null, {
      hierarchy_target: `controller:${plc.code}`, status_group_id: group.id,
      matrix_values: { [basic.id]: 'SINAMICS', [text.id]: 'de:ad:be:ef', [status.id]: 'Done' }
    }, admin);
    const groups = () => repository.config().status_groups.filter(item => item.id === group.id);
    const original = groups()[0].columns;
    const txt = serializeStatusLayoutText(groups());
    repository.importStatusLayout(parseStatusLayoutText(txt).layout);
    // Historical files have no type marker. They must not corrupt an existing text field.
    repository.importStatusLayout(parseStatusLayoutText(txt.replaceAll('\tTEKST', '').replaceAll('\tSTATUS', ''), groups()).layout);
    repository.importStatusLayout(JSON.parse(JSON.stringify({ format: 'plc-status-layout', version: 1, groups: groups() })));
    assert.deepEqual(groups()[0].columns.map(item => [item.id, item.name, item.column_role, item.field_type, item.description, item.include_in_progress]),
      original.map(item => [item.id, item.name, item.column_role, item.field_type, item.description, item.include_in_progress]));
    const saved = repository.status('all', admin).find(item => item.id === point.id);
    assert.equal(saved.matrix_values[basic.id], 'SINAMICS');
    assert.equal(saved.matrix_values[text.id], 'de:ad:be:ef');
    assert.equal(saved.matrix_values[status.id], 'Done');
    assert.equal(saved.status, 'Done', 'text values must never reduce completion');
  } finally { repository.close(); rmSync(directory, { recursive: true, force: true }); }
});
