import { getPluginConfig } from "./common.js";
import type { RuntimeSdk } from "./types.js";

interface FragmentApiPurchasePayload {
  username: string;
  quantity: number;
  show_sender: boolean;
  ref_id: string;
  payment_tx?: string | null;
  payment_from?: string | null;
  refund_address?: string | null;
  refund_amount_nano?: string | null;
}

interface FragmentApiQuotePayload {
  username: string;
  quantity: number;
  show_sender: boolean;
}

export interface FragmentApiPurchaseResult {
  ok: boolean;
  status: string;
  message: string;
  purchase_id: string;
  ref_id: string;
  req_id?: string | null;
  cost_ton?: string | null;
  tx_hash?: string | null;
  tx_to?: string | null;
  tx_amount_nano?: string | null;
  refund_address?: string | null;
  refund_amount_nano?: string | null;
  error?: string | null;
}

export interface FragmentApiQuoteResult {
  ok: boolean;
  message: string;
  username: string;
  quantity: number;
  fragment_cost_ton: string;
  pay_amount_ton: string;
  pay_amount_nano: string;
}

function getApiUrlFromSdk(sdk: RuntimeSdk): string {
  return String(
    getPluginConfig(
      sdk,
      "fragment_api_url",
      "http://127.0.0.1:8000/api/v1/stars/purchase",
    ),
  );
}

function getQuoteUrlFromSdk(sdk: RuntimeSdk): string {
  const base = getApiUrlFromSdk(sdk);
  if (base.endsWith("/purchase")) {
    return `${base.slice(0, -"/purchase".length)}/quote`;
  }
  return `${base.replace(/\/$/, "")}/quote`;
}

function getApiTimeoutMsFromSdk(sdk: RuntimeSdk): number {
  return Number(getPluginConfig(sdk, "fragment_api_timeout_ms", 240000));
}

function getApiTokenFromSdk(sdk: RuntimeSdk): string | null {
  const raw = sdk.secrets?.get("fragment_api_token");
  return raw ? String(raw) : null;
}

function tokenHint(token: string | null): string {
  if (!token) return "none";
  const trimmed = token.trim();
  if (!trimmed) return "empty";
  const prefix = trimmed.slice(0, 2);
  const suffix = trimmed.slice(-2);
  return `${prefix}…${suffix} (len=${trimmed.length})`;
}

function tokenSource(sdk: RuntimeSdk): "secrets" | "pluginConfig" | "none" {
  if (sdk.secrets?.has("fragment_api_token")) return "secrets";
  if (sdk.pluginConfig?.fragment_api_token !== undefined) return "pluginConfig";
  return "none";
}

export async function executeFragmentPurchase(
  sdk: RuntimeSdk,
  payload: FragmentApiPurchasePayload,
): Promise<FragmentApiPurchaseResult> {
  const apiUrl = getApiUrlFromSdk(sdk);
  const timeoutMs = getApiTimeoutMsFromSdk(sdk);
  const token = getApiTokenFromSdk(sdk);
  const source = tokenSource(sdk);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { "x-fragment-api-token": token } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed: any = {};

    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
      parsed = { ok: false, error: `Fragment API returned non-JSON response: ${rawText.slice(0, 200)}` };
    }

    if (!response.ok) {
      const detail = parsed?.detail || parsed?.error || rawText || `HTTP ${response.status}`;
      sdk.log?.warn(
        "purchase failed",
        JSON.stringify(
          {
            status: response.status,
            url: apiUrl,
            token_source: source,
            token_hint: tokenHint(token),
            detail: String(detail).slice(0, 200),
          },
          null,
          0,
        ),
      );
      throw new Error(`Fragment API request failed (${response.status}): ${String(detail)}`);
    }

    return parsed as FragmentApiPurchaseResult;
  } catch (error: any) {
    if (error?.name === "AbortError") {
      throw new Error(`Fragment API timed out after ${timeoutMs} ms`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function executeFragmentQuote(
  sdk: RuntimeSdk,
  payload: FragmentApiQuotePayload,
): Promise<FragmentApiQuoteResult> {
  const apiUrl = getQuoteUrlFromSdk(sdk);
  const timeoutMs = getApiTimeoutMsFromSdk(sdk);
  const token = getApiTokenFromSdk(sdk);
  const source = tokenSource(sdk);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { "x-fragment-api-token": token } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed: any = {};

    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
      parsed = { ok: false, error: `Fragment API returned non-JSON response: ${rawText.slice(0, 200)}` };
    }

    if (!response.ok) {
      const detail = parsed?.detail || parsed?.error || rawText || `HTTP ${response.status}`;
      sdk.log?.warn(
        "quote failed",
        JSON.stringify(
          {
            status: response.status,
            url: apiUrl,
            token_source: source,
            token_hint: tokenHint(token),
            detail: String(detail).slice(0, 200),
          },
          null,
          0,
        ),
      );
      throw new Error(`Fragment API request failed (${response.status}): ${String(detail)}`);
    }

    return parsed as FragmentApiQuoteResult;
  } catch (error: any) {
    if (error?.name === "AbortError") {
      throw new Error(`Fragment API timed out after ${timeoutMs} ms`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
