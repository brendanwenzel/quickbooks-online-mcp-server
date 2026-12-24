import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mockQuickbooksClient, mockQuickbooksClientClass, mockQuickBooksInstance, resetAllMocks } from '../../mocks/quickbooks.mock';

jest.unstable_mockModule('../../../src/clients/quickbooks-client', () => ({
  quickbooksClient: mockQuickbooksClient,
  QuickbooksClient: mockQuickbooksClientClass,
}));

const { getQuickbooksChangedEntities, parseChangedSince } = await import(
  '../../../src/handlers/get-quickbooks-changed-entities.handler'
);
const { GetChangedEntitiesTool } = await import('../../../src/tools/get-changed-entities.tool');

const NOW = Date.parse('2026-12-24T12:00:00Z');
const RECENT = '2026-12-20T00:00:00Z';

const object = (id: string, updated?: string, extra: Record<string, unknown> = {}) => ({
  Id: id,
  ...(updated ? { MetaData: { LastUpdatedTime: updated } } : {}),
  ...extra,
});

function respondWith(queryResponses: unknown[]) {
  mockQuickBooksInstance.changeDataCapture.mockImplementation((_entities: any, _since: any, cb: any) =>
    cb(null, { CDCResponse: [{ QueryResponse: queryResponses }], time: '2026-12-24T04:00:00-08:00' })
  );
}

