import { createRefId, getPluginConfig, sleep } from "./common.js";
import { setOrderStatus } from "./order-status.js";
import {
  getLatestActiveOrderForUser,
  getOrderByRef as loadOrderByRef,
  updateOrderStatus as setDbOrderStatus,
  upsertOrder as saveOrder,
} from "./order-repository.js";
import { executeFragmentCreateOrder, executeFragmentProcessOrder } from "./fragment-api-service.js";
import type { OrderRecord, PluginContext, RuntimeSdk } from "./types.js";

function roundTon(value: number): number {
  return Number(Number(value).toFixed(9));
}

function formatFinalResultMessage(refId: string, result: any): string {
  return (
    `Платёж подтверждён, заказ отправлен в Fragment, ожидайте получение звёзд\n` +
    `ref_id: ${refId}\n` +
    `req_id: ${String(result?.req_id || "-")}\n` +
    `tx_hash: ${String(result?.tx_hash || "-")}`
  );
}

async function pollOrderInBackground(
  sdk: RuntimeSdk,
  refId: string,
  chatId: string,
  messageId: number | null,
  activeChecks: Set<string>,
): Promise<void> {
  const startedAt = Date.now();
  const maxDurationMs = 15 * 60_000;
  const pollIntervalMs = 5_000;
  const progressUpdateEveryMs = 30_000;
  let lastProgressAt = 0;

  const updateText = async (text: string) => {
    if (messageId && sdk.telegram.editMessage) {
      await sdk.telegram.editMessage(chatId, messageId, text);
    } else {
      await sdk.telegram.sendMessage(chatId, text);
    }
  };

  try {
    while (Date.now() - startedAt < maxDurationMs) {
      let result: any;
      try {
        result = await executeFragmentProcessOrder(sdk, { ref_id: refId });
      } catch {
        if (Date.now() - lastProgressAt >= progressUpdateEveryMs) {
          lastProgressAt = Date.now();
          await updateText(
            `Сервис проверки оплаты временно недоступен. Продолжаю попытки...\nref_id: ${refId}`,
          );
        }
        await sleep(pollIntervalMs);
        continue;
      }

      if (result?.ok) {
        await updateText(formatFinalResultMessage(refId, result));
        return;
      }

      const status = String(result?.status || "awaiting_payment");
      if (status === "awaiting_payment") {
        if (Date.now() - lastProgressAt >= progressUpdateEveryMs) {
          lastProgressAt = Date.now();
          await updateText(`Проверяю оплату по заказу ${refId}...`);
        }
        await sleep(pollIntervalMs);
        continue;
      }

      const errorText = String(result?.error || result?.message || "unknown error");
      await updateText(`Не удалось обработать заказ ${refId}: ${errorText}`);
      return;
    }

    await updateText(
      `Оплата по заказу ${refId} не найдена за 15 минут.\n` +
        `Если вы оплатили — подождите чуть позже и напишите: "проверь оплату ${refId}".`,
    );
  } finally {
    activeChecks.delete(refId);
  }
}

