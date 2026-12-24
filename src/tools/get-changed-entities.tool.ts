import {
  getQuickbooksChangedEntities,
  CDC_DEFAULT_MAX_PER_ENTITY,
  CDC_ENTITIES,
  CDC_MAX_LOOKBACK_DAYS,
  CDC_API_OBJECT_LIMIT,
} from "../handlers/get-quickbooks-changed-entities.handler.js";
import { ToolDefinition } from "../types/tool-definition.js";
import { z } from "zod";

const toolName = "get_changed_entities";
const toolDescription =
  "Ask what changed in QuickBooks Online since a given time (change data capture). Returns the Id, type and last " +
  "updated time of each changed object, with deleted: true for deleted ones. Read only. Looks back at most " +
  `${CDC_MAX_LOOKBACK_DAYS} days. Check truncated in the result before relying on it.`;
const toolSchema = z.object({
  entities: z.array(z.enum(CDC_ENTITIES)).min(1).describe("Entity types to check"),
  changed_since: z.string().describe(
    `ISO time (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ), at most ${CDC_MAX_LOOKBACK_DAYS} days ago. A date alone means 00:00 UTC`
  ),
  max_per_entity: z.number().int().min(1).max(CDC_API_OBJECT_LIMIT).optional().describe(
    `Cap per entity type (default ${CDC_DEFAULT_MAX_PER_ENTITY})`
  ),
});

const toolHandler = async ({ params }: any) => {
  const response = await getQuickbooksChangedEntities(params);
  if (response.isError) return { content: [{ type: "text" as const, text: `Error: ${response.error}` }] };
  const title = response.result!.truncated ? "Changed Entities (TRUNCATED):" : "Changed Entities:";
  return { content: [{ type: "text" as const, text: title }, { type: "text" as const, text: JSON.stringify(response.result) }] };
};

export const GetChangedEntitiesTool: ToolDefinition<typeof toolSchema> = { name: toolName, description: toolDescription, schema: toolSchema, handler: toolHandler };