beforeEach(() => {
  resetAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('parseChangedSince', () => {
  it.each([
    ['2026-12-20', '2026-12-20T00:00:00Z'],
    ['2026-12-20T09:30Z', '2026-12-20T09:30:00Z'],
    ['2026-12-20T09:30:15.250-08:00', '2026-12-20T17:30:15Z'],
    ['2026-12-20T09:30:00+01:00', '2026-12-20T08:30:00Z'],
    ['2026-11-24T12:00:00Z', '2026-11-24T12:00:00Z'],
  ])('converts %s to UTC', (input, expected) => {
    expect(parseChangedSince(input, NOW)).toEqual({ since: expected });
  });

  it.each(['yesterday', '2026-12-20T09:30:00', '2026-02-30', '2026-13-01', '2026-12-20T25:00:00Z', '2026-12-20&x=1'])(
    'rejects %s',
    (input) => {
      expect(parseChangedSince(input, NOW)).toEqual({ error: expect.stringContaining('not a valid ISO time') });
    }
  );

  it('refuses a time more than 30 days back and names the earliest one', () => {
    expect(parseChangedSince('2026-11-24T11:59:59Z', NOW)).toEqual({
      error: expect.stringMatching(/more than 30 days ago.*2026-11-24T12:00:00\.000Z/),
    });
  });

  it('refuses a time in the future', () => {
    expect(parseChangedSince('2026-12-25', NOW)).toEqual({ error: expect.stringContaining('in the future') });
  });

  it('uses the current time by default', () => {
    expect(parseChangedSince('2026-11-01')).toEqual({ error: expect.stringContaining('more than 30 days ago') });
  });
});

describe('getQuickbooksChangedEntities', () => {
  it('sends unique entities and the UTC time', async () => {
    respondWith([{}]);

    const result = await getQuickbooksChangedEntities({
      entities: ['Purchase', 'Deposit', 'Purchase'],
      changed_since: '2026-12-20T00:00:00-08:00',
    });

    expect(mockQuickBooksInstance.changeDataCapture).toHaveBeenCalledWith(
      ['Purchase', 'Deposit'],
      '2026-12-20T08:00:00Z',
      expect.any(Function)
    );
    expect(result.result).toEqual({
      changed_since: '2026-12-20T08:00:00Z',
      server_time: '2026-12-24T04:00:00-08:00',
      total_changes: 0,
      truncated: false,
      api_limit_reached: false,
      entities: {
        Purchase: { total: 0, returned: 0, truncated: false, changes: [] },
        Deposit: { total: 0, returned: 0, truncated: false, changes: [] },
      },
    });
  });

  it('refuses more than 30 days back without calling QuickBooks', async () => {
    const result = await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: '2026-10-01' });

    expect(result.isError).toBe(true);
    expect(result.error).toContain('only looks back 30 days');
    expect(mockQuickbooksClientClass.getInstance).not.toHaveBeenCalled();
    expect(mockQuickBooksInstance.changeDataCapture).not.toHaveBeenCalled();
  });

  it.each([
    [[], 'No entities given.'],
    [['Purchase', 'TaxCode'], 'Unsupported entities: TaxCode.'],
  ])('refuses the entity list %p', async (entities, message) => {
    const result = await getQuickbooksChangedEntities({ entities: entities as any, changed_since: RECENT });

    expect(result.isError).toBe(true);
    expect(result.error).toContain(message);
    expect(mockQuickBooksInstance.changeDataCapture).not.toHaveBeenCalled();
  });

  it('keeps Id, type and time, newest first, and marks deletions', async () => {
    respondWith([
      {
        Purchase: [
          object('1', '2026-12-21T10:00:00-08:00', { TotalAmt: 10 }),
          object('3'),
          object('2', '2026-12-23T10:00:00-08:00', { status: 'Deleted', domain: 'QBO' }),
        ],
        startPosition: 1,
        maxResults: 3,
        totalCount: 3,
      },
      // A type that was not asked for by this exact name is still reported.
      { Bill: [object('9', '2026-12-22T10:00:00-08:00')] },
    ]);

    const result = (await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT })).result!;

    expect(result.entities.Purchase.changes).toEqual([
      { Id: '2', type: 'Purchase', last_updated: '2026-12-23T10:00:00-08:00', deleted: true },
      { Id: '1', type: 'Purchase', last_updated: '2026-12-21T10:00:00-08:00' },
      { Id: '3', type: 'Purchase' },
    ]);
    expect(result.entities.Bill.total).toBe(1);
    expect(result.total_changes).toBe(4);
    expect(result.truncated).toBe(false);
  });

  it('caps each entity list and says so', async () => {
    respondWith([{ Purchase: [object('1', RECENT), object('2', RECENT), object('3', RECENT)] }]);

    const result = (
      await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT, max_per_entity: 2 })
    ).result!;

    expect(result.entities.Purchase).toMatchObject({ total: 3, returned: 2, truncated: true });
    expect(result.truncated).toBe(true);
    expect(result.api_limit_reached).toBe(false);
    expect(result.truncation_note).toContain('capped');
  });

  it('flags the 1000 object limit of the API', async () => {
    respondWith([{ Purchase: Array.from({ length: 1000 }, (_, i) => object(String(i), RECENT)) }]);

    const result = (
      await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT, max_per_entity: 1000 })
    ).result!;

    expect(result.entities.Purchase.truncated).toBe(false);
    expect(result.api_limit_reached).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.truncation_note).toContain('cut off its response');
  });

  it('flags a totalCount larger than the objects returned', async () => {
    respondWith([{ Purchase: [object('1', RECENT)], totalCount: 5 }]);

    const result = (await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT })).result!;

    expect(result.api_limit_reached).toBe(true);
  });

  it('copes with a response group that has no QueryResponse', async () => {
    mockQuickBooksInstance.changeDataCapture.mockImplementation((_e: any, _s: any, cb: any) =>
      cb(null, { CDCResponse: [{}] })
    );

    const result = await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT });

    expect(result.result!.total_changes).toBe(0);
  });

  it('returns a fault carried inside a successful response', async () => {
    respondWith([{ Fault: { Error: [{ Message: 'Invalid entity' }] } }]);

    const result = await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT });

    expect(result.isError).toBe(true);
    expect(result.error).toContain('Invalid entity');
  });

  it.each([undefined, {}])('rejects the response %p', async (response) => {
    mockQuickBooksInstance.changeDataCapture.mockImplementation((_e: any, _s: any, cb: any) => cb(null, response));

    const result = await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT });

    expect(result.error).toContain('no CDCResponse');
  });

  it('returns the API error', async () => {
    mockQuickBooksInstance.changeDataCapture.mockImplementation((_e: any, _s: any, cb: any) =>
      cb(new Error('Request failed with status code 400'), null)
    );

    const result = await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT });

    expect(result.isError).toBe(true);
    expect(result.error).toContain('status code 400');
  });

  it('returns authentication errors', async () => {
    (mockQuickbooksClientClass.getInstance as any).mockRejectedValue(new Error('Auth failed'));

    const result = await getQuickbooksChangedEntities({ entities: ['Purchase'], changed_since: RECENT });

    expect(result.error).toContain('Auth failed');
  });
});

describe('get_changed_entities tool', () => {
  const call = (params: unknown) => (GetChangedEntitiesTool.handler as any)({ params });

  it('returns compact JSON and marks truncation in the title', async () => {
    respondWith([{ Purchase: [object('1', RECENT), object('2', RECENT)] }]);

    const full = await call({ entities: ['Purchase'], changed_since: RECENT });
    const capped = await call({ entities: ['Purchase'], changed_since: RECENT, max_per_entity: 1 });

    expect(full.content[0].text).toBe('Changed Entities:');
    expect(JSON.parse(full.content[1].text).total_changes).toBe(2);
    expect(capped.content[0].text).toBe('Changed Entities (TRUNCATED):');
  });

  it('reports errors', async () => {
    const response = await call({ entities: ['Purchase'], changed_since: '2026-01-01' });

    expect(response.content[0].text).toContain('Error: changed_since');
  });

  it('validates its input', () => {
    const valid = (input: unknown) => GetChangedEntitiesTool.schema.safeParse(input).success;

    expect(valid({ entities: ['Purchase', 'JournalEntry'], changed_since: RECENT })).toBe(true);
    expect(valid({ entities: ['TimeActivity'], changed_since: RECENT })).toBe(false);
    expect(valid({ entities: [], changed_since: RECENT })).toBe(false);
  });
});
