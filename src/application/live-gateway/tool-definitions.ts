import type { HermesLiveToolName, LiveToolName } from "./ports/realtime-model.port.js";

const TASK_ID_SCHEMA = {
  type: "string",
  pattern: "^task_[a-f0-9]{32}$",
  description: "The stable Hermes Live task id returned by start_background_task or list_background_tasks.",
} as const;

const HERMES_LIVE_TOOL_DEFINITIONS = [
  {
    name: "continue_hermes_conversation",
    description:
      "Send one conversational turn to the Hermes session selected by the user. Use it for answers, memory, and follow-ups that must remain in that persisted chat; use a background task for long independent work.",
    parametersJsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        message: {
          type: "string",
          description: "The complete user request to append to the selected Hermes conversation.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "get_agent_turn_status",
    description: "Check interactive Hermes execution and voice delivery, read a retained result, or request cancellation of an exact active request on clear user intent.",
    parametersJsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        agent_request_id: { type: "string", description: "Exact Agent request ID previously returned by the gateway. Omit for the current or latest request." },
        include_output: { type: "boolean", description: "Return the retained answer or error when the user asks for the result." },
        action: { type: "string", enum: ["cancel"], description: "Request cancellation only on clear user intent. Requires the exact active agent_request_id; stopping is not confirmation." },
      },
    },
  },
  {
    name: "start_background_task",
    description:
      "Delegate meaningful work to Hermes Agent as a durable background task. Returns quickly; the user may keep talking or disconnect while the task continues.",
    parametersJsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        message: { type: "string", description: "The complete, concise task Hermes should perform." },
        title: { type: "string", description: "A short user-facing title for the task inbox." },
        recent_voice_context: {
          type: "string",
          description: "Only the minimum recent voice context required to resolve references in the task.",
        },
        execution_mode: {
          type: "string",
          enum: ["exclusive", "parallel_read_only"],
          description:
            "Read-only tasks overlap only when resource_keys are disjoint and the gateway allows it.",
        },
        resource_keys: {
          type: "array",
          maxItems: 8,
          items: { type: "string" },
          description:
            "Stable resources read or touched by the task, such as an absolute repository path or deployment target. Tasks sharing a key never overlap.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "list_background_tasks",
    description: "Return active and recent finished tasks with exact IDs and dates. A missing task is not proof it does not exist.",
    parametersJsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        include_completed: {
          type: "boolean",
          description: "Defaults to true; false limits the list to active work.",
        },
        summary_only: {
          type: "boolean",
          description: "Defaults to true for a brief overview. Set false for the wider retained history.",
        },
      },
    },
  },
  {
    name: "get_background_task",
    description: "Read the confirmed status or dated retained result of one exact Hermes background task.",
    parametersJsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        task_id: TASK_ID_SCHEMA,
        include_output: {
          type: "boolean",
          description: "Include bounded retained output if available; otherwise return status only.",
        },
      },
      required: ["task_id"],
    },
  },
  {
    name: "follow_up_background_task",
    description:
      "Start durable follow-up work from a finished task and its retained result. Use the exact task_id returned by the gateway. The follow-up is a new independently stoppable task in the same lineage.",
    parametersJsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        task_id: TASK_ID_SCHEMA,
        message: { type: "string", description: "The user's complete follow-up request." },
        title: { type: "string", description: "Optional short title for the follow-up task." },
      },
      required: ["task_id", "message"],
    },
  },
  {
    name: "stop_background_task",
    description: "Request cooperative cancellation of one exact Hermes background task.",
    parametersJsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        task_id: TASK_ID_SCHEMA,
        reason: { type: "string", description: "A short reason for the cancellation request." },
      },
      required: ["task_id"],
    },
  },
  {
    name: "pause_voice_input",
    description: "Pause microphone input without disconnecting or stopping tasks.",
    parametersJsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
] as const satisfies ReadonlyArray<{
  name: LiveToolName;
  description: string;
  parametersJsonSchema: Readonly<Record<string, unknown>>;
}>;

const toolDeclarations = HERMES_LIVE_TOOL_DEFINITIONS.map((tool) => ({
  name: tool.name,
  description: tool.description,
  parametersJsonSchema: tool.parametersJsonSchema,
}));

export const HERMES_LIVE_TOOL_DECLARATIONS = toolDeclarations.filter((tool) => tool.name !== "get_agent_turn_status");

