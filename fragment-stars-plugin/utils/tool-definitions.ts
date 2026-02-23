import { createRefId, getPluginConfig, toNano } from "./common.js";
import { setOrderStatus } from "./order-status.js";
import { processOrderInBackground } from "./order-processor.js";
import { getOrderByRef as loadOrderByRef, updateOrderStatus as setDbOrderStatus, upsertOrder as saveOrder } from "./order-repository.js";
import { executeFragmentQuote } from "./fragment-api-service.js";
import type { OrderRecord, PluginContext, RuntimeSdk } from "./types.js";

function roundTon(value: number): number {
  return Number(Number(value).toFixed(9));
}

export function createTools(sdk: RuntimeSdk, activeChecks: Set<string>) {
  return [
    {
      name: "fragment_stars_create_payment",
      description: "Create TON deep-link to pay for Telegram Stars purchase",
      parameters: {
        type: "object",
        properties: {
          username: { type: "string", description: "Telegram username without @" },
          quantity: { type: "number", description: "How many stars to buy" },
          stars: { type: "number", description: "Alias for quantity (how many stars to buy)" },
          show_sender: { type: "boolean", description: "Show sender in Fragment (default false)" },
        },
        required: ["username"],
      },
      async execute(
        params: { username: string; quantity?: number; stars?: number; show_sender?: boolean },
        context: PluginContext,
      ) {
        const walletAddress = sdk.ton.getAddress();
        if (!walletAddress) {
          return { success: false, error: "Agent wallet is not configured" };
        }

        const rawQuantity = params.quantity ?? params.stars;
        if (rawQuantity === undefined || rawQuantity === null) {
          return { success: false, error: "quantity is required (you can also pass it as stars)" };
        }
        const quantity = Number(rawQuantity);
        if (!Number.isFinite(quantity) || quantity <= 0) {
          return { success: false, error: "quantity must be a positive number" };
        }
        if (quantity < 50) {
          return { success: false, error: "Stars amount should be bigger than 50" };
        }

        const quote = await executeFragmentQuote(sdk, {
          username: String(params.username).replace(/^@/, ""),
          quantity,
          show_sender: Boolean(params.show_sender),
        });
        if (!quote.ok) {
          return { success: false, error: quote.message || "Failed to quote Fragment purchase" };
        }

        const baseAmountTon = roundTon(Number(quote.fragment_cost_ton));
        const amountTon = roundTon(Number(quote.pay_amount_ton));
        if (!Number.isFinite(amountTon) || amountTon <= 0) {
          return { success: false, error: "Invalid pay_amount_ton from API quote" };
        }
        const refId = createRefId(String(context.senderId ?? "unknown"));
        const deepLink = `ton://transfer/${walletAddress}?amount=${toNano(amountTon)}&text=${encodeURIComponent(refId)}`;

        const order: OrderRecord = {
          refId,
          chatId: String(context.chatId),
          senderId: String(context.senderId),
          username: String(params.username).replace(/^@/, ""),
          quantity,
          baseAmountTon,
          amountTon,
          refundAddress: null,
          refundAmountNano: null,
          platformFeePercent: 1,
          fragmentFeePercent: 0,
          show_sender: Boolean(params.show_sender),
          status: "pending",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        saveOrder(sdk.db, order);

        const ttlMs = Number(getPluginConfig(sdk, "payment_ttl_minutes", 15)) * 60_000;
        setOrderStatus(sdk, refId, "pending", order as unknown as Record<string, unknown>, ttlMs);

        const text =
          `Оплата для покупки звёзд\n` +
          `Username: @${order.username}\n` +
          `Количество: ${quantity}\n` +
          `Цена Fragment: ${baseAmountTon} TON\n` +
          `Комиссия: +1%\n` +
          `Итого к оплате: ${amountTon} TON\n` +
          `Комментарий: ${refId}\n` +
          `\nОплатите по ссылке:\n${deepLink}\n` +
          `\nПосле оплаты попросите: "проверь оплату ${refId}"`;

        await sdk.telegram.sendMessage(String(context.chatId), text);
        return {
          success: true,
          data: {
            ref_id: refId,
            deep_link: deepLink,
            base_amount_ton: baseAmountTon,
            amount_ton: amountTon,
            status: "pending",
          },
        };
      },
    },
    {
      name: "fragment_stars_confirm_payment",
      description: "Verify TON payment and place stars order via Fragment API",
      parameters: {
        type: "object",
        properties: {
          ref_id: { type: "string", description: "Payment reference id from previous step" },
        },
        required: ["ref_id"],
      },
      async execute(params: { ref_id: string }, context: PluginContext) {
        const refId = String(params.ref_id);
        const order = loadOrderByRef(sdk.db, refId);
        if (!order) {
          return { success: false, error: "Order not found or expired. Create a new payment link." };
        }

        if (order.status === "ordered") {
          return {
            success: true,
            data: {
              ref_id: refId,
              status: "ordered",
              fragment_order: order.fragmentOrder || null,
            },
          };
        }

        if (activeChecks.has(refId) || order.status === "checking") {
          return { success: true, data: { ref_id: refId, status: "checking" } };
        }

        setDbOrderStatus(sdk.db, refId, "checking", { error: null });
        setOrderStatus(sdk, refId, "checking", { error: null });

        activeChecks.add(refId);
        void processOrderInBackground(sdk, refId, activeChecks);

        await sdk.telegram.sendMessage(
          String(context.chatId),
          `Запустил фоновую проверку оплаты по заказу ${refId}. Пришлю результат отдельным сообщением.`,
        );

        return {
          success: true,
          data: {
            ref_id: refId,
            status: "checking",
          },
        };
      },
    },
  ];
}
