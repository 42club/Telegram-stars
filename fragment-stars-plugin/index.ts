import { processOrderInBackground } from "./utils/order-processor.js";
import { initSchema, listCheckingOrders } from "./utils/order-repository.js";
import { createTools } from "./utils/tool-definitions.js";
import type { PluginContext, PluginManifest, RuntimeSdk } from "./utils/types.js";

export const manifest: PluginManifest = {
  name: "fragment-stars-plugin",
  version: "1.0.0",
  author: "d1nckache",
  description: "Buy Telegram Stars through TON payment and Fragment API",
  sdkVersion: ">=1.0.0",
  defaultConfig: {
    price_per_star_ton: 0.02,
    fragment_api_url: "http://127.0.0.1:8000/api/v1/stars/purchase",
    fragment_api_token: "paperno",
    fragment_api_timeout_ms: 240000,
    fragment_api_progress_interval_seconds: 30,
    payment_ttl_minutes: 15,
    poll_interval_seconds: 10,
    poll_attempts: 18,
    payment_listen_address: "UQDFOnNC_cgSJqbpH_k9hH8OqkuxvBeO5LUlE_x8wsQitGVJ",
  },
  secrets: {
    fragment_api_token: {
      required: false,
      description: "Optional token for X-Fragment-Api-Token header to external Fragment API",
    },
  },
};

const activeChecks = new Set<string>();
let runtimeSdk: RuntimeSdk | null = null;

export function migrate(db: RuntimeSdk["db"]): void {
  initSchema(db);
}

export async function start(ctx: PluginContext): Promise<void> {
  if (!runtimeSdk) {
    return;
  }

  const rows = listCheckingOrders(runtimeSdk.db);
  for (const row of rows) {
    const refId = row.ref_id;
    if (activeChecks.has(refId)) {
      continue;
    }

    await runtimeSdk.telegram.sendMessage(
      String(row.chat_id),
      `После перезапуска нашел незавершенный заказ ${refId}. Возобновляю проверку оплаты.`,
    );

    activeChecks.add(refId);
    void processOrderInBackground(runtimeSdk, refId, activeChecks);
  }
}

export const tools = (sdk: RuntimeSdk) => {
  runtimeSdk = sdk;
  return createTools(sdk, activeChecks);
};
