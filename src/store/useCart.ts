import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { isSupabaseConfigured, Product } from '@/lib/supabase';
import { getProductsByIds } from '@/lib/products';

export interface CartItem {
  product: Product;
  quantity: number;
}

export interface CartSyncResult {
  synced: boolean;
  error: string | null;
  updatedPricesCount: number;
  adjustedQuantitiesCount: number;
  unavailableCount: number;
}

export function isProductAvailable(product: Product): boolean {
  return product.is_active !== false && Number(product.stock ?? 0) > 0;
}

export function getAvailableStock(product: Product): number {
  if (product.is_active === false) {
    return 0;
  }
  const parsed = Number(product.stock ?? 0);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return Math.floor(parsed);
}

/**
 * Returns a consistent, user-friendly rejection message when addItem() blocks
 * an inactive, zero-stock, or stock-capped product addition.
 */
export function getCartRejectionMessage(product: Product): { title: string; description: string } {
  const packLabel = product.weight ? ` (${product.weight})` : '';
  if (!isProductAvailable(product)) {
    return {
      title: 'Product Unavailable',
      description: `${product.name}${packLabel} is currently out of stock or unavailable.`,
    };
  }
  const availableStock = getAvailableStock(product);
  return {
    title: 'Stock Limit Reached',
    description: `Maximum available stock (${availableStock}) for ${product.name}${packLabel} is already in your cart.`,
  };
}

/**
 * Formats a concise notice summarizing price or quantity adjustments from a sync result.
 */
export function formatCartSyncNotice(result: CartSyncResult): string | null {
  if (!result.synced) {
    return null;
  }
  const updates: string[] = [];
  if (result.updatedPricesCount > 0) {
    updates.push('latest prices');
  }
  if (result.adjustedQuantitiesCount > 0) {
    updates.push('available stock limits');
  }
  return updates.length > 0
    ? `Your cart was updated to reflect ${updates.join(' and ')}.`
    : null;
}

let inFlightSyncPromise: Promise<CartSyncResult> | null = null;

interface CartState {
  items: CartItem[];
  appliedCouponCode: string | null;
  isSyncing: boolean;
  syncError: string | null;
  lastSyncedAt: string | null;
  addItem: (product: Product, quantity?: number) => boolean;
  removeItem: (productId: string) => void;
  updateQuantity: (productId: string, quantity: number) => void;
  setAppliedCouponCode: (code: string | null) => void;
  clearCart: () => void;
  syncWithSupabase: () => Promise<CartSyncResult>;
  getCartSubtotal: () => number;
  getCartCount: () => number;
}

