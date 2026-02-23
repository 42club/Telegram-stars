import { getPluginConfig, sleep, toNano } from "./common.js";
import { executeFragmentPurchase } from "./fragment-api-service.js";
import { setOrderStatus } from "./order-status.js";
import { getOrderByRef as loadOrderByRef, updateOrderStatus as setDbOrderStatus } from "./order-repository.js";
import type { RuntimeSdk } from "./types.js";

function roundTon(value: number): number {
  return Number(Number(value).toFixed(9));
}

function parseTonAmount(value: string | undefined): number | null {
  if (!value) return null;
  const match = String(value).match(/([0-9]+(?:\.[0-9]+)?)/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeMemo(value: string): string {
  return value.trim().toLowerCase().replace(/^@/, "");
}

function markUsedTx(
  sdk: RuntimeSdk,
  txHash: string,
  memo: string,
  amountTon: number,
  gameType: string,
): boolean {
  const result = sdk.db
    .prepare(
      `INSERT OR IGNORE INTO used_transactions (tx_hash, user_id, amount, game_type, used_at)
       VALUES (?, ?, ?, ?, strftime('%s','now'))`,
    )
    .run(txHash, memo, amountTon, gameType) as any;
  return Boolean(result?.changes);
}

async function verifyPaymentForAddress(
  sdk: RuntimeSdk,
  listenAddress: string,
  expectedAmountTon: number,
  memo: string,
  gameType: string,
  maxAgeMinutes: number,
): Promise<{ verified: boolean; error?: string; txHash?: string; playerWallet?: string }> {
  const txs = await sdk.ton.getTransactions(listenAddress, 20);
  const expectedMemo = normalizeMemo(memo);
  const minAmount = expectedAmountTon * 0.99;

  for (const tx of txs) {
    if (typeof tx.secondsAgo === "number" && tx.secondsAgo > maxAgeMinutes * 60) {
      continue;
    }

    const tonAmount = parseTonAmount(tx.amount);
    if (tonAmount === null || tonAmount < minAmount) continue;

    const comment = normalizeMemo(String(tx.comment ?? ""));
    if (!comment || comment !== expectedMemo) continue;

    const txHash = String(tx.hash || "");
    if (!txHash) continue;

    const inserted = markUsedTx(sdk, txHash, memo, tonAmount, gameType);
    if (!inserted) continue;

    return {
      verified: true,
      txHash,
      playerWallet: tx.from || undefined,
    };
  }

  return {
    verified: false,
    error: `Payment not found on ${listenAddress}. Send ${expectedAmountTon} TON with memo: ${memo}`,
  };
}

async function pollPaymentVerification(sdk: RuntimeSdk, order: { amountTon: number }, refId: string) {
  const maxAgeMinutes = Number(getPluginConfig(sdk, "payment_ttl_minutes", 15));
  const pollIntervalSeconds = Number(getPluginConfig(sdk, "poll_interval_seconds", 10));
  const pollAttempts = Number(getPluginConfig(sdk, "poll_attempts", 18));
  const listenAddress = String(
    getPluginConfig(sdk, "payment_listen_address", sdk.ton.getAddress() || ""),
  ).trim();

  for (let attempt = 1; attempt <= pollAttempts; attempt += 1) {
    const verify = listenAddress
      ? await verifyPaymentForAddress(
          sdk,
          listenAddress,
          Number(order.amountTon),
          refId,
          "fragment_stars",
          maxAgeMinutes,
        )
      : await sdk.ton.verifyPayment({
          amount: Number(order.amountTon),
          memo: refId,
          gameType: "fragment_stars",
          maxAgeMinutes,
        });

    if (verify.verified) {
      return verify;
    }

    if (attempt < pollAttempts) {
      await sleep(pollIntervalSeconds * 1000);
    }
  }

  return {
    verified: false,
    error: "Payment is not confirmed yet",
  };
}

export async function processOrderInBackground(
  sdk: RuntimeSdk,
  refId: string,
  activeChecks: Set<string>,
): Promise<void> {
  try {
    const order = loadOrderByRef(sdk.db, refId);
    if (!order) {
      return;
    }

    setDbOrderStatus(sdk.db, refId, "checking");
    setOrderStatus(sdk, refId, "checking", { error: null });

    const verify = await pollPaymentVerification(sdk, order, refId);

    if (!verify.verified) {
      const errorText = verify.error || "Payment is not confirmed yet";

      setDbOrderStatus(sdk.db, refId, "failed", { error: errorText });
      setOrderStatus(sdk, refId, "failed", { error: errorText });

      await sdk.telegram.sendMessage(
        String(order.chatId),
        `Оплата по заказу ${refId} пока не найдена. Попробуйте снова позже.`,
      );

      return;
    }

    setDbOrderStatus(sdk.db, refId, "paid", {
      paymentTx: verify.txHash || null,
      paymentFrom: verify.playerWallet || null,
      refundAddress: verify.playerWallet || null,
      refundAmountNano: toNano(order.amountTon),
      error: null,
    });

    setOrderStatus(sdk, refId, "paid", {
      payment_tx: verify.txHash || null,
      payment_from: verify.playerWallet || null,
      refund_address: verify.playerWallet || null,
      refund_amount_nano: toNano(order.amountTon),
      error: null,
    });

    await sdk.telegram.sendMessage(
      String(order.chatId),
      `Перевод по заказу ${refId} обнаружен. Начинаю оформление покупки звёзд в Fragment.`,
    );

    const refreshed = loadOrderByRef(sdk.db, refId);
    if (!refreshed || (refreshed.status === "ordered" && refreshed.fragmentOrder)) {
      return;
    }

    await sdk.telegram.sendMessage(
      String(refreshed.chatId),
      `Оплата подтверждена. Запускаю покупку через внешний API, это может занять до нескольких минут.`,
    );

    const progressIntervalSeconds = Math.max(
      15,
      Number(getPluginConfig(sdk, "fragment_api_progress_interval_seconds", 30)),
    );
    const progressTicker = setInterval(() => {
      void sdk.telegram.sendMessage(
        String(refreshed.chatId),
        `Заказ ${refId} ещё в процессе. Выполняю покупку звёзд через внешний API.`,
      );
    }, progressIntervalSeconds * 1000);

    let fragmentResult: Awaited<ReturnType<typeof executeFragmentPurchase>>;
    try {
      fragmentResult = await executeFragmentPurchase(sdk, {
        username: refreshed.username,
        quantity: refreshed.quantity,
        ref_id: refId,
        show_sender: refreshed.show_sender,
        payment_tx: verify.txHash || null,
        payment_from: verify.playerWallet || null,
        refund_address: refreshed.refundAddress || verify.playerWallet || null,
        refund_amount_nano: refreshed.refundAmountNano || toNano(refreshed.amountTon),
      });
    } finally {
      clearInterval(progressTicker);
    }

    if (!fragmentResult.ok) {
      throw new Error(fragmentResult.error || fragmentResult.message || "External Fragment API failed");
    }

    setDbOrderStatus(sdk.db, refId, "ordered", {
      fragmentOrder: {
        ...fragmentResult,
      },
      error: null,
    });

    setOrderStatus(sdk, refId, "ordered", {
      fragment_order: {
        ...fragmentResult,
      },
      error: null,
    });

    const text =
      `Платёж подтверждён, заказ отправлен в Fragment, ожидайте получение звёзд\n` +
      `ref_id: ${refId}\n` +
      `req_id: ${String(fragmentResult.req_id || "-")}\n` +
      `tx_hash: ${String(fragmentResult.tx_hash || "-")}`;

    await sdk.telegram.sendMessage(String(refreshed.chatId), text);
  } catch (error: any) {
    const errorText = error?.message || "unknown error";
    setDbOrderStatus(sdk.db, refId, "failed", { error: errorText });
    setOrderStatus(sdk, refId, "failed", { error: errorText });
    const order = loadOrderByRef(sdk.db, refId);
    if (order) {
      await sdk.telegram.sendMessage(String(order.chatId), `Ошибка при обработке заказа ${refId}: ${errorText}`);
    }
  } finally {
    activeChecks.delete(refId);
  }
}
