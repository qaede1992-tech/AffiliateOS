import { createHash } from "node:crypto";

export interface ProductMediaIdentitySnapshot {
  version: 1;
  productName: string;
  externalProductId: string;
  brand: string | null;
  model: string | null;
  sku: string | null;
  variant: string | null;
}

const clean = (value: unknown): string | null => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const normalized = String(value).trim().replace(/\\s+/g, " ");
  return normalized ? normalized : null;
};

export const buildProductMediaIdentitySnapshot = (input: {
  productName: unknown;
  externalProductId: unknown;
  discoverySignals: unknown;
}): ProductMediaIdentitySnapshot => {
  const signals = input.discoverySignals && typeof input.discoverySignals === "object" && !Array.isArray(input.discoverySignals)
    ? input.discoverySignals as Record<string, unknown>
    : {};
  const identity = signals.productIdentity && typeof signals.productIdentity === "object" && !Array.isArray(signals.productIdentity)
    ? signals.productIdentity as Record<string, unknown>
    : {};
  const productName = clean(input.productName);
  const externalProductId = clean(input.externalProductId);
  if (!productName || !externalProductId) {
    throw new Error("Product name and marketplace product identity are required for media identity review.");
  }
  return {
    version: 1,
    productName,
    externalProductId,
    brand: clean(identity.brand ?? identity.merek ?? identity.merk),
    model: clean(identity.model),
    sku: clean(identity.sku ?? identity.kodeSku),
    variant: clean(identity.variant ?? identity.varian ?? identity.variasi)
  };
};

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

export const hashProductMediaIdentitySnapshot = (snapshot: ProductMediaIdentitySnapshot): string =>
  createHash("sha256").update(canonicalJson(snapshot)).digest("hex");

export const isProductMediaIdentitySnapshot = (value: unknown): value is ProductMediaIdentitySnapshot => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return item.version === 1 &&
    typeof item.productName === "string" && Boolean(item.productName.trim()) &&
    typeof item.externalProductId === "string" && Boolean(item.externalProductId.trim()) &&
    ["brand", "model", "sku", "variant"].every((key) => item[key] === null || typeof item[key] === "string");
};