export const useCart = create<CartState>()(
  persist(
    (set, get) => ({
      items: [],
      appliedCouponCode: null,
      isSyncing: false,
      syncError: null,
      lastSyncedAt: null,
      addItem: (product, quantity = 1) => {
        const availableStock = getAvailableStock(product);
        const requestedQty = Math.floor(Number(quantity));

        if (
          !isProductAvailable(product) ||
          availableStock <= 0 ||
          !Number.isFinite(requestedQty) ||
          requestedQty <= 0
        ) {
          return false;
        }

        const currentItems = get().items;
        const existingItem = currentItems.find((item) => item.product.id === product.id);

        if (existingItem) {
          if (existingItem.quantity >= availableStock) {
            if (existingItem.quantity > availableStock) {
              set({
                items: currentItems.map((item) =>
                  item.product.id === product.id
                    ? { ...item, product, quantity: availableStock }
                    : item
                ),
              });
            }
            return false;
          }

          const nextQuantity = Math.min(existingItem.quantity + requestedQty, availableStock);
          set({
            items: currentItems.map((item) =>
              item.product.id === product.id
                ? { ...item, product, quantity: nextQuantity }
                : item
            ),
          });
          return true;
        }

        const initialQuantity = Math.min(requestedQty, availableStock);
        set({ items: [...currentItems, { product, quantity: initialQuantity }] });
        return true;
      },
      removeItem: (productId) => {
        set({
          items: get().items.filter((item) => item.product.id !== productId),
        });
      },
      updateQuantity: (productId, quantity) => {
        const targetQty = Math.floor(Number(quantity));
        if (!Number.isFinite(targetQty) || targetQty <= 0) {
          get().removeItem(productId);
          return;
        }

        const currentItems = get().items;
        const existingItem = currentItems.find((item) => item.product.id === productId);
        if (!existingItem) {
          return;
        }

        const availableStock = getAvailableStock(existingItem.product);
        if (!isProductAvailable(existingItem.product) || availableStock <= 0) {
          // Unavailable products stay visible until explicitly removed or reduced to 0
          return;
        }

        const clampedQty = Math.min(targetQty, availableStock);
        set({
          items: currentItems.map((item) =>
            item.product.id === productId ? { ...item, quantity: clampedQty } : item
          ),
        });
      },
      setAppliedCouponCode: (code) => {
        const normalized = code ? code.trim().toUpperCase() : '';
        set({ appliedCouponCode: normalized || null });
      },
      clearCart: () => set({ items: [], appliedCouponCode: null, syncError: null }),
      syncWithSupabase: async () => {
        if (inFlightSyncPromise) {
          return inFlightSyncPromise;
        }

        const currentItems = get().items;
        if (currentItems.length === 0) {
          set({ isSyncing: false, syncError: null });
          return {
            synced: true,
            error: null,
            updatedPricesCount: 0,
            adjustedQuantitiesCount: 0,
            unavailableCount: 0,
          };
        }

        if (!isSupabaseConfigured) {
          set({ isSyncing: false, syncError: null });
          return {
            synced: false,
            error: 'Supabase is not configured',
            updatedPricesCount: 0,
            adjustedQuantitiesCount: 0,
            unavailableCount: 0,
          };
        }

        const runSync = async (): Promise<CartSyncResult> => {
          set({ isSyncing: true, syncError: null });

          const requestedIds = currentItems.map((item) => item.product.id);
          const requestedIdSet = new Set(requestedIds);

          try {
            const liveProducts = await getProductsByIds(requestedIds);
            const liveMap = new Map(liveProducts.map((product) => [product.id, product]));
            const latestItems = get().items;

            let updatedPricesCount = 0;
            let adjustedQuantitiesCount = 0;
            let unavailableCount = 0;

            const nextItems = latestItems.map((item) => {
              if (!requestedIdSet.has(item.product.id)) {
                return item;
              }

              const liveProduct = liveMap.get(item.product.id);

              if (!liveProduct) {
                unavailableCount += 1;
                return {
                  ...item,
                  product: {
                    ...item.product,
                    is_active: false,
                  },
                };
              }

              if (liveProduct.price !== item.product.price) {
                updatedPricesCount += 1;
              }

              const liveActive = liveProduct.is_active !== false;
              const liveStock = getAvailableStock(liveProduct);

              if (!liveActive || liveStock <= 0) {
                unavailableCount += 1;
                return {
                  ...item,
                  product: liveProduct,
                };
              }

              const clampedQuantity = Math.min(Math.max(1, Math.floor(item.quantity)), liveStock);
              if (clampedQuantity !== item.quantity) {
                adjustedQuantitiesCount += 1;
              }

              return {
                product: liveProduct,
                quantity: clampedQuantity,
              };
            });

            set({
              items: nextItems,
              isSyncing: false,
              syncError: null,
              lastSyncedAt: new Date().toISOString(),
            });

            return {
              synced: true,
              error: null,
              updatedPricesCount,
              adjustedQuantitiesCount,
              unavailableCount,
            };
          } catch (err) {
            const message =
              err instanceof Error
                ? err.message
                : 'Unable to synchronize cart with live store inventory.';
            console.warn('[useCart syncWithSupabase error]:', message);

            // Preserve existing cart items without clearing or corrupting on Supabase failure
            set({
              isSyncing: false,
              syncError: message,
            });

            return {
              synced: false,
              error: message,
              updatedPricesCount: 0,
              adjustedQuantitiesCount: 0,
              unavailableCount: 0,
            };
          } finally {
            inFlightSyncPromise = null;
          }
        };

        inFlightSyncPromise = runSync();
        return inFlightSyncPromise;
      },
      getCartSubtotal: () => {
        return get().items.reduce((total, item) => {
          if (!isProductAvailable(item.product)) {
            return total;
          }
          const effectiveQty = Math.min(item.quantity, getAvailableStock(item.product));
          return total + item.product.price * effectiveQty;
        }, 0);
      },
      getCartCount: () => {
        return get().items.reduce((total, item) => {
          if (!isProductAvailable(item.product)) {
            return total;
          }
          const effectiveQty = Math.min(item.quantity, getAvailableStock(item.product));
          return total + effectiveQty;
        }, 0);
      },
    }),
    {
      name: 'rainbow-cart-storage',
      partialize: (state) => ({ items: state.items, appliedCouponCode: state.appliedCouponCode }),
    }
  )
);
