import { QuickbooksClient } from "../clients/quickbooks-client.js";
import { ToolResponse } from "../types/tool-response.js";
import { formatError } from "../helpers/format-error.js";

// Intuit supports change data capture for every entity except JournalCode,
// TaxAgency, TimeActivity, TaxCode and TaxRate.
export const CDC_ENTITIES = [
  "Account", "Attachable", "Bill", "BillPayment", "Budget", "Class", "CompanyCurrency", "CompanyInfo",
  "CreditCardPaymentTxn", "CreditMemo", "Customer", "CustomerType", "Department", "Deposit", "Employee",
  "Estimate", "Invoice", "Item", "JournalEntry", "Payment", "PaymentMethod", "Preferences", "Purchase",
  "PurchaseOrder", "RefundReceipt", "SalesReceipt", "Term", "Transfer", "Vendor", "VendorCredit",
] as const;

export const CDC_MAX_LOOKBACK_DAYS = 30;
// QuickBooks returns at most this many objects in one CDC response.
export const CDC_API_OBJECT_LIMIT = 1000;
export const CDC_DEFAULT_MAX_PER_ENTITY = 100;

const LOOKBACK_MS = CDC_MAX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

export type CdcEntity = (typeof CDC_ENTITIES)[number];

export interface ChangedEntitiesOptions {
  entities: CdcEntity[];
  changed_since: string;
  max_per_entity?: number;
}

export interface ChangedObject {
  Id: string;
  type: string;
  last_updated?: string;
  deleted?: true;
}

export interface EntityChanges {
  total: number;
  returned: number;
  truncated: boolean;
  changes: ChangedObject[];
}

export interface ChangedEntitiesResult {
  changed_since: string;
  server_time?: string;
  total_changes: number;
  truncated: boolean;
  api_limit_reached: boolean;
  truncation_note?: string;
  entities: Record<string, EntityChanges>;
}

/**
 * Validates changed_since and converts it to UTC. node-quickbooks puts the
 * value into the URL without encoding it, so a "+01:00" offset would arrive as
 * a space; the UTC "Z" form avoids that.
 */
export function parseChangedSince(value: string, now: number = Date.now()): { since: string } | { error: string } {
  const invalid = {
    error: `changed_since "${value}" is not a valid ISO time. Use YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ (or with a +HH:MM offset).`,
  };
  if (!ISO_TIME.test(value)) return invalid;
  const time = Date.parse(value);
  const day = value.slice(0, 10);
  const dayTime = Date.parse(`${day}T00:00:00Z`);
  // Date.parse rolls 2026-02-30 over into March, so check the day round-trips.
  if (Number.isNaN(time) || Number.isNaN(dayTime) || new Date(dayTime).toISOString().slice(0, 10) !== day) return invalid;

  const earliest = now - LOOKBACK_MS;
  if (time < earliest) {
    return {
      error:
        `changed_since "${value}" is more than ${CDC_MAX_LOOKBACK_DAYS} days ago. QuickBooks change data capture ` +
        `only looks back ${CDC_MAX_LOOKBACK_DAYS} days; the earliest value accepted now is ${new Date(earliest).toISOString()}. ` +
        "For older history use get_transaction_list or the search tools.",
    };
  }
  if (time > now + CLOCK_SKEW_MS) return { error: `changed_since "${value}" is in the future.` };
  return { since: new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z") };
}

export function shapeChangedEntities(
  response: any,
  requested: CdcEntity[],
  since: string,
  maxPerEntity: number
): ChangedEntitiesResult {
  const found: Record<string, ChangedObject[]> = {};
  for (const entity of requested) found[entity] = [];
  let apiLimitReached = false;

  for (const cdc of response.CDCResponse) {
    for (const queryResponse of cdc.QueryResponse ?? []) {
      for (const [type, objects] of Object.entries(queryResponse)) {
        if (!Array.isArray(objects)) continue;
        if (Number((queryResponse as any).totalCount) > objects.length) apiLimitReached = true;
        for (const object of objects) {
          const change: ChangedObject = {
            Id: String(object.Id),
            type,
            last_updated: object.MetaData?.LastUpdatedTime,
          };
          if (object.status === "Deleted") change.deleted = true;
          (found[type] ??= []).push(change);
        }
      }
    }
  }

  const entities: Record<string, EntityChanges> = {};
  let total = 0;
  for (const [type, changes] of Object.entries(found)) {
    // Newest first, so a cap drops the oldest changes.
    changes.sort((a, b) => (Date.parse(b.last_updated ?? "") || 0) - (Date.parse(a.last_updated ?? "") || 0));
    const returned = changes.slice(0, maxPerEntity);
    total += changes.length;
    entities[type] = {
      total: changes.length,
      returned: returned.length,
      truncated: changes.length > returned.length,
      changes: returned,
    };
  }
  if (total >= CDC_API_OBJECT_LIMIT) apiLimitReached = true;

  const capped = Object.values(entities).some((e) => e.truncated);
  const notes: string[] = [];
  if (apiLimitReached) {
    notes.push(
      `QuickBooks cut off its response (limit ${CDC_API_OBJECT_LIMIT} objects), so changes are missing. Use a later changed_since or fewer entities.`
    );
  }
  if (capped) notes.push("Some entity lists were capped to the newest changes. Raise max_per_entity or narrow the request.");

  return {
    changed_since: since,
    server_time: response.time,
    total_changes: total,
    truncated: capped || apiLimitReached,
    api_limit_reached: apiLimitReached,
    truncation_note: notes.length ? `TRUNCATED: ${notes.join(" ")}` : undefined,
    entities,
  };
}

export async function getQuickbooksChangedEntities(options: ChangedEntitiesOptions): Promise<ToolResponse<ChangedEntitiesResult>> {
  try {
    const entities = [...new Set(options.entities)];
    const unknown = entities.filter((e) => !(CDC_ENTITIES as readonly string[]).includes(e));
    if (!entities.length || unknown.length) {
      const problem = unknown.length ? `Unsupported entities: ${unknown.join(", ")}.` : "No entities given.";
      return { result: null, isError: true, error: `${problem} Choose from: ${CDC_ENTITIES.join(", ")}.` };
    }
    const parsed = parseChangedSince(options.changed_since);
    if ("error" in parsed) return { result: null, isError: true, error: parsed.error };

    const quickbooks = await QuickbooksClient.getInstance();
    const maxPerEntity = options.max_per_entity ?? CDC_DEFAULT_MAX_PER_ENTITY;

    return new Promise((resolve) => {
      (quickbooks as any).changeDataCapture(entities, parsed.since, (err: any, response: any) => {
        if (err) return resolve({ result: null, isError: true, error: formatError(err) });
        if (!Array.isArray(response?.CDCResponse)) {
          return resolve({ result: null, isError: true, error: "QuickBooks returned no CDCResponse." });
        }
        // A rejected entity list can come back inside a successful response.
        const fault = response.CDCResponse
          .flatMap((cdc: any) => cdc.QueryResponse ?? [])
          .find((queryResponse: any) => queryResponse.Fault)?.Fault;
        if (fault) return resolve({ result: null, isError: true, error: formatError(fault) });
        resolve({
          result: shapeChangedEntities(response, entities, parsed.since, maxPerEntity),
          isError: false,
          error: null,
        });
      });
    });
  } catch (error) {
    return { result: null, isError: true, error: formatError(error) };
  }
}