export const OPENAI_HERMES_LIVE_TOOLS = HERMES_LIVE_TOOL_DEFINITIONS.filter((tool) => tool.name !== "get_agent_turn_status").map((tool) => ({
  type: "function" as const,
  name: tool.name,
  description: tool.description,
  parameters: tool.parametersJsonSchema,
}));

const VOICE_DELIVERY_PARAMETER = {
  type: "string",
  enum: ["offer", "confirmation", "automatic", "silent"],
  description: "Completion delivery: ask before reading (default), brief confirmation, immediate read, or no spoken notice.",
};

const COMPACT_TOOL_DESCRIPTIONS: Record<HermesLiveToolName, string> = {
  continue_hermes_conversation: "Continue the selected saved Hermes chat for one short turn.",
  get_agent_turn_status: "Read interactive Hermes execution and voice delivery status.",
  get_current_speaker: "Read current voice attribution.",
  start_background_task: "Start durable Hermes work while the user keeps talking or disconnects.",
  list_background_tasks: "List active and recent tasks with their exact ids.",
  get_background_task: "Get one task's exact status or retained result.",
  follow_up_background_task: "Start new durable work from one finished task.",
  stop_background_task: "Request cancellation of one exact task.",
  pause_voice_input: "Pause microphone input without stopping tasks or disconnecting.",
};

export function selectHermesLiveToolDeclarations(
  names?: readonly LiveToolName[], conversationalDelegation = false, streamingConversation = false,
) {
  const declarations = conversationalDelegation ? toolDeclarations : HERMES_LIVE_TOOL_DECLARATIONS;
  return declarations.filter((tool) => names === undefined || names.includes(tool.name)).map((tool) => {
    if (tool.name === "continue_hermes_conversation" && conversationalDelegation) {
      return {
        ...tool,
        description: streamingConversation
          ? "Submit an interactive request; returns answer fragments or a complete answer."
          : "Submit an interactive request; returns a final answer or error.",
        parametersJsonSchema: {
          ...tool.parametersJsonSchema,
          properties: {
            message: { type: "string", description: "The part of the current request assigned to Hermes, including its requirements." },
          },
        },
      };
    }
    if (tool.name === "get_background_task") {
      return {
        ...tool,
        description: "Read exact task status or output, resolve an outstanding spoken offer, or confirm a notice.",
        parametersJsonSchema: {
          ...tool.parametersJsonSchema,
          required: [],
          properties: {
            ...tool.parametersJsonSchema.properties,
            notice_delivery_id: {
              type: "string",
              description: "Exact gateway notice delivery ID; no other arguments allowed.",
            },
            offer_action: {
              type: "string",
              enum: ["read", "decline", "later"],
              description: "Resolve an outstanding offer. Omit task_id only if exactly one active offer matches.",
            },
          },
        },
      };
    }
    if (tool.name === "start_background_task" && conversationalDelegation) {
      return {
        ...tool,
        parametersJsonSchema: {
          ...tool.parametersJsonSchema,
          required: [],
          properties: {
            ...tool.parametersJsonSchema.properties,
        voice_delivery: VOICE_DELIVERY_PARAMETER,
            resume_agent_request_id: { type: "string", description: "Exact cancelled request ID with no dispatch attempt; omit message and recent_voice_context. Otherwise message is required." },
          },
        },
      };
    }
    if (tool.name === "start_background_task" || tool.name === "follow_up_background_task") {
      return {
        ...tool,
        parametersJsonSchema: {
          ...tool.parametersJsonSchema,
          properties: { ...tool.parametersJsonSchema.properties, voice_delivery: VOICE_DELIVERY_PARAMETER },
        },
      };
    }
    return tool;
  });
}

export function selectOpenAIHermesLiveTools(names?: readonly LiveToolName[]) {
  if (names === undefined) return OPENAI_HERMES_LIVE_TOOLS;
  const allowed = new Set(names);
  return OPENAI_HERMES_LIVE_TOOLS.filter((tool) => allowed.has(tool.name));
}

/** Keep local-model prefill small without changing names, validation, or capabilities. */
export function selectCompactOpenAIHermesLiveTools(names?: readonly LiveToolName[]) {
  return selectOpenAIHermesLiveTools(names).map((tool) => ({
    ...tool,
    description: COMPACT_TOOL_DESCRIPTIONS[tool.name],
    parameters: withoutJsonSchemaDescriptions(tool.parameters),
  }));
}

function withoutJsonSchemaDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutJsonSchemaDescriptions);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "description")
      .map(([key, child]) => [key, withoutJsonSchemaDescriptions(child)]),
  );
}
