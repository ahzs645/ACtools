import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';

const compiled = await build({
  stdin: {
    contents: `export {AlayaCareClient} from './packages/ac-core/src/session/AlayaCareClient.ts';
      export {buildClientChartImportPreview} from './packages/ac-core/src/shared/clientChartImport.ts';
      export {EmployeeService} from './packages/ac-core/src/external/employeeService.ts';
      export {MemoryStore} from './packages/ac-core/src/platform.ts';`,
    resolveDir: process.cwd()
  },
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent'
});
const {AlayaCareClient, buildClientChartImportPreview, EmployeeService, MemoryStore} =
  await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'));

const origin = 'https://fixture.uat.alayacare.ca';

test('chart exports report a replayed page and the clone omits source contact and address', async () => {
  const writes = [];
  const client = new AlayaCareClient({
    origin, getHref: () => origin + '/#/clients/1/overview',
    fetch: async (url, options) => {
      const {pathname} = new URL(url);
      if (options?.method === 'POST') {
        writes.push(JSON.parse(options.body));
        return Response.json({id: 21});
      }
      if (pathname === '/api/v1/patients/1') return Response.json({id: 1, guid: 11, full_name: 'Synthetic Example'});
      if (pathname.endsWith('/demographics')) return Response.json({
        email: 'source@example.invalid', phone_main: '555 0100', full_address: {address_line_1: 'Source Address'}, language: 'English'
      });
      if (pathname.endsWith('/status_events')) return Response.json({items: [{id: 3}], total_pages: 2, count: 2});
      return Response.json({items: [], total_pages: 0, count: 0});
    }
  });
  const snapshot = await client.exportActiveClientChart(true, 1);
  assert.equal(snapshot.sections.statusHistory.complete, false);
  assert.deepEqual(snapshot.sections.statusHistory.data.items, [{id: 3}]);
  assert.match(snapshot.sections.statusHistory.warnings.join(' '), /repeated/);
  const preview = buildClientChartImportPreview(snapshot);
  assert.deepEqual(preview.profile.data, {language: 'English'});
  assert(!JSON.stringify(preview).includes('source@example.invalid'));
  client.getClientChartWriteDestinations = async () => ({groups: [{id: 72, name: 'Test group'}], costCentres: []});
  await client.importClientChart({
    confirmedSynthetic: true, confirmedCreate: true, sourceTenantOrigin: origin,
    targetFirstName: 'Test', targetLastName: 'Example', birthday: '2000-01-01', gender: 'O',
    healthCard: 'SYNTHETIC', destinationGroupIds: [72], profileData: {language: 'English', address: 'Source Address', groups: [74]}
  });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].language, 'English');
  assert.deepEqual(writes[0].groups, [72]);
  assert(!Object.hasOwn(writes[0], 'address'));
});

test('Connector health keeps available results and marks unavailable counts and history', async () => {
  const connectorOrigin = 'https://connector.alayacare.ca';
  const client = new AlayaCareClient({
    origin: connectorOrigin, getHref: () => connectorOrigin + '/5',
    fetch: async url => {
      const {pathname} = new URL(url);
      if (pathname === '/api/v2/teams/5') return Response.json({team: {name: 'Test team'}});
      if (pathname === '/api/v2/scenarios/6') return Response.json({scenario: {id: 6, name: 'Test scenario', isActive: true}});
      return Response.json({}, {status: 403});
    }
  });
  const health = await client.getConnectorScenarioHealth(6);
  assert.equal(health.scenario.id, 6);
  assert.equal(health.incompleteExecutionCount, undefined);
  assert.deepEqual(health.runs, []);
  assert.equal(health.warnings.length, 3);
});

test('employee mapping requires review when two same-name targets have different IDs', async () => {
  const platform = {local: new MemoryStore(), session: new MemoryStore(),
    fetch: async url => {
      const {pathname} = new URL(url);
      if (pathname.endsWith('/groups')) return Response.json({items: [{id: 9, name: 'Scheduling'}, {id: 10, name: 'scheduling'}]});
      if (pathname.endsWith('/roles')) return Response.json({items: [{id: 20, name: 'Reviewer'}]});
      return Response.json({items: []});
    }};
  const employees = new EmployeeService(platform);
  await employees.credentials.store(origin, {publicKey: 'fixture', privateKey: 'fixture'}, false);
  const result = await employees.planCopy({targetOrigins: [origin],
    employee: {id: 1, first_name: 'Synthetic', last_name: 'Employee', groups: [{id: 2, name: 'Scheduling'}],
      roles: [{id: 3, name: 'Reviewer'}]}});
  assert.equal(result.plans[0].ready, false);
  assert.equal(result.plans[0].mappings.find(row => row.kind === 'groups').targetId, null);
  assert.equal(result.plans[0].mappings.find(row => row.kind === 'roles').targetId, 20);
});
