/**
 * Retell telephony adapter.
 *
 * Tells Retell to place an outbound call using our published Alex agent.
 * The backend guard checks run before this file is ever called.
 * API key never leaves this module: no logs, no error bodies.
 */
import Retell from "retell-sdk";
import {
  AdapterError,
  type AdapterStatus,
  type CreateCallRequest,
  type CreateCallResponse,
  type TelephonyPort,
  type HangupCallRequest,
} from "../types.ts";

export interface RetellOptions {
  apiKey: string;
  agentId: string;
  fromNumber: string;
}

// Next step adds dynamicVariables to CreateCallRequest in types.ts.
// Reading it this way keeps this file compiling before that change.
type RetellCallRequest = CreateCallRequest & {
  dynamicVariables?: Record<string, string>;
};

function mapRetellError(err: unknown): AdapterError {
  if (err instanceof Retell.APIError) {
    if (err.status === 401 || err.status === 403) {
      return new AdapterError(
        "provider_error",
        "Provider authentication failed, check the Retell API key",
        { providerStatus: err.status },
      );
    }
    if (err.status === 429) {
      return new AdapterError("rate_limited", "Provider rate limit reached", {
        retryable: true,
        providerStatus: err.status,
      });
    }
    if (err.status === 400 || err.status === 422) {
      return new AdapterError(
        "invalid_destination",
        "Retell rejected the call request, check from and to numbers",
        { providerStatus: err.status },
      );
    }
    return new AdapterError(
      "provider_error",
      `Retell API error (HTTP ${err.status})`,
      {
        providerStatus: err.status,
      },
    );
  }
  return new AdapterError("network", "Could not reach Retell", {
    retryable: true,
  });
}

export function createRetellAdapter(opts: RetellOptions): TelephonyPort {
  const client = new Retell({ apiKey: opts.apiKey });
  let lastError: string | null = null;

  return {
    key: "retell",
    label: "Retell (voice agent)",

    async status(): Promise<AdapterStatus> {
      const configured = Boolean(
        opts.apiKey && opts.agentId && opts.fromNumber,
      );
      return {
        key: "telephony",
        label: "Telephony (calls)",
        implementation: configured ? "retell" : null,
        state:
          configured ?
            lastError ? "error"
            : "configured"
          : "unconfigured",
        features: ["outbound calls", "inbound agent", "call analysis webhook"],
        lastError,
      };
    },

    async createCall(req: CreateCallRequest): Promise<CreateCallResponse> {
      const callReq = req as RetellCallRequest;
      try {
        const res = await client.call.createPhoneCall({
          from_number: opts.fromNumber,
          to_number: req.to,
          override_agent_id: opts.agentId,
          metadata: {
            businessId: req.metadata.businessId,
            attemptId: req.metadata.attemptId,
          },
          retell_llm_dynamic_variables: callReq.dynamicVariables ?? {},
        });
        if (!res.call_id) {
          throw new AdapterError(
            "provider_error",
            "Provider accepted the call but returned no call id",
            { providerStatus: 200 },
          );
        }
        lastError = null;
        return {
          providerCallId: res.call_id,
          status: res.call_status ?? "registered",
        };
      } catch (err) {
        const mapped = err instanceof AdapterError ? err : mapRetellError(err);
        lastError = `${mapped.code}: ${mapped.message}`;
        throw mapped;
      }
    },

    async hangupCall(req: HangupCallRequest): Promise<void> {
      try {
        await client.call.stop(req.providerCallId);
        lastError = null;
      } catch (err) {
        // Already ended at the provider is not an error, hangup is idempotent.
        if (err instanceof Retell.APIError && err.status === 404) return;
        const mapped = mapRetellError(err);
        lastError = `${mapped.code}: ${mapped.message}`;
        throw mapped;
      }
    },

    /**
     * Free connection probe: fetches our agent record.
     * Validates the API key WITHOUT placing a call or spending money.
     */
    async ping(): Promise<{ ok: boolean; detail?: string }> {
      try {
        const agent = await client.agent.retrieve(opts.agentId);
        if (!agent.agent_id) {
          return {
            ok: false,
            detail: "Agent fetch returned no agent id, check RETELL_AGENT_ID.",
          };
        }
        lastError = null;
        return {
          ok: true,
          detail: "Retell agent fetch OK, free endpoint, no call placed.",
        };
      } catch (err) {
        const mapped = mapRetellError(err);
        lastError = `${mapped.code}: ${mapped.message}`;
        return { ok: false, detail: `${mapped.code}: ${mapped.message}` };
      }
    },
  };
}