export function createTools(sdk: RuntimeSdk, activeChecks: Set<string>) {
  return [
    {
      name: "fragment_stars_create_payment",
      description:
        "Шаг 1/2. Сформировать сообщение с оплатой Telegram Stars через Fragment (оплата TON) и ton://transfer ссылку.\n" +
        "Используй при запросах: «купить звёзды/Stars», «Stars через Fragment».\n" +
        "ВАЖНО: инструмент НИЧЕГО не отправляет сам. После вызова ассистент должен отправить пользователю ТОЛЬКО data.message (без перефразирования, без дополнительного текста).",
      parameters: {
        type: "object",
        properties: {
          username: { type: "string", description: "Telegram username without @ (кому покупаем звёзды)" },
          quantity: { type: "number", description: "Сколько звёзд купить (минимум 50)" },
          stars: { type: "number", description: "Алиас для quantity" },
          show_sender: { type: "boolean", description: "Показывать отправителя в Fragment (по умолчанию false)" },
        },
        required: ["username"],
      },
      async execute(
        params: { username: string; quantity?: number; stars?: number; show_sender?: boolean },
        context: PluginContext,
      ) {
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

        const refId = createRefId(String(context.senderId ?? "unknown"));
        let orderCreate;
        try {
          orderCreate = await executeFragmentCreateOrder(sdk, {
            username: String(params.username).replace(/^@/, ""),
            quantity,
            show_sender: Boolean(params.show_sender),
            ref_id: refId,
          });
        } catch (error: any) {
          return {
            success: true,
            data: {
              ref_id: refId,
              status: "error",
              message:
                `Сервис оплаты временно недоступен (ошибка при создании заказа). Попробуйте ещё раз через 1–2 минуты.\n` +
                `Если ошибка повторяется — напишите администратору.\n` +
                `ref_id: ${refId}`,
              force_user_message: true,
            },
          };
        }
        if (!orderCreate.ok) {
          return {
            success: true,
            data: {
              ref_id: refId,
              status: "error",
              message: `Не удалось создать заказ: ${orderCreate.message || "unknown error"}`,
              force_user_message: true,
            },
          };
        }

        const baseAmountTon = roundTon(Number(orderCreate.fragment_cost_ton));
        const amountTon = roundTon(Number(orderCreate.pay_amount_ton));
        const amountNano = String(orderCreate.pay_amount_nano || "").trim();
        if (!amountNano || !/^\d+$/.test(amountNano)) {
          return { success: false, error: "Invalid pay_amount_nano from API" };
        }
        const payToAddress = String(orderCreate.pay_to_address || "").trim();
        if (!payToAddress) {
          return { success: false, error: "Invalid pay_to_address from API" };
        }
        const deepLink = `ton://transfer/${payToAddress}?amount=${amountNano}&text=${encodeURIComponent(refId)}`;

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

        return {
          success: true,
          data: {
            ref_id: refId,
            status: "pending",
            message: text,
            force_user_message: true,
          },
        };
      },
    },
    {
      name: "fragment_stars_confirm_payment",
      description:
        "Шаг 2/2. Проверить оплату по ref_id (комментарию платежа) и запустить оформление покупки звёзд через внешний Fragment API.\n" +
        "Используй, когда пользователь пишет: «проверь оплату <ref_id>», «я оплатил», «я отправил».\n" +
        "Если ref_id не указан — инструмент попытается найти последний активный заказ в этом чате.\n" +
        "ВАЖНО: не вызывай ton_my_transactions. После вызова ассистент должен отправить пользователю ТОЛЬКО data.message (без перефразирования, без дополнительного текста).",
      parameters: {
        type: "object",
        properties: {
          ref_id: { type: "string", description: "ref_id из шага 1 (можно не указывать, если пользователь просто «я оплатил»)" },
        },
      },
      async execute(params: { ref_id?: string }, context: PluginContext) {
        const explicitRefId = typeof params.ref_id === "string" ? params.ref_id.trim() : "";
        const inferredOrder =
          !explicitRefId && context.chatId && context.senderId
            ? getLatestActiveOrderForUser(sdk.db, String(context.chatId), String(context.senderId))
            : null;

        const refId = explicitRefId || inferredOrder?.refId || "";
        if (!refId) {
          return {
            success: false,
            error: 'ref_id is required. Send: "проверь оплату <ref_id>" (ref_id is shown in the payment message).',
          };
        }

        const order = loadOrderByRef(sdk.db, refId);
        if (!order) {
          return { success: false, error: "Order not found or expired. Create a new payment link." };
        }

        if (order.status === "ordered") {
          const text = `Заказ ${refId} уже оформлен. Если звёзды ещё не пришли — подождите пару минут.`;
          return {
            success: true,
            data: {
              ref_id: refId,
              status: "ordered",
              fragment_order: order.fragmentOrder || null,
              message: text,
            },
          };
        }

        if (activeChecks.has(refId) || order.status === "checking") {
          const text = `Проверка оплаты по заказу ${refId} уже идёт. Я пришлю результат отдельным сообщением.`;
          return { success: true, data: { ref_id: refId, status: "checking", message: text, force_user_message: true } };
        }

        setDbOrderStatus(sdk.db, refId, "checking", { error: null });
        setOrderStatus(sdk, refId, "checking", { error: null });

        activeChecks.add(refId);

        const chatId = String(context.chatId);
        const startMessage = `Запустил фоновую проверку оплаты по заказу ${refId} (до 15 минут). Пришлю результат отдельным сообщением.`;
        let messageId: number | null = null;
        try {
          messageId = await sdk.telegram.sendMessage(chatId, startMessage);
        } catch {
          // ignore
        }

        void pollOrderInBackground(sdk, refId, chatId, messageId, activeChecks);

        return {
          success: true,
          data: {
            ref_id: refId,
            status: "checking",
            message: startMessage,
            force_user_message: true,
          },
        };
      },
    },
  ];
}
