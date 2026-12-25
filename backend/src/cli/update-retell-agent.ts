import Retell from "retell-sdk";

function requireEnv(name: "RETELL_API_KEY" | "RETELL_LLM_ID"): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Set ${name} before running this script.`);
  }
  return value;
}

const client = new Retell({ apiKey: requireEnv("RETELL_API_KEY") });
const llmId = requireEnv("RETELL_LLM_ID");

async function main(): Promise<void> {
  const llm = await client.llm.update(llmId, {
    default_dynamic_variables: {
      customer_name: "there",
      business_name: "your business",
    },
  });

  console.log(`Updated Retell LLM: ${llm.llm_id}`);
  console.log("Default dynamic variables set.");
}

main().catch((error: unknown) => {
  if (error instanceof Retell.APIError) {
    console.error(`Retell API error ${error.status}: ${error.message}`);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
