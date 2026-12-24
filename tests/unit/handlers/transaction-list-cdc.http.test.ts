// Runs the two handlers through the real node-quickbooks library against a local
// server, to pin the method and URL that would reach QuickBooks. The client's
// endpoint is repointed, so no request can leave the machine whichever copy of
// axios the library loads.
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import http from 'http';
import type { AddressInfo } from 'net';
import QuickBooks from 'node-quickbooks';
import { mockQuickbooksClient, mockQuickbooksClientClass, resetAllMocks } from '../../mocks/quickbooks.mock';

jest.unstable_mockModule('../../../src/clients/quickbooks-client', () => ({
  quickbooksClient: mockQuickbooksClient,
  QuickbooksClient: mockQuickbooksClientClass,
}));

const { getQuickbooksTransactionList } = await import('../../../src/handlers/get-quickbooks-transaction-list.handler');
const { getQuickbooksChangedEntities } = await import('../../../src/handlers/get-quickbooks-changed-entities.handler');
const { withIntuitTid } = await import('../../../src/helpers/intuit-tid');

const requests: { method?: string; url: string }[] = [];
let reply: { status: number; data: unknown };
let endpoint: string;

const server = http.createServer((req, res) => {
  requests.push({ method: req.method, url: req.url! });
  res.writeHead(reply.status, { 'Content-Type': 'application/json', intuit_tid: 'tid-1', Connection: 'close' });
  res.end(JSON.stringify(reply.data));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3/company/`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const requestUrl = () => new URL(requests[0].url, endpoint);

describe('requests sent to QuickBooks', () => {
  beforeEach(() => {
    resetAllMocks();
    requests.length = 0;
    const client = new (QuickBooks as any)('id', 'secret', 'token', false, '123', true, false, null, '2.0', 'refresh');
    client.endpoint = endpoint;
    (mockQuickbooksClientClass.getInstance as any).mockResolvedValue(withIntuitTid(client));
  });

  it('reads the TransactionList report with a single GET', async () => {
    reply = { status: 200, data: { Columns: { Column: [] }, Rows: {} } };

    const result = await getQuickbooksTransactionList({
      start_date: '2026-10-01',
      end_date: '2026-10-31',
      account: '35',
      group_by: 'Transaction Type',
      columns: ['tx_date', 'is_cleared', 'olb_status'],
    });

    expect(result.isError).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('GET');
    const url = requestUrl();
    expect(url.pathname).toBe('/v3/company/123/reports/TransactionList');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      start_date: '2026-10-01',
      end_date: '2026-10-31',
      account: '35',
      group_by: 'Transaction Type',
      columns: 'tx_date,is_cleared,olb_status',
    });
  });

  it('reads change data capture with a single GET and an unambiguous time', async () => {
    reply = { status: 200, data: { CDCResponse: [{ QueryResponse: [{}] }] } };
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-24T12:00:00Z'));

    const result = await getQuickbooksChangedEntities({
      entities: ['Purchase', 'Deposit'],
      changed_since: '2026-12-20T09:00:00+01:00',
    });

    expect(result.isError).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('GET');
    const url = requestUrl();
    expect(url.pathname).toBe('/v3/company/123/cdc');
    expect(url.searchParams.get('entities')).toBe('Purchase,Deposit');
    expect(url.searchParams.get('changedSince')).toBe('2026-12-20T08:00:00Z');
  });

  it('surfaces an HTTP error with its intuit_tid', async () => {
    reply = { status: 400, data: { Fault: {} } };

    const result = await getQuickbooksTransactionList({});

    expect(result.isError).toBe(true);
    expect(result.error).toContain('status code 400 (intuit_tid: tid-1)');
  });
});
