export interface ProductMediaProviderCooldown {
  providerKey: string;
  pausedUntil: string;
  reason: string;
}

export interface ProductMediaProviderCooldownRepository {
  findActive(providerKey: string, now: string): Promise<ProductMediaProviderCooldown | undefined>;
  pause(input: ProductMediaProviderCooldown & { now: string }): Promise<void>;
}
